//! Guilds: groups of people with channels of their own.
//!
//! Which guilds a person is in is stored with their account. People who are not in a guild
//! cannot find out what is in it, or that it exists.
//!
//! Every guild has one owner, who appoints admins. Both can do everything in it. What the others
//! can do is the sum of what everyone may and what the groups they are in may, see
//! `Permission`. Only the owner and admins change groups, so nobody can give themselves more.

pub mod deletion;
pub mod moderation;

use std::collections::{BTreeSet, HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use bson::{Bson, DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::ReturnDocument};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::{self, User},
    calendar, chat,
    emoji::{self, Emoji, EmojiJson},
    error::{Error, Result},
    events::{Event, ServerMsg, To},
    guild::moderation::{Ban, Nickname, NicknameJson, Reason, Timeout, TimeoutJson},
    log,
    mention::{EVERYONE, Mention},
    profile,
    section::{Section, SectionJson},
    sfu::{Command, Silenced},
    sound::{Sound, SoundJson},
};

const MAX_GROUPS: i32 = 25;
const MAX_SOUNDS: usize = 50;
/// What a group can have. The app knows what each looks like in its themes.
const COLORS: [&str; 10] = [
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple", "pink", "brown",
];

/// Something that people can be allowed to do in a guild.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    /// Write and change messages, with files.
    Write,
    /// Be in calls.
    Voice,
    /// Pin and unpin messages.
    Pin,
    /// Notify all who can see a channel with `@everyone`, or a whole group with its name.
    MentionEveryone,
    Invite,
    /// Delete what others wrote.
    DeleteMessages,
    /// Add, change and delete channels.
    ManageChannels,
    /// Remove those who are not moderators themselves.
    RemovePeople,
    /// The same, and keep them from coming back.
    BanPeople,
    /// Take everything but reading from someone for a while.
    TimeOut,
    /// Rename the guild, choose its icon and cancel open invites.
    ManageGuild,
    /// Add and delete emoji, stickers and sounds.
    ManageEmoji,
    /// Mute, move and disconnect people in calls, except those who may do so themselves.
    ManageCalls,
    /// See a channel. Only channels can limit this.
    View,
}

type Permissions = BTreeSet<Permission>;

impl Permission {
    /// What everyone can do in a new guild, and could do before there were permissions.
    fn usual() -> Permissions {
        [Self::Write, Self::Voice, Self::Pin, Self::MentionEveryone].into()
    }

    pub fn refusal(self) -> Error {
        Error::Forbidden(match self {
            Self::Write => "You are not allowed to write here",
            Self::Voice => "You are not allowed to join calls here",
            Self::Pin => "You are not allowed to pin messages here",
            Self::MentionEveryone => "You are not allowed to mention everyone here",
            Self::Invite => "You are not allowed to invite people to this guild",
            Self::DeleteMessages => "You can only delete your own messages",
            Self::ManageChannels => "You are not allowed to manage the channels of this guild",
            Self::RemovePeople => "You are not allowed to remove people from this guild",
            Self::BanPeople => "You are not allowed to ban people from this guild",
            Self::TimeOut => "You are not allowed to time people out in this guild",
            Self::View => "You are not allowed to see this channel",
            Self::ManageEmoji => "You are not allowed to change the emoji and sounds of this guild",
            Self::ManageCalls => "You are not allowed to moderate calls in this guild",
            Self::ManageGuild => "You are not allowed to change this guild",
        })
    }

    /// For the log.
    fn label(self) -> &'static str {
        match self {
            Self::Write => "write messages",
            Self::Voice => "join calls",
            Self::Pin => "pin messages",
            Self::MentionEveryone => "mention everyone",
            Self::Invite => "invite people",
            Self::DeleteMessages => "delete messages",
            Self::ManageChannels => "manage channels",
            Self::RemovePeople => "remove members",
            Self::BanPeople => "ban members",
            Self::TimeOut => "time members out",
            Self::View => "see channels",
            Self::ManageEmoji => "manage emoji and sounds",
            Self::ManageCalls => "mute, move and disconnect people in calls",
            Self::ManageGuild => "change the guild",
        }
    }
}

/// Who may do something in one channel, instead of those who may in the rest of the guild. The
/// owner and admins always may.
#[derive(Clone, Serialize, Deserialize)]
pub struct Rule {
    pub permission: Permission,
    pub everyone: bool,
    /// May be empty, and then only the owner and admins are left.
    pub groups: Vec<ObjectId>,
    /// Whether the owner and admins may in any case. Only a channel can be hidden from them,
    /// and then only as long as there is a group that sees it.
    #[serde(default = "yes")]
    pub admins: bool,
}

fn yes() -> bool {
    true
}

/// A guild with everyone in it, to find out who sees a channel.
pub struct Crowd {
    guild: GuildDoc,
    people: Vec<ObjectId>,
}

impl Crowd {
    pub async fn load(db: &Database, id: ObjectId) -> Result<Self> {
        let people = members(db, id).await?;
        Ok(Self {
            guild: find(db, id).await?,
            people: people.into_iter().map(|m| m._id).collect(),
        })
    }

    pub fn everyone(&self) -> &[ObjectId] {
        &self.people
    }

    pub fn who_may(&self, rule: &Rule) -> Vec<ObjectId> {
        let people = self.people.iter().copied();
        people.filter(|id| self.guild.fits(rule, *id)).collect()
    }
}

/// Some of the people in a guild, and what they may do on top of what everyone may.
#[derive(Clone, Serialize, Deserialize)]
struct GroupDoc {
    _id: ObjectId,
    name: String,
    /// Unique in the guild.
    name_key: String,
    permissions: Permissions,
    members: Vec<ObjectId>,
    /// One of `COLORS`, for the names of its members. Empty for none.
    #[serde(default)]
    color: String,
}

