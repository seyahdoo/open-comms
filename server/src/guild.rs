//! Guilds: groups of people with channels of their own.
//!
//! Which guilds a person is in is stored with their account. People who are not in a guild
//! cannot find out what is in it, or that it exists.
//!
//! Every guild has one owner, who appoints admins. Both manage its channels, invites and
//! members. Everything else is open to all members.

use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::ReturnDocument};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::{self, User},
    chat,
    error::{Error, Result},
    events::{Event, ServerMsg, To},
    profile,
};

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
    /// Whether ordinary members can invite others too.
    #[serde(default)]
    members_invite: bool,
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

    fn require(&self, member: ObjectId, role: Role) -> Result<()> {
        if self.role_of(member) >= role {
            return Ok(());
        }
        Err(match role {
            Role::Owner => OWNER_ONLY,
            _ => Error::Forbidden("Only the owner and admins of this guild can do that"),
        })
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
    owner_id: Option<String>,
    admin_ids: Vec<String>,
    members_invite: bool,
}

#[derive(Clone, Serialize)]
pub struct Member {
    pub id: String,
    pub name: String,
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
            id: g._id.to_hex(),
            name: g.name,
            owner_id: g.owner.map(|id| id.to_hex()),
            admin_ids: g.admins.iter().map(|id| id.to_hex()).collect(),
            members_invite: g.members_invite,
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
        created_at: DateTime::now(),
        original: false,
    }
}

pub async fn original(db: &Database) -> Result<ObjectId> {
    let guild = guilds(db).find_one(doc! { "original": true }).await?;
    Ok(guild.ok_or(MISSING)?._id)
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

/// The id of a guild, provided the user may manage its channels.
pub async fn open_as_admin(app: &App, user: &User, id: &str) -> Result<ObjectId> {
    Ok(open_as(app, user, id, Role::Admin).await?._id)
}

/// Whether one of these people manages the guild.
pub async fn has_admin(db: &Database, id: ObjectId, people: &[ObjectId]) -> Result<bool> {
    let guild = find(db, id).await?;
    Ok(people.iter().any(|p| guild.role_of(*p) >= Role::Admin))
}

/// Everyone else in a guild that the user is in.
pub async fn others(app: &App, user: &User, id: ObjectId) -> Result<Vec<Member>> {
    let guild = open_as(app, user, &id.to_hex(), Role::Member).await?;
    let all = members(&app.db, guild._id).await?.into_iter();
    Ok(all.filter(|m| m._id != user.id).map(Member::from).collect())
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
    let Some(guild) = changed else {
        return Ok(None);
    };
    let id = guild._id;
    let guild = Guild::from(guild);
    let message = ServerMsg::GuildChanged {
        guild: guild.clone(),
    };
    app.bus.send(To::Guild(id), &message);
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
    members_invite: Option<bool>,
}

pub async fn update(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Settings>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    let mut set = Document::new();
    if let Some(name) = &input.name {
        set.insert("name", valid_name(name)?);
    }
    if let Some(allowed) = input.members_invite {
        set.insert("members_invite", allowed);
    }
    if set.is_empty() {
        return Err(Error::Invalid("There is nothing to change"));
    }
    change(&app, doc! { "_id": guild._id }, doc! { "$set": set }).await?;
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

/// Finds another member, for something that the user wants to do to them.
async fn other_member(app: &App, user: &User, guild: &GuildDoc, id: &str) -> Result<ObjectId> {
    let missing = || Error::NotFound("That person is not in this guild");
    let id = ObjectId::parse_str(id).map_err(|_| missing())?;
    if !is_member(&app.db, id, guild._id).await? {
        return Err(missing());
    }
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
    change(&app, doc! { "_id": guild._id, "owner": user.id }, update)
        .await?
        .ok_or(OWNER_ONLY)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_member(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    if guild.role_of(member) >= guild.role_of(user.id) {
        return Err(Error::Forbidden("Only the owner can remove an admin"));
    }
    drop_member(&app, &guild, member).await?;
    // Otherwise they could come back with an invite they made before.
    auth::cancel_invites(&app.db, guild._id, guild.original, Some(member)).await?;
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
    chat::drop_from_guild(app, id, member).await?;
    // They are an ordinary member if they ever come back.
    if guild.admins.contains(&member) {
        change(
            app,
            doc! { "_id": id },
            doc! { "$pull": { "admins": member } },
        )
        .await?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct InviteJson {
    code: String,
}

/// For the owner and admins and, if they allow it, for everyone in the guild.
pub async fn create_invite(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<InviteJson>)> {
    let guild = open_as(&app, &user, &id, Role::Member).await?;
    if !guild.members_invite {
        guild.require(user.id, Role::Admin)?;
    }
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
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    let count = auth::count_invites(&app.db, guild._id, guild.original).await?;
    Ok(Json(OpenInvites { count }))
}

pub async fn cancel_invites(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    auth::cancel_invites(&app.db, guild._id, guild.original, None).await?;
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
    let guild = Guild::from(find(&app.db, id).await?);
    app.bus.publish(Event::Joined {
        user,
        id,
        guild: guild.clone(),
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
    println!(
        "{} now owns {}. Open apps show it after a reload.",
        person.name, guild.name
    );
    Ok(())
}