#[derive(Serialize, Deserialize)]
struct GuildDoc {
    _id: ObjectId,
    name: String,
    /// Missing for the original guild.
    created_by: Option<ObjectId>,
    /// Only missing while nobody is in the guild.
    #[serde(default)]
    owner: Option<ObjectId>,
    /// May still list the owner, whose own role counts.
    #[serde(default)]
    admins: Vec<ObjectId>,
    /// Only for guilds without `everyone`: whether ordinary members can invite others too.
    #[serde(default, skip_serializing)]
    members_invite: bool,
    /// What every member may do. Missing in guilds from before there were permissions, until
    /// it is changed there.
    everyone: Option<Permissions>,
    #[serde(default)]
    groups: Vec<GroupDoc>,
    #[serde(default)]
    emoji: Vec<Emoji>,
    #[serde(default)]
    stickers: Vec<Emoji>,
    #[serde(default)]
    sounds: Vec<Sound>,
    /// Whom a moderator muted in calls. They stay on it when they leave, so that coming back
    /// does not undo it.
    #[serde(default)]
    silenced: Vec<ObjectId>,
    /// From top to bottom.
    #[serde(default)]
    sections: Vec<Section>,
    /// Never sent to all members, see `moderation::list_bans`.
    #[serde(default)]
    bans: Vec<Ban>,
    /// May have some that are over, or of people who left.
    #[serde(default)]
    timeouts: Vec<Timeout>,
    #[serde(default)]
    nicknames: Vec<Nickname>,
    /// The id of its picture, which is stored with those of the emoji.
    #[serde(default)]
    icon: Option<ObjectId>,
    created_at: DateTime,
    /// The guild that holds everything from before there were guilds. Invites made on the
    /// command line lead to it.
    #[serde(default)]
    original: bool,
}

/// From less to more.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Member,
    Admin,
    Owner,
}

impl GuildDoc {
    fn role_of(&self, member: ObjectId) -> Role {
        if self.owner == Some(member) {
            Role::Owner
        } else if self.admins.contains(&member) {
            Role::Admin
        } else {
            Role::Member
        }
    }

    fn group_name(&self, id: ObjectId) -> &str {
        let group = self.groups.iter().find(|g| g._id == id);
        group.map_or("", |g| &g.name)
    }

    fn require(&self, member: ObjectId, role: Role) -> Result<()> {
        if self.role_of(member) >= role {
            return Ok(());
        }
        Err(match role {
            Role::Owner => OWNER_ONLY,
            _ => Error::Forbidden("Only the owner and admins of this guild can do that"),
        })
    }

    fn everyone(&self) -> Permissions {
        self.everyone.clone().unwrap_or_else(|| {
            let mut usual = Permission::usual();
            if self.members_invite {
                usual.insert(Permission::Invite);
            }
            usual
        })
    }

    fn allows(&self, member: ObjectId, what: Permission) -> bool {
        if self.role_of(member) >= Role::Admin {
            return true;
        }
        !self.is_timed_out(member)
            && (self.everyone().contains(&what)
                || self
                    .groups
                    .iter()
                    .any(|g| g.members.contains(&member) && g.permissions.contains(&what)))
    }

    /// Does not hold for the owner and admins, also when they became that in the meantime.
    fn is_timed_out(&self, member: ObjectId) -> bool {
        self.role_of(member) == Role::Member
            && self
                .timeouts
                .iter()
                .any(|t| t.user == member && !t.is_over())
    }

    /// The same in a channel with these rules.
    fn allows_in(&self, rules: &[Rule], member: ObjectId, what: Permission) -> bool {
        let Some(rule) = rules.iter().find(|r| r.permission == what) else {
            return self.allows(member, what);
        };
        !self.is_timed_out(member) && self.fits(rule, member)
    }

    fn fits(&self, rule: &Rule, member: ObjectId) -> bool {
        let for_admins = rule.admins || rule.groups.is_empty();
        (for_admins && self.role_of(member) >= Role::Admin)
            || rule.everyone
            || self
                .groups
                .iter()
                .any(|g| rule.groups.contains(&g._id) && g.members.contains(&member))
    }

    fn check(&self, member: ObjectId, what: Permission) -> Result<()> {
        self.check_in(&[], member, what)
    }

    fn check_in(&self, rules: &[Rule], member: ObjectId, what: Permission) -> Result<()> {
        if self.allows_in(rules, member, what) {
            return Ok(());
        }
        self.check_active(member)?;
        Err(what.refusal())
    }

    fn check_active(&self, member: ObjectId) -> Result<()> {
        if self.is_timed_out(member) {
            return Err(Error::Forbidden("You are timed out in this guild"));
        }
        Ok(())
    }
}

/// The part of an account that others in the guild may see.
#[derive(Deserialize)]
struct MemberDoc {
    _id: ObjectId,
    name: String,
}

#[derive(Deserialize)]
struct MembershipDoc {
    #[serde(default)]
    guilds: Vec<ObjectId>,
}

#[derive(Clone, Serialize)]
pub struct Guild {
    id: String,
    name: String,
    /// Id of the picture.
    icon: Option<String>,
    owner_id: Option<String>,
    admin_ids: Vec<String>,
    /// What every member may do.
    everyone: Permissions,
    groups: Vec<Group>,
    emoji: Vec<EmojiJson>,
    stickers: Vec<EmojiJson>,
    sounds: Vec<SoundJson>,
    sections: Vec<SectionJson>,
    timeouts: Vec<TimeoutJson>,
    nicknames: Vec<NicknameJson>,
}

#[derive(Clone, Serialize)]
pub struct Group {
    id: String,
    name: String,
    permissions: Permissions,
    member_ids: Vec<String>,
    color: String,
}

impl From<GroupDoc> for Group {
    fn from(g: GroupDoc) -> Self {
        Self {
            id: g._id.to_hex(),
            name: g.name,
            permissions: g.permissions,
            color: g.color,
            member_ids: g.members.iter().map(|id| id.to_hex()).collect(),
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Member {
    pub id: String,
    pub name: String,
}

impl From<Mention> for Member {
    fn from(m: Mention) -> Self {
        Self {
            id: m.id.to_hex(),
            name: m.name,
        }
    }
}

impl From<MemberDoc> for Member {
    fn from(m: MemberDoc) -> Self {
        Self {
            id: m._id.to_hex(),
            name: m.name,
        }
    }
}

impl From<GuildDoc> for Guild {
    fn from(g: GuildDoc) -> Self {
        Self {
            everyone: g.everyone(),
            id: g._id.to_hex(),
            name: g.name,
            icon: g.icon.map(|id| id.to_hex()),
            owner_id: g.owner.map(|id| id.to_hex()),
            admin_ids: g.admins.iter().map(|id| id.to_hex()).collect(),
            groups: g.groups.into_iter().map(Group::from).collect(),
            emoji: g.emoji.iter().map(EmojiJson::from).collect(),
            stickers: g.stickers.iter().map(EmojiJson::from).collect(),
            sounds: g.sounds.iter().map(SoundJson::from).collect(),
            sections: g.sections.iter().map(SectionJson::from).collect(),
            timeouts: g
                .timeouts
                .iter()
                .filter(|t| !t.is_over())
                .map(TimeoutJson::from)
                .collect(),
            nicknames: g.nicknames.iter().map(NicknameJson::from).collect(),
        }
    }
}

const OWNER_ONLY: Error = Error::Forbidden("Only the owner of this guild can do that");
const MISSING: Error = Error::NotFound("That guild does not exist");

fn guilds(db: &Database) -> Collection<GuildDoc> {
    db.collection("guilds")
}

/// Accounts, seen as what this file needs of them.
fn accounts<T: Send + Sync>(db: &Database) -> Collection<T> {
    db.collection("users")
}

/// Makes sure that the original guild exists, and returns its id. Accounts from before there
/// were guilds join it. Leaving it later leaves an empty list behind, so nobody is put back.
pub async fn prepare(db: &Database) -> mongodb::error::Result<ObjectId> {
    deletion::finish(db).await?;
    let original = match guilds(db).find_one(doc! { "original": true }).await? {
        Some(guild) => guild._id,
        None => {
            let guild = GuildDoc {
                original: true,
                ..new_guild("Open Comms", None)
            };
            guilds(db).insert_one(&guild).await?;
            guild._id
        }
    };
    let accounts = accounts::<MembershipDoc>(db);
    accounts
        .create_index(IndexModel::builder().keys(doc! { "guilds": 1 }).build())
        .await?;
    accounts
        .update_many(
            doc! { "guilds": { "$exists": false } },
            doc! { "$set": { "guilds": [original] } },
        )
        .await?;
    give_owners(db).await?;
    Ok(original)
}

/// Guilds from before there were roles get an owner: whoever created it or else, as in the
/// original guild, whoever has had an account for the longest time.
async fn give_owners(db: &Database) -> mongodb::error::Result<()> {
    let all: Vec<GuildDoc> = guilds(db).find(doc! {}).await?.try_collect().await?;
    for guild in all {
        let mut members = members(db, guild._id).await?;
        members.sort_by_key(|m| m._id);
        let is_in = |id: &ObjectId| members.iter().any(|m| m._id == *id);
        if guild.owner.as_ref().is_some_and(is_in) {
            continue;
        }
        let first = members.first().map(|m| m._id);
        let owner = guild.created_by.filter(is_in).or(first);
        if owner != guild.owner {
            guilds(db)
                .update_one(
                    doc! { "_id": guild._id },
                    doc! { "$set": { "owner": owner } },
                )
                .await?;
        }
    }
    Ok(())
}

fn new_guild(name: &str, created_by: Option<ObjectId>) -> GuildDoc {
    GuildDoc {
        _id: ObjectId::new(),
        name: name.to_owned(),
        created_by,
        owner: created_by,
        admins: Vec::new(),
        members_invite: false,
        everyone: Some(Permission::usual()),
        groups: Vec::new(),
        emoji: Vec::new(),
        stickers: Vec::new(),
        sounds: Vec::new(),
        silenced: Vec::new(),
        sections: Vec::new(),
        bans: Vec::new(),
        timeouts: Vec::new(),
        nicknames: Vec::new(),
        icon: None,
        created_at: DateTime::now(),
        original: false,
    }
}

pub async fn original(db: &Database) -> Result<ObjectId> {
    let guild = guilds(db).find_one(doc! { "original": true }).await?;
    Ok(guild.ok_or(MISSING)?._id)
}

pub async fn owner(db: &Database, id: ObjectId) -> mongodb::error::Result<Option<ObjectId>> {
    let guild = guilds(db).find_one(doc! { "_id": id }).await?;
    Ok(guild.and_then(|g| g.owner))
}

/// The guilds that someone is in, in the order in which they joined.
pub async fn of_user(db: &Database, user: ObjectId) -> mongodb::error::Result<Vec<ObjectId>> {
    let found = accounts::<MembershipDoc>(db)
        .find_one(doc! { "_id": user })
        .projection(doc! { "guilds": 1 })
        .await?;
    Ok(found.map(|m| m.guilds).unwrap_or_default())
}

pub async fn is_member(db: &Database, user: ObjectId, guild: ObjectId) -> Result<bool> {
    Ok(of_user(db, user).await?.contains(&guild))
}

async fn find(db: &Database, id: ObjectId) -> Result<GuildDoc> {
    let guild = guilds(db).find_one(doc! { "_id": id }).await?;
    guild.ok_or(MISSING)
}

/// Finds a guild in which the user has at least this role. For people who are not in it, it
/// looks as if it did not exist.
async fn open_as(app: &App, user: &User, id: &str, role: Role) -> Result<GuildDoc> {
    let id = ObjectId::parse_str(id).map_err(|_| MISSING)?;
    if !is_member(&app.db, user.id, id).await? {
        return Err(MISSING);
    }
    let guild = find(&app.db, id).await?;
    guild.require(user.id, role)?;
    Ok(guild)
}

/// Finds a guild that the user is in, provided they may do this there.
async fn open_to(app: &App, user: &User, id: &str, what: Permission) -> Result<GuildDoc> {
    let guild = open_as(app, user, id, Role::Member).await?;
    guild.check(user.id, what)?;
    Ok(guild)
}

/// The id of a guild, provided the user may manage its channels.
pub async fn open_for_channels(app: &App, user: &User, id: &str) -> Result<ObjectId> {
    let guild = open_to(app, user, id, Permission::ManageChannels).await?;
    Ok(guild._id)
}

pub async fn sections(db: &Database, id: ObjectId) -> Result<Vec<Section>> {
    Ok(find(db, id).await?.sections)
}

/// Changes the list of sections as a whole, unless someone else does at the same moment.
pub async fn change_sections<T>(
    app: &App,
    id: ObjectId,
    action: impl FnOnce(&mut Vec<Section>) -> Result<T>,
) -> Result<T> {
    let before = sections(&app.db, id).await?;
    let mut after = before.clone();
    let result = action(&mut after)?;
    let filter = if before.is_empty() {
        doc! { "_id": id, "sections.0": { "$exists": false } }
    } else {
        doc! { "_id": id, "sections": to_bson(&before)? }
    };
    let update = doc! { "$set": { "sections": to_bson(&after)? } };
    let busy = Error::Conflict("Someone else just changed the sections. Try again");
    change(app, filter, update).await?.ok_or(busy)?;
    Ok(result)
}

/// The id of a guild, provided the user may plan events there, which is for those who may write.
pub async fn open_for_events(app: &App, user: &User, id: &str) -> Result<ObjectId> {
    let guild = open_as(app, user, id, Role::Member).await?;
    guild.check_active(user.id)?;
    if !guild.allows(user.id, Permission::Write) {
        return Err(Error::Forbidden("You are not allowed to plan events here"));
    }
    Ok(guild._id)
}

/// The id of a guild, provided the user may change its emoji.
pub async fn open_for_emoji(app: &App, user: &User, id: &str) -> Result<ObjectId> {
    let guild = open_to(app, user, id, Permission::ManageEmoji).await?;
    Ok(guild._id)
}

/// The guild and the icon it has, provided the user may change that.
pub async fn open_for_icon(
    app: &App,
    user: &User,
    id: &str,
) -> Result<(ObjectId, Option<ObjectId>)> {
    let guild = open_to(app, user, id, Permission::ManageGuild).await?;
    Ok((guild._id, guild.icon))
}

/// Fails when someone else changed the icon meanwhile, so that no picture is left behind.
pub async fn replace_icon(
    app: &App,
    id: ObjectId,
    old: Option<ObjectId>,
    new: Option<ObjectId>,
) -> Result<()> {
    // Null also finds guilds that never had one.
    let filter = doc! { "_id": id, "icon": old };
    let update = doc! { "$set": { "icon": new } };
    change(app, filter, update).await?.ok_or(Error::Conflict(
        "Someone else has just changed the icon. Try again",
    ))?;
    Ok(())
}

pub async fn add_emoji(app: &App, id: ObjectId, list: emoji::List, emoji: &Emoji) -> Result<()> {
    let guild = find(&app.db, id).await?;
    let there = match list {
        emoji::List::Emoji => guild.emoji,
        emoji::List::Stickers => guild.stickers,
    };
    if there.len() >= list.limit() {
        return Err(list.full());
    }
    let field = list.field();
    let mut filter = doc! { "_id": id };
    filter.insert(format!("{field}.name"), doc! { "$ne": &emoji.name });
    // Also counts what others are adding at this moment.
    let last = format!("{field}.{}", list.limit() - 1);
    filter.insert(last, doc! { "$exists": false });
    let mut added = Document::new();
    added.insert(field, to_bson(emoji)?);
    let update = doc! { "$push": added };
    change(app, filter, update).await?.ok_or(list.taken())?;
    Ok(())
}

pub async fn remove_emoji(
    app: &App,
    id: ObjectId,
    list: emoji::List,
    emoji: ObjectId,
) -> Result<()> {
    let mut filter = doc! { "_id": id };
    filter.insert(format!("{}.id", list.field()), emoji);
    let mut gone = Document::new();
    gone.insert(list.field(), doc! { "id": emoji });
    let update = doc! { "$pull": gone };
    change(app, filter, update).await?.ok_or(list.missing())?;
    Ok(())
}

pub async fn add_sound(app: &App, id: ObjectId, sound: &Sound) -> Result<()> {
    if find(&app.db, id).await?.sounds.len() >= MAX_SOUNDS {
        return Err(Error::Invalid("A guild can have up to 50 sounds"));
    }
    // The filter also counts sounds that others are adding at this moment.
    let mut filter = doc! { "_id": id, "sounds.name_key": { "$ne": &sound.name_key } };
    filter.insert(
        format!("sounds.{}", MAX_SOUNDS - 1),
        doc! { "$exists": false },
    );
    let update = doc! { "$push": { "sounds": to_bson(sound)? } };
    let taken = Error::Conflict("There is already a sound with that name");
    change(app, filter, update).await?.ok_or(taken)?;
    Ok(())
}

/// Returns the name it had.
pub async fn remove_sound(app: &App, id: ObjectId, sound: ObjectId) -> Result<String> {
    let missing = Error::NotFound("That sound does not exist");
    let known = find(&app.db, id).await?.sounds;
    let Some(name) = known.into_iter().find(|s| s.id == sound).map(|s| s.name) else {
        return Err(missing);
    };
    let filter = doc! { "_id": id, "sounds.id": sound };
    let update = doc! { "$pull": { "sounds": { "id": sound } } };
    change(app, filter, update).await?.ok_or(missing)?;
    Ok(name)
}

pub async fn has_sound(db: &Database, id: ObjectId, sound: ObjectId) -> Result<bool> {
    let filter = doc! { "_id": id, "sounds.id": sound };
    Ok(guilds(db).count_documents(filter).await? > 0)
}

/// Finds someone whose calls in a guild the user may moderate. Returns the ids of both.
pub async fn open_for_calls(
    app: &App,
    user: &User,
    id: &str,
    member: &str,
) -> Result<(ObjectId, ObjectId)> {
    let guild = open_to(app, user, id, Permission::ManageCalls).await?;
    let member = other_member(app, user, &guild, member).await?;
    guild.check_over(user.id, member)?;
    Ok((guild._id, member))
}

/// Returns whether that changed anything.
pub async fn set_silenced(db: &Database, id: ObjectId, member: ObjectId, on: bool) -> Result<bool> {
    let change = if on { "$addToSet" } else { "$pull" };
    let done = guilds(db)
        .update_one(doc! { "_id": id }, doc! { change: { "silenced": member } })
        .await?;
    Ok(done.modified_count > 0)
}

/// Everyone whom a moderator muted, in all guilds.
pub async fn silenced(db: &Database) -> mongodb::error::Result<Silenced> {
    let found: Vec<GuildDoc> = guilds(db)
        .find(doc! { "silenced.0": { "$exists": true } })
        .await?
        .try_collect()
        .await?;
    let pairs = |g: GuildDoc| g.silenced.into_iter().map(move |person| (g._id, person));
    Ok(found.into_iter().flat_map(pairs).collect())
}

/// The emoji or stickers of these guilds, in the order of the guilds.
pub async fn emoji(db: &Database, ids: &[ObjectId], list: emoji::List) -> Result<Vec<Emoji>> {
    let mut found: Vec<GuildDoc> = guilds(db)
        .find(doc! { "_id": { "$in": ids } })
        .await?
        .try_collect()
        .await?;
    found.sort_by_key(|guild| ids.iter().position(|id| *id == guild._id));
    let of = |guild: GuildDoc| match list {
        emoji::List::Emoji => guild.emoji,
        emoji::List::Stickers => guild.stickers,
    };
    Ok(found.into_iter().flat_map(of).collect())
}

/// Whether one of these people, who are all in the guild, may do this in a channel with these
/// rules.
pub async fn allows(
    db: &Database,
    id: ObjectId,
    rules: &[Rule],
    people: &[ObjectId],
    what: Permission,
) -> Result<bool> {
    let guild = find(db, id).await?;
    Ok(people.iter().any(|p| guild.allows_in(rules, *p, what)))
}

/// The same as an error that says why not.
pub async fn check_in(
    db: &Database,
    id: ObjectId,
    rules: &[Rule],
    person: ObjectId,
    what: Permission,
) -> Result<()> {
    find(db, id).await?.check_in(rules, person, what)
}

/// Checks that someone is not timed out, for what needs no permission otherwise.
pub async fn check_active(db: &Database, id: ObjectId, person: ObjectId) -> Result<()> {
    find(db, id).await?.check_active(person)
}

/// What people are called in a guild, for those who are not called by their name.
pub async fn nicknames(
    db: &Database,
    id: ObjectId,
) -> mongodb::error::Result<HashMap<ObjectId, String>> {
    let guild = guilds(db).find_one(doc! { "_id": id }).await?;
    let nicknames = guild.map(|g| g.nicknames).unwrap_or_default();
    Ok(nicknames.into_iter().map(|n| (n.user, n.name)).collect())
}

/// The groups in a guild, with who is in them.
pub async fn groups(db: &Database, id: ObjectId) -> Result<Vec<(Mention, Vec<ObjectId>)>> {
    let groups = find(db, id).await?.groups.into_iter();
    let group = |g: GroupDoc| {
        let mention = Mention {
            id: g._id,
            name: g.name,
        };
        (mention, g.members)
    };
    Ok(groups.map(group).collect())
}

/// The ids of the groups in a guild, provided the user may choose permissions there.
pub async fn open_for_rules(app: &App, user: &User, id: ObjectId) -> Result<Vec<ObjectId>> {
    let guild = open_as(app, user, &id.to_hex(), Role::Admin).await?;
    Ok(guild.groups.iter().map(|g| g._id).collect())
}

/// Takes people out of the calls in a guild that they may no longer be in.
pub async fn end_forbidden_calls(app: &App, id: ObjectId) -> Result<()> {
    let guild = find(&app.db, id).await?;
    let people = members(&app.db, id).await?;
    for (channel_id, rules) in chat::voice_rules(&app.db, id).await? {
        let people = people.iter().map(|m| m._id);
        app.sfu.send(Command::Restrict {
            channel_id,
            allowed: people
                .filter(|person| guild.allows_in(&rules, *person, Permission::Voice))
                .collect(),
        });
    }
    Ok(())
}

/// Adds a group for people who were in a private channel, from when there were such channels.
/// Everyone in the guild sees the names of groups, so this one gives nothing away.
pub async fn add_private_group(
    db: &Database,
    id: ObjectId,
    people: &[ObjectId],
) -> Result<ObjectId> {
    let guild = find(db, id).await?;
    let taken = |key: &str| guild.groups.iter().any(|g| g.name_key == key);
    let number = (1..)
        .find(|n| !taken(&format!("private {n}")))
        .unwrap_or_default();
    let group = GroupDoc {
        _id: ObjectId::new(),
        name: format!("Private {number}"),
        name_key: format!("private {number}"),
        permissions: Permissions::new(),
        members: people.to_vec(),
        color: String::new(),
    };
    guilds(db)
        .update_one(
            doc! { "_id": id },
            doc! { "$push": { "groups": to_bson(&group)? } },
        )
        .await?;
    Ok(group._id)
}

/// The name of a guild and the ids of everyone in it, for notifications.
pub async fn audience(
    db: &Database,
    id: ObjectId,
) -> mongodb::error::Result<(String, HashSet<ObjectId>)> {
    let guild = guilds(db).find_one(doc! { "_id": id }).await?;
    let members = members(db, id).await?;
    Ok((
        guild.map(|g| g.name).unwrap_or_default(),
        members.into_iter().map(|m| m._id).collect(),
    ))
}

async fn members(db: &Database, guild: ObjectId) -> mongodb::error::Result<Vec<MemberDoc>> {
    accounts::<MemberDoc>(db)
        .find(doc! { "guilds": guild })
        .projection(doc! { "name": 1 })
        .sort(doc! { "name_key": 1 })
        .await?
        .try_collect()
        .await
}

/// Everyone else who is in a guild with this user. They can write to each other.
pub async fn acquaintances(db: &Database, user: ObjectId) -> mongodb::error::Result<Vec<Member>> {
    let guilds = of_user(db, user).await?;
    people(
        db,
        doc! { "guilds": { "$in": guilds }, "_id": { "$ne": user } },
    )
    .await
}

/// The names of these people, by their id.
pub async fn names(
    db: &Database,
    ids: HashSet<ObjectId>,
) -> mongodb::error::Result<HashMap<String, String>> {
    let found = people(db, doc! { "_id": { "$in": Vec::from_iter(ids) } }).await?;
    Ok(found.into_iter().map(|m| (m.id, m.name)).collect())
}

/// What to call someone in the log.
pub async fn name_of(db: &Database, id: ObjectId) -> mongodb::error::Result<String> {
    let mut names = names(db, HashSet::from([id])).await?;
    Ok(names.remove(&id.to_hex()).unwrap_or_default())
}

async fn people(db: &Database, filter: Document) -> mongodb::error::Result<Vec<Member>> {
    accounts::<MemberDoc>(db)
        .find(filter)
        .projection(doc! { "name": 1 })
        .sort(doc! { "name_key": 1 })
        .await?
        .map_ok(Member::from)
        .try_collect()
        .await
}

pub async fn list(State(app): State<App>, user: User) -> Result<Json<Vec<Guild>>> {
    let ids = of_user(&app.db, user.id).await?;
    let mut found: Vec<GuildDoc> = guilds(&app.db)
        .find(doc! { "_id": { "$in": &ids } })
        .await?
        .try_collect()
        .await?;
    found.sort_by_key(|guild| ids.iter().position(|id| *id == guild._id));
    Ok(Json(found.into_iter().map(Guild::from).collect()))
}

#[derive(Deserialize)]
pub struct Name {
    name: String,
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if !(1..=40).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a guild name of 1 to 40 characters"));
    }
    Ok(name)
}

/// Applies a change to a guild and shows it to everyone in there.
async fn change(app: &App, filter: Document, update: Document) -> Result<Option<Guild>> {
    let changed = guilds(&app.db)
        .find_one_and_update(filter, update)
        .return_document(ReturnDocument::After)
        .await?;
    Ok(changed.map(|guild| show(app, guild)))
}

fn show(app: &App, guild: GuildDoc) -> Guild {
    let id = guild._id;
    let shown = Guild::from(guild);
    let message = ServerMsg::GuildChanged {
        guild: shown.clone(),
    };
    app.bus.send(To::Guild(id), &message);
    shown
}

/// The same for changes that may take permissions away. Whoever may no longer be in calls
/// leaves the one they are in.
async fn change_permissions(
    app: &App,
    filter: Document,
    update: Document,
) -> Result<Option<Guild>> {
    let changed = guilds(&app.db)
        .find_one_and_update(filter, update)
        .return_document(ReturnDocument::After)
        .await?;
    let Some(guild) = changed else {
        return Ok(None);
    };
    end_forbidden_calls(app, guild._id).await?;
    let id = guild._id;
    let guild = show(app, guild);
    chat::update_audiences(app, id).await?;
    Ok(Some(guild))
}

pub async fn create(
    State(app): State<App>,
    user: User,
    Json(input): Json<Name>,
) -> Result<(StatusCode, Json<Guild>)> {
    let guild = new_guild(valid_name(&input.name)?, Some(user.id));
    guilds(&app.db).insert_one(&guild).await?;
    chat::add_first_channels(&app.db, guild._id).await?;
    // Last, so that nobody sees a guild that is only half there.
    let guild = add_member(&app, user.id, guild._id).await?;
    Ok((StatusCode::CREATED, Json(guild)))
}

#[derive(Deserialize)]
pub struct Settings {
    name: Option<String>,
    /// What every member may do. Only the owner and admins can change this.
    everyone: Option<Permissions>,
}

pub async fn update(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Settings>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Member).await?;
    let mut set = Document::new();
    if let Some(name) = &input.name {
        guild.check(user.id, Permission::ManageGuild)?;
        set.insert("name", valid_name(name)?);
    }
    if let Some(everyone) = &input.everyone {
        guild.require(user.id, Role::Admin)?;
        check_guild_wide(everyone)?;
        set.insert("everyone", to_bson(everyone)?);
    }
    if set.is_empty() {
        return Err(Error::Invalid("There is nothing to change"));
    }
    change_permissions(&app, doc! { "_id": guild._id }, doc! { "$set": set }).await?;
    if let Some(name) = input.name.as_deref().map(str::trim)
        && name != guild.name
    {
        let what = format!("renamed the guild from {} to {name}", guild.name);
        log::note(&app, guild._id, &user, what).await;
    }
    if let Some(everyone) = &input.everyone {
        note_permissions(&app, &guild, &user, "everyone", &guild.everyone(), everyone).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn note_permissions(
    app: &App,
    guild: &GuildDoc,
    user: &User,
    who: &str,
    before: &Permissions,
    after: &Permissions,
) {
    let labels = |all: Vec<&Permission>| {
        let labels: Vec<&str> = all.into_iter().map(|p| p.label()).collect();
        labels.join(", ")
    };
    let added = labels(after.difference(before).collect());
    let taken = labels(before.difference(after).collect());
    if !added.is_empty() {
        log::note(app, guild._id, user, format!("allowed {who} to {added}")).await;
    }
    if !taken.is_empty() {
        let what = format!("no longer allows {who} to {taken}");
        log::note(app, guild._id, user, what).await;
    }
}

fn check_guild_wide(permissions: &Permissions) -> Result<()> {
    if permissions.contains(&Permission::View) {
        return Err(Error::Invalid(
            "Who sees a channel is chosen in the channel",
        ));
    }
    Ok(())
}

fn to_bson(value: &impl Serialize) -> Result<Bson> {
    bson::serialize_to_bson(value).map_err(|e| Error::Internal(e.into()))
}

#[derive(Deserialize)]
pub struct NewGroup {
    name: String,
    #[serde(default)]
    permissions: Permissions,
}

#[derive(Serialize)]
pub struct GroupId {
    id: String,
}

const NO_GROUP: Error = Error::NotFound("That group does not exist");
const GROUP_NAME_TAKEN: Error = Error::Conflict("There is already a group with that name");

/// The name of a group, and the same in the form that is unique in a guild.
fn group_name(name: &str) -> Result<(&str, String)> {
    let name = name.trim();
    if !(1..=40).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a group name of 1 to 40 characters"));
    }
    let key = name.to_lowercase();
    if key == EVERYONE {
        return Err(GROUP_NAME_TAKEN);
    }
    Ok((name, key))
}

pub async fn create_group(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<NewGroup>,
) -> Result<(StatusCode, Json<GroupId>)> {
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    let (name, name_key) = group_name(&input.name)?;
    check_guild_wide(&input.permissions)?;
    if guild.groups.len() >= MAX_GROUPS as usize {
        return Err(Error::Invalid("A guild can have up to 25 groups"));
    }
    let group = GroupDoc {
        _id: ObjectId::new(),
        name: name.to_owned(),
        name_key,
        permissions: input.permissions,
        members: Vec::new(),
        color: String::new(),
    };
    // The filter also counts groups that others are adding at this moment.
    let last = format!("groups.{}", MAX_GROUPS - 1);
    let mut filter = doc! { "_id": guild._id, "groups.name_key": { "$ne": &group.name_key } };
    filter.insert(last, doc! { "$exists": false });
    let update = doc! { "$push": { "groups": to_bson(&group)? } };
    change(&app, filter, update)
        .await?
        .ok_or(GROUP_NAME_TAKEN)?;
    let what = format!("added the group {}", group.name);
    log::note(&app, guild._id, &user, what).await;
    let id = group._id.to_hex();
    Ok((StatusCode::CREATED, Json(GroupId { id })))
}

/// Finds a group in a guild where the user manages the groups.
async fn open_group(app: &App, user: &User, id: &str, group: &str) -> Result<(GuildDoc, ObjectId)> {
    let guild = open_as(app, user, id, Role::Admin).await?;
    let group = ObjectId::parse_str(group).map_err(|_| NO_GROUP)?;
    if !guild.groups.iter().any(|g| g._id == group) {
        return Err(NO_GROUP);
    }
    Ok((guild, group))
}

#[derive(Deserialize)]
pub struct GroupChange {
    name: Option<String>,
    permissions: Option<Permissions>,
    /// Empty for none.
    color: Option<String>,
}

pub async fn update_group(
    State(app): State<App>,
    user: User,
    Path((id, group)): Path<(String, String)>,
    Json(input): Json<GroupChange>,
) -> Result<StatusCode> {
    let (guild, group) = open_group(&app, &user, &id, &group).await?;
    let mut set = Document::new();
    // `$` stands for the group that the filter finds.
    let filter = doc! { "_id": guild._id, "groups._id": group };
    if let Some(name) = &input.name {
        let (name, key) = group_name(name)?;
        let same = |g: &GroupDoc| g._id != group && g.name_key == key;
        if guild.groups.iter().any(same) {
            return Err(GROUP_NAME_TAKEN);
        }
        set.insert("groups.$.name", name);
        set.insert("groups.$.name_key", key);
    }
    if let Some(permissions) = &input.permissions {
        check_guild_wide(permissions)?;
        set.insert("groups.$.permissions", to_bson(permissions)?);
    }
    if let Some(color) = &input.color {
        if !color.is_empty() && !COLORS.contains(&color.as_str()) {
            return Err(Error::Invalid("That is not one of the colours"));
        }
        set.insert("groups.$.color", color);
    }
    if set.is_empty() {
        return Err(Error::Invalid("There is nothing to change"));
    }
    change_permissions(&app, filter, doc! { "$set": set })
        .await?
        .ok_or(NO_GROUP)?;
    if let Some(before) = guild.groups.iter().find(|g| g._id == group) {
        let who = &before.name;
        if let Some(name) = input.name.as_deref().map(str::trim)
            && name != who
        {
            let what = format!("renamed the group {who} to {name}");
            log::note(&app, guild._id, &user, what).await;
        }
        if let Some(permissions) = &input.permissions {
            note_permissions(&app, &guild, &user, who, &before.permissions, permissions).await;
        }
        if input.color.is_some_and(|color| color != before.color) {
            let what = format!("changed the colour of the group {who}");
            log::note(&app, guild._id, &user, what).await;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_group(
    State(app): State<App>,
    user: User,
    Path((id, group)): Path<(String, String)>,
) -> Result<StatusCode> {
    let (guild, group) = open_group(&app, &user, &id, &group).await?;
    chat::forget_group(&app.db, guild._id, group).await?;
    let update = doc! { "$pull": { "groups": { "_id": group } } };
    change_permissions(&app, doc! { "_id": guild._id }, update).await?;
    let what = format!("deleted the group {}", guild.group_name(group));
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn add_to_group(
    State(app): State<App>,
    user: User,
    Path((id, group, member)): Path<(String, String, String)>,
) -> Result<StatusCode> {
    let (guild, group) = open_group(&app, &user, &id, &group).await?;
    let member = member_of(&app, &guild, &member).await?;
    let filter = doc! { "_id": guild._id, "groups._id": group };
    let update = doc! { "$addToSet": { "groups.$.members": member } };
    change_permissions(&app, filter, update)
        .await?
        .ok_or(NO_GROUP)?;
    let who = name_of(&app.db, member).await?;
    let what = format!("added {who} to the group {}", guild.group_name(group));
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_from_group(
    State(app): State<App>,
    user: User,
    Path((id, group, member)): Path<(String, String, String)>,
) -> Result<StatusCode> {
    let (guild, group) = open_group(&app, &user, &id, &group).await?;
    let member = member_of(&app, &guild, &member).await?;
    let filter = doc! { "_id": guild._id, "groups._id": group };
    let update = doc! { "$pull": { "groups.$.members": member } };
    change_permissions(&app, filter, update)
        .await?
        .ok_or(NO_GROUP)?;
    let who = name_of(&app.db, member).await?;
    let what = format!("took {who} out of the group {}", guild.group_name(group));
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_members(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<Json<Vec<Member>>> {
    let guild = open_as(&app, &user, &id, Role::Member).await?;
    let found = members(&app.db, guild._id)
        .await?
        .into_iter()
        .map(Member::from);
    Ok(Json(found.collect()))
}

async fn member_of(app: &App, guild: &GuildDoc, id: &str) -> Result<ObjectId> {
    let missing = || Error::NotFound("That person is not in this guild");
    let id = ObjectId::parse_str(id).map_err(|_| missing())?;
    if !is_member(&app.db, id, guild._id).await? {
        return Err(missing());
    }
    Ok(id)
}

/// Finds another member, for something that the user wants to do to them.
async fn other_member(app: &App, user: &User, guild: &GuildDoc, id: &str) -> Result<ObjectId> {
    let id = member_of(app, guild, id).await?;
    if id == user.id {
        return Err(Error::Invalid("You cannot do this to yourself"));
    }
    Ok(id)
}

#[derive(Deserialize)]
pub struct NewRole {
    role: Role,
}

/// Making someone the owner makes the owner before them an admin.
pub async fn set_role(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
    Json(input): Json<NewRole>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Owner).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    let update = match input.role {
        Role::Owner => doc! { "$set": { "owner": member }, "$addToSet": { "admins": user.id } },
        Role::Admin => doc! { "$addToSet": { "admins": member } },
        Role::Member => doc! { "$pull": { "admins": member } },
    };
    // The filter keeps someone who has just handed over the guild from doing it again.
    change_permissions(&app, doc! { "_id": guild._id, "owner": user.id }, update)
        .await?
        .ok_or(OWNER_ONLY)?;
    let who = name_of(&app.db, member).await?;
    let what = match input.role {
        Role::Owner => format!("made {who} the owner"),
        Role::Admin => format!("made {who} an admin"),
        Role::Member => format!("made {who} an ordinary member"),
    };
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_member(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
    Query(input): Query<Reason>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::RemovePeople).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    guild.check_over(user.id, member)?;
    let reason = input.checked()?;
    drop_member(&app, &guild, member).await?;
    // Otherwise they could come back with an invite they made before.
    auth::cancel_invites(&app.db, guild._id, guild.original, Some(member)).await?;
    let what = format!("removed {}", name_of(&app.db, member).await?);
    log::note_with(&app, guild._id, &user, what, reason).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn leave(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Member).await?;
    if guild.role_of(user.id) == Role::Owner {
        if members(&app.db, guild._id).await?.len() > 1 {
            return Err(Error::Invalid(
                "Make someone else the owner before you leave",
            ));
        }
        // Whoever comes next, with an invite that is still open, becomes the owner.
        guilds(&app.db)
            .update_one(
                doc! { "_id": guild._id },
                doc! { "$set": { "owner": null } },
            )
            .await?;
    }
    drop_member(&app, &guild, user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn drop_member(app: &App, guild: &GuildDoc, member: ObjectId) -> Result<()> {
    let id = guild._id;
    accounts::<MembershipDoc>(&app.db)
        .update_one(doc! { "_id": member }, doc! { "$pull": { "guilds": id } })
        .await?;
    app.bus.publish(Event::Left { user: member, id });
    calendar::forget_person(app, id, member).await?;
    // They are an ordinary member if they ever come back.
    let mut gone = Document::new();
    if guild.admins.contains(&member) {
        gone.insert("admins", member);
    }
    // Guilds from before there were groups have no list of them, which `$[]` needs.
    if guild.groups.iter().any(|g| g.members.contains(&member)) {
        gone.insert("groups.$[].members", member);
    }
    if guild.nicknames.iter().any(|n| n.user == member) {
        gone.insert("nicknames", doc! { "user": member });
    }
    if !gone.is_empty() {
        change(app, doc! { "_id": id }, doc! { "$pull": gone }).await?;
    }
    chat::update_audiences(app, id).await?;
    Ok(())
}

#[derive(Serialize)]
pub struct InviteJson {
    code: String,
}

pub async fn create_invite(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<InviteJson>)> {
    let guild = open_to(&app, &user, &id, Permission::Invite).await?;
    let code = auth::new_invite(&app.db, Some(user.id), Some(guild._id))
        .await
        .map_err(Error::Internal)?;
    Ok((StatusCode::CREATED, Json(InviteJson { code })))
}

#[derive(Serialize)]
pub struct OpenInvites {
    count: u64,
}

pub async fn count_invites(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<Json<OpenInvites>> {
    let guild = open_to(&app, &user, &id, Permission::ManageGuild).await?;
    let count = auth::count_invites(&app.db, guild._id, guild.original).await?;
    Ok(Json(OpenInvites { count }))
}

pub async fn cancel_invites(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::ManageGuild).await?;
    auth::cancel_invites(&app.db, guild._id, guild.original, None).await?;
    log::note(&app, guild._id, &user, "cancelled the open invites").await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Join {
    invite: String,
}

/// Uses an invite with an existing account.
pub async fn join(
    State(app): State<App>,
    user: User,
    Json(input): Json<Join>,
) -> Result<Json<Guild>> {
    let id = auth::check_invite(&app.db, &input.invite).await?;
    // Someone who is in already does not use up the invite.
    if is_member(&app.db, user.id, id).await? {
        return Ok(Json(find(&app.db, id).await?.into()));
    }
    if find(&app.db, id).await?.is_banned(user.id) {
        return Err(Error::Forbidden("You are banned from this guild"));
    }
    let invite = auth::take_invite(&app.db, &input.invite).await?;
    match add_member(&app, user.id, id).await {
        Ok(guild) => Ok(Json(guild)),
        Err(e) => {
            auth::return_invite(&app.db, invite).await?;
            Err(e)
        }
    }
}

async fn add_member(app: &App, user: ObjectId, id: ObjectId) -> Result<Guild> {
    accounts::<MembershipDoc>(&app.db)
        .update_one(doc! { "_id": user }, doc! { "$addToSet": { "guilds": id } })
        .await?;
    own_if_first(&app.db, user, id).await?;
    chat::update_audiences(app, id).await?;
    chat::read_all(&app.db, user, id).await?;
    let guild = Guild::from(find(&app.db, id).await?);
    app.bus.publish(Event::Joined {
        user,
        id,
        guild: Box::new(guild.clone()),
    });
    profile::show(app, user).await?;
    Ok(guild)
}

/// Whoever comes into a guild that has no owner becomes it. On a new server, that is the
/// first account.
pub async fn own_if_first(db: &Database, user: ObjectId, guild: ObjectId) -> Result<()> {
    guilds(db)
        .update_one(
            doc! { "_id": guild, "owner": null },
            doc! { "$set": { "owner": user } },
        )
        .await?;
    Ok(())
}

/// For the server's administrator: `open-comms make-owner NAME`, for the original guild.
pub async fn make_owner(db: &Database, name: &str) -> anyhow::Result<()> {
    let Some(guild) = guilds(db).find_one(doc! { "original": true }).await? else {
        anyhow::bail!("there is no guild yet; start the app first");
    };
    let person = accounts::<MemberDoc>(db)
        .find_one(doc! { "name_key": name.trim().to_lowercase(), "guilds": guild._id })
        .projection(doc! { "name": 1 })
        .await?;
    let Some(person) = person else {
        anyhow::bail!("there is nobody named {name} in {}", guild.name);
    };
    let mut update = doc! { "$set": { "owner": person._id } };
    if let Some(before) = guild.owner.filter(|id| *id != person._id) {
        update.insert("$addToSet", doc! { "admins": before });
    }
    guilds(db)
        .update_one(doc! { "_id": guild._id }, update)
        .await?;
    chat::store_audiences(db, guild._id)
        .await
        .map_err(|e| anyhow::anyhow!(e.reason()))?;
    println!(
        "{} now owns {}. Open apps show it after a reload.",
        person.name, guild.name
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_add_up() {
        let [owner, admin, helper, member] = [(); 4].map(|_| ObjectId::new());
        let mut guild = new_guild("Chess", Some(owner));
        guild.admins.push(admin);
        guild.groups.push(GroupDoc {
            _id: ObjectId::new(),
            name: "Helpers".to_owned(),
            name_key: "helpers".to_owned(),
            permissions: [Permission::DeleteMessages, Permission::Write].into(),
            members: vec![helper],
            color: String::new(),
        });
        let who = |guild: &GuildDoc, what| {
            [owner, admin, helper, member].map(|person| guild.allows(person, what))
        };
        assert_eq!(who(&guild, Permission::Write), [true; 4]);
        assert_eq!(
            who(&guild, Permission::DeleteMessages),
            [true, true, true, false]
        );
        assert_eq!(who(&guild, Permission::Invite), [true, true, false, false]);
        guild.everyone = Some(Permissions::new());
        assert_eq!(who(&guild, Permission::Write), [true, true, true, false]);

        // The rule of a channel counts instead, whether it allows less or more.
        let in_channel = |everyone, groups| {
            let rules = [Rule {
                permission: Permission::Write,
                everyone,
                groups,
                admins: true,
            }];
            [owner, admin, helper, member]
                .map(|person| guild.allows_in(&rules, person, Permission::Write))
        };
        let helpers = guild.groups[0]._id;
        assert_eq!(in_channel(false, vec![]), [true, true, false, false]);
        assert_eq!(in_channel(false, vec![helpers]), [true, true, true, false]);
        assert_eq!(in_channel(true, vec![]), [true; 4]);

        // A channel can be hidden from the owner and admins, but not from everybody.
        let mut rule = Rule {
            permission: Permission::View,
            everyone: false,
            groups: vec![helpers],
            admins: false,
        };
        let crowd = Crowd {
            guild,
            people: vec![owner, admin, helper, member],
        };
        assert_eq!(crowd.who_may(&rule), [helper]);
        rule.groups.clear();
        assert_eq!(crowd.who_may(&rule), [owner, admin]);
    }

    #[test]
    fn guilds_from_before_there_were_permissions_stay_as_they_were() {
        let mut old = doc! {
            "_id": ObjectId::new(), "name": "Chess", "created_by": null,
            "created_at": DateTime::now(), "members_invite": true,
        };
        let read = |doc: &Document| bson::deserialize_from_document::<GuildDoc>(doc.clone());
        let mut all = Permission::usual();
        assert!(read(&old).unwrap().groups.is_empty());
        old.insert("members_invite", false);
        assert_eq!(read(&old).unwrap().everyone(), all);
        old.insert("members_invite", true);
        all.insert(Permission::Invite);
        assert_eq!(read(&old).unwrap().everyone(), all);
        // What was chosen later counts.
        old.insert("everyone", vec!["write"]);
        assert_eq!(read(&old).unwrap().everyone(), [Permission::Write].into());
    }
}
