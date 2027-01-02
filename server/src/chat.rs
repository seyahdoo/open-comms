//! Channels, messages, nested replies and reactions.
//!
//! Every reply stores both its direct parent and the top-level message it hangs
//! under. Channels list only top-level messages; a whole reply tree loads with one
//! query on `root_id`.
//!
//! Everything belongs to its channel. For people who are not in its guild, or not in the
//! conversation, it does not exist. Conversations are channels without a guild, see direct.rs.

pub mod forum;
pub mod inbox;

use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use bson::{Bson, DateTime, Document, doc, oid::ObjectId};
use futures_util::{StreamExt, TryStreamExt, future, stream};
use mongodb::{
    Collection, Database, IndexModel,
    options::{IndexOptions, ReturnDocument},
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, MutexGuard};

use crate::{
    App,
    auth::User,
    block, calendar,
    chat::forum::{NewTag, Tag, TagJson},
    direct,
    emoji::{self, Emoji, EmojiJson},
    error::{Error, Result, is_duplicate},
    events::{ServerMsg, To},
    files::{self, Attachment},
    gif::Gif,
    guild::{self, Crowd, Member, Permission, Rule},
    later, log,
    mention::{self, Mention},
    order::{self, Spot},
    poll::{self, NewPoll, Poll, PollJson},
    preview::{self, Preview, hide_spoilers},
    push::{self, KEEP_MESSAGE, Notification, shorten},
    section,
    sfu::Command,
};

const PAGE: usize = 50;
const MAX_REPLIES: i64 = 1000;
const MAX_BODY: usize = 4000;
const MAX_TITLE: usize = 100;
const MAX_TOPIC: usize = 250;
const MAX_PINS: u64 = 100;
/// Six hours.
const MAX_SLOW: i64 = 6 * 60 * 60;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Text,
    Voice,
    /// Its top-level messages are posts with a title, and people talk below each of them.
    Forum,
    /// A conversation between two people.
    Direct,
    /// A conversation between a few people, who can add others.
    Group,
}

#[derive(Serialize, Deserialize)]
pub struct ChannelDoc {
    pub _id: ObjectId,
    /// Null for conversations.
    pub guild_id: Option<ObjectId>,
    /// Empty for conversations that nobody has named.
    pub name: String,
    /// Unique per guild and kind.
    pub name_key: String,
    pub kind: ChannelKind,
    /// Who sees a channel of a guild, when that is not everyone in it.
    #[serde(default)]
    pub view: Option<Rule>,
    /// Whether only `members` can see this channel, out of the people in its guild. Follows
    /// from `view`, see `store_audiences`.
    #[serde(default)]
    pub private: bool,
    /// Who is in a conversation, or sees a private channel.
    #[serde(default)]
    pub members: Vec<ObjectId>,
    /// What the channel is about.
    #[serde(default)]
    pub topic: String,
    /// Where the channel differs from its guild. At most one for each permission.
    #[serde(default)]
    pub rules: Vec<Rule>,
    /// Who has a direct conversation in their list while there are no messages in it.
    #[serde(default)]
    pub opened_by: Vec<ObjectId>,
    /// The section of the guild that it is in.
    #[serde(default)]
    pub section_id: Option<ObjectId>,
    /// Sorts the channels that are in the same section, or in none. See `order`.
    #[serde(default)]
    pub place: f64,
    /// Kept to read, but nothing can be added.
    #[serde(default)]
    pub archived: bool,
    /// Slow mode: how long everyone but moderators has to wait between two messages. 0 is off.
    #[serde(default)]
    pub slow_seconds: i64,
    /// What posts can be tagged with, in forums.
    #[serde(default)]
    pub tags: Vec<Tag>,
    /// The newest message, including replies.
    #[serde(default)]
    pub last_message: Option<ObjectId>,
    pub created_at: DateTime,
}

impl ChannelDoc {
    /// Everyone who can see the channel.
    pub fn audience(&self) -> To {
        match self.guild_id {
            Some(guild) if !self.private => To::Guild(guild),
            _ => To::People(self.members.as_slice().into()),
        }
    }
}

impl MessageDoc {
    /// What to say about it in a notification.
    pub fn summary(&self) -> String {
        match &self.title {
            Some(title) => {
                let text = self.text_summary();
                let between = if text.is_empty() { "" } else { ": " };
                format!("{title}{between}{text}")
            }
            None => self.text_summary(),
        }
    }

    fn text_summary(&self) -> String {
        if self.poll.is_some() {
            return format!("Poll: {}", hide_spoilers(&self.body));
        }
        if !self.body.is_empty() {
            return hide_spoilers(&self.body);
        }
        if let Some(forwarded) = self.forwarded.as_ref().filter(|f| !f.body.is_empty()) {
            let body = hide_spoilers(&forwarded.body);
            return format!("{}: {body}", forwarded.author_name);
        }
        if let Some(sticker) = &self.sticker {
            return format!("Sticker: {}", sticker.name);
        }
        if let Some(gif) = &self.gif {
            return format!("GIF: {}", gif.title);
        }
        let names: Vec<&str> = self.files.iter().map(|f| f.name.as_str()).collect();
        names.join(", ")
    }

    /// What is left of it when it is forwarded, where nobody can vote.
    fn as_text(&self) -> String {
        let mut text = match &self.title {
            Some(title) => format!("**{title}**\n{}", self.body),
            None => self.body.clone(),
        };
        for option in self.poll.iter().flat_map(|poll| &poll.options) {
            text.push_str("\n- ");
            text.push_str(option);
        }
        text
    }

    /// The links in it that get a preview.
    fn links(&self) -> Vec<String> {
        let mut links = preview::links(&self.body);
        if let Some(forwarded) = &self.forwarded {
            for link in preview::links(&forwarded.body) {
                if links.len() < preview::MAX_LINKS && !links.contains(&link) {
                    links.push(link);
                }
            }
        }
        links
    }
}

/// What the server keeps about one person in one channel.
#[derive(Serialize, Deserialize)]
struct MarkDoc {
    user_id: ObjectId,
    channel_id: ObjectId,
    /// The newest message when this person last looked.
    #[serde(default)]
    read: Option<ObjectId>,
    #[serde(default)]
    level: Level,
    /// When they last wrote something here in slow mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wrote_at: Option<DateTime>,
    /// The newest message when they closed this conversation. It is not in their list until
    /// there is a newer one. Without messages, this is the id of the channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closed: Option<ObjectId>,
}

/// What someone wants to be notified of in a channel.
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    #[default]
    All,
    /// Only what is meant for them: mentions and replies.
    Mentions,
    /// Nothing, and the channel does not show up as unread either.
    None,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct MessageDoc {
    pub _id: ObjectId,
    channel_id: ObjectId,
    /// Top-level message of the thread; null when this is one.
    root_id: Option<ObjectId>,
    /// Message this one directly replies to.
    parent_id: Option<ObjectId>,
    author_id: ObjectId,
    pub author_name: String,
    body: String,
    /// Of a post in a forum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    /// The newest message in a post of a forum, which may be the post itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active: Option<ObjectId>,
    /// The tags of a post in a forum, as ids. May have some that are gone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<ObjectId>,
    created_at: DateTime,
    #[serde(default)]
    edited: bool,
    /// A deleted message keeps its place, because replies may hang under it.
    #[serde(default)]
    deleted: bool,
    /// Replies at any depth, without deleted ones. Only maintained on top-level messages.
    reply_count: i64,
    /// Emoji to the ids of the users who reacted with it.
    reactions: Document,
    /// Since when it has been pinned to its channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pinned_at: Option<DateTime>,
    /// Of the links in it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    previews: Vec<Preview>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    files: Vec<Attachment>,
    /// The message that this one passes on. Its files are copied to `files`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    forwarded: Option<Forwarded>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poll: Option<Poll>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sticker: Option<Emoji>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gif: Option<Gif>,
    /// The emoji of guilds that are used in it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    emoji: Vec<Emoji>,
    /// Who is mentioned by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mentions: Vec<Mention>,
    /// The groups that are mentioned.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    groups: Vec<Mention>,
    /// Who was in these groups at that time, and could see the channel.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    in_groups: Vec<ObjectId>,
    /// Whether it mentions everyone in the channel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    everyone: bool,
    /// Who wrote the message that this one replies to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reply_to: Option<ObjectId>,
}

/// What a message was like when it was forwarded. Later changes of it do not matter.
#[derive(Clone, Serialize, Deserialize)]
pub struct Forwarded {
    message_id: String,
    /// The app only names the channel to those who can see it.
    channel_id: String,
    author_name: String,
    body: String,
    #[serde(default)]
    emoji: Vec<Emoji>,
    /// In milliseconds.
    created_at: i64,
}

#[derive(Clone, Serialize)]
pub struct ForwardedJson {
    message_id: String,
    channel_id: String,
    author_name: String,
    body: String,
    emoji: Vec<EmojiJson>,
    created_at: i64,
}

impl From<Forwarded> for ForwardedJson {
    fn from(f: Forwarded) -> Self {
        Self {
            message_id: f.message_id,
            channel_id: f.channel_id,
            author_name: f.author_name,
            body: f.body,
            emoji: f.emoji.iter().map(EmojiJson::from).collect(),
            created_at: f.created_at,
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Channel {
    id: String,
    guild_id: Option<String>,
    name: String,
    kind: ChannelKind,
    private: bool,
    /// Only for conversations and private channels.
    members: Vec<Member>,
    topic: String,
    rules: Vec<ChannelRule>,
    section_id: Option<String>,
    place: f64,
    archived: bool,
    slow_seconds: i64,
    tags: Vec<TagJson>,
}

/// See `Rule`.
#[derive(Clone, Serialize, Deserialize)]
pub struct ChannelRule {
    permission: Permission,
    everyone: bool,
    group_ids: Vec<String>,
    /// Only counts for who sees the channel. The owner and admins may do all else anyway.
    #[serde(default = "yes")]
    admins: bool,
}

fn yes() -> bool {
    true
}

/// A channel as one person sees it.
#[derive(Serialize)]
pub struct OwnChannel {
    #[serde(flatten)]
    channel: Channel,
    unread: bool,
    /// How many messages are unread, up to `MAX_NEWS`.
    news: u64,
    /// How many unread messages are meant for them. In conversations that is all of them.
    pings: usize,
    level: Level,
    /// Sorts conversations by their newest message.
    last_message: Option<String>,
    /// Newer messages than this one are unread.
    read: String,
    /// In slow mode, how many seconds are left until they can write again. Does not take into
    /// account whether it holds for them.
    slow_left: i64,
    /// Whether they closed this conversation, and nothing was written since.
    closed: bool,
}

#[derive(Clone, Serialize)]
pub struct Message {
    id: String,
    channel_id: String,
    root_id: Option<String>,
    parent_id: Option<String>,
    author_id: String,
    author_name: String,
    body: String,
    title: Option<String>,
    active: Option<String>,
    tags: Vec<String>,
    created_at: i64,
    edited: bool,
    deleted: bool,
    reply_count: i64,
    reactions: Vec<Reaction>,
    pinned: bool,
    previews: Vec<Preview>,
    files: Vec<Attachment>,
    forwarded: Option<ForwardedJson>,
    poll: Option<PollJson>,
    sticker: Option<EmojiJson>,
    gif: Option<Gif>,
    emoji: Vec<EmojiJson>,
    mentions: Vec<Member>,
    groups: Vec<Member>,
    in_groups: Vec<String>,
    everyone: bool,
    reply_to: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Reaction {
    emoji: String,
    user_ids: Vec<String>,
}

impl Channel {
    pub async fn load(db: &Database, doc: &ChannelDoc) -> mongodb::error::Result<Self> {
        let names = guild::names(db, doc.members.iter().copied().collect()).await?;
        Ok(Self::new(doc, &names))
    }

    fn new(doc: &ChannelDoc, names: &HashMap<String, String>) -> Self {
        let members = doc.members.iter().map(|id| id.to_hex());
        Self {
            id: doc._id.to_hex(),
            guild_id: doc.guild_id.map(|id| id.to_hex()),
            name: doc.name.clone(),
            kind: doc.kind,
            members: members
                .filter_map(|id| {
                    let name = names.get(&id)?.clone();
                    Some(Member { id, name })
                })
                .collect(),
            private: doc.private,
            topic: doc.topic.clone(),
            rules: doc
                .rules
                .iter()
                .chain(&doc.view)
                .map(|r| ChannelRule {
                    permission: r.permission,
                    everyone: r.everyone,
                    group_ids: r.groups.iter().map(|id| id.to_hex()).collect(),
                    admins: r.admins,
                })
                .collect(),
            section_id: doc.section_id.map(|id| id.to_hex()),
            place: doc.place,
            archived: doc.archived,
            slow_seconds: doc.slow_seconds,
            tags: doc.tags.iter().map(TagJson::from).collect(),
        }
    }
}

impl From<MessageDoc> for Message {
    fn from(m: MessageDoc) -> Self {
        Self {
            id: m._id.to_hex(),
            channel_id: m.channel_id.to_hex(),
            root_id: m.root_id.map(|id| id.to_hex()),
            parent_id: m.parent_id.map(|id| id.to_hex()),
            author_id: m.author_id.to_hex(),
            author_name: m.author_name,
            body: m.body,
            title: m.title,
            active: m.active.map(|id| id.to_hex()),
            tags: m.tags.iter().map(|id| id.to_hex()).collect(),
            created_at: m.created_at.timestamp_millis(),
            edited: m.edited,
            deleted: m.deleted,
            reply_count: m.reply_count,
            reactions: reactions(&m.reactions),
            pinned: m.pinned_at.is_some(),
            previews: m.previews,
            files: m.files,
            forwarded: m.forwarded.map(ForwardedJson::from),
            poll: m.poll.map(PollJson::from),
            sticker: m.sticker.as_ref().map(EmojiJson::from),
            gif: m.gif,
            emoji: m.emoji.iter().map(EmojiJson::from).collect(),
            mentions: m.mentions.into_iter().map(Member::from).collect(),
            groups: m.groups.into_iter().map(Member::from).collect(),
            in_groups: m.in_groups.iter().map(|id| id.to_hex()).collect(),
            everyone: m.everyone,
            reply_to: m.reply_to.map(|id| id.to_hex()),
        }
    }
}

fn reactions(stored: &Document) -> Vec<Reaction> {
    stored
        .iter()
        .filter_map(|(emoji, users)| {
            let user_ids: Vec<String> = users
                .as_array()?
                .iter()
                .filter_map(Bson::as_object_id)
                .map(|id| id.to_hex())
                .collect();
            (!user_ids.is_empty()).then(|| Reaction {
                emoji: emoji.clone(),
                user_ids,
            })
        })
        .collect()
}

pub fn channels(db: &Database) -> Collection<ChannelDoc> {
    db.collection("channels")
}

pub fn messages(db: &Database) -> Collection<MessageDoc> {
    db.collection("messages")
}

fn marks(db: &Database) -> Collection<MarkDoc> {
    db.collection("marks")
}

/// Channels from before there were guilds move to the original guild.
pub async fn prepare(db: &Database, original: ObjectId) -> mongodb::error::Result<()> {
    channels(db)
        .update_many(
            doc! { "guild_id": { "$exists": false } },
            doc! { "$set": { "guild_id": original } },
        )
        .await?;
    channels(db)
        .create_index(
            IndexModel::builder()
                .keys(doc! { "guild_id": 1, "kind": 1, "name_key": 1 })
                .options(IndexOptions::builder().unique(true).build())
                .build(),
        )
        .await?;
    channels(db)
        .create_index(IndexModel::builder().keys(doc! { "members": 1 }).build())
        .await?;
    marks(db)
        .create_index(
            IndexModel::builder()
                .keys(doc! { "user_id": 1, "channel_id": 1 })
                .options(IndexOptions::builder().unique(true).build())
                .build(),
        )
        .await?;
    // From before there were guilds. It allows every name only once on the whole server.
    let old_index = "kind_1_name_key_1";
    let indexes = channels(db).list_index_names().await?;
    if indexes.iter().any(|name| name == old_index) {
        channels(db).drop_index(old_index).await?;
    }
    for keys in [
        doc! { "channel_id": 1, "root_id": 1, "_id": -1 },
        doc! { "root_id": 1, "_id": 1 },
        doc! { "channel_id": 1, "pinned_at": 1 },
        doc! { "channel_id": 1, "active": -1 },
        doc! { "channel_id": 1, "_id": 1 },
    ] {
        messages(db)
            .create_index(IndexModel::builder().keys(keys).build())
            .await?;
    }

    let in_original = doc! { "guild_id": original };
    if channels(db).find_one(in_original).await?.is_none() {
        add_first_channels(db, original).await?;
    }
    order::prepare(db).await
}

/// Private channels were a thing of their own before groups decided who sees a channel. The
/// people in each become a group, so that exactly the same people see it as before.
pub async fn replace_private_channels(db: &Database) -> Result<()> {
    let old: Vec<ChannelDoc> = channels(db)
        .find(doc! { "guild_id": { "$ne": null }, "private": true, "view": null })
        .sort(doc! { "_id": 1 })
        .await?
        .try_collect()
        .await?;
    // Channels with the same people share a group.
    let mut groups: HashMap<(ObjectId, Vec<ObjectId>), ObjectId> = HashMap::new();
    for channel in old {
        let Some(guild) = channel.guild_id else {
            continue;
        };
        let mut people = channel.members.clone();
        people.sort_unstable();
        let key = (guild, people);
        let group = match groups.get(&key) {
            Some(group) => *group,
            None => {
                let group = guild::add_private_group(db, guild, &key.1).await?;
                groups.insert(key.clone(), group);
                group
            }
        };
        let mut view = Rule {
            permission: Permission::View,
            everyone: false,
            groups: vec![group],
            admins: true,
        };
        let seen_by = Crowd::load(db, guild).await?.who_may(&view);
        view.admins = seen_by.iter().all(|id| key.1.contains(id));
        channels(db)
            .update_one(
                doc! { "_id": channel._id },
                doc! { "$set": { "view": to_bson(&view)? } },
            )
            .await?;
    }
    Ok(())
}

fn to_bson(value: &impl Serialize) -> Result<Bson> {
    bson::serialize_to_bson(value).map_err(|e| Error::Internal(e.into()))
}

/// Works out again who sees the channels that not everyone in a guild sees. Returns those where
/// that has changed, as they were before and are now.
pub async fn store_audiences(
    db: &Database,
    guild: ObjectId,
) -> Result<Vec<(ChannelDoc, ChannelDoc)>> {
    // One at a time, so that the last one has seen all changes.
    static TURN: Mutex<()> = Mutex::const_new(());
    let _turn = TURN.lock().await;
    let limited: Vec<ChannelDoc> = channels(db)
        .find(doc! { "guild_id": guild, "view": { "$ne": null } })
        .await?
        .try_collect()
        .await?;
    let mut changed = Vec::new();
    if limited.is_empty() {
        return Ok(changed);
    }
    let crowd = Crowd::load(db, guild).await?;
    for before in limited {
        let Some(view) = &before.view else { continue };
        let now = crowd.who_may(view);
        if same_people(&now, &before.members) {
            continue;
        }
        // Unless someone chooses differently at this moment, which works it out itself.
        let after = channels(db)
            .find_one_and_update(
                doc! { "_id": before._id, "view": to_bson(view)? },
                doc! { "$set": { "members": now } },
            )
            .return_document(ReturnDocument::After)
            .await?;
        if let Some(after) = after {
            changed.push((before, after));
        }
    }
    Ok(changed)
}

fn same_people(a: &[ObjectId], b: &[ObjectId]) -> bool {
    a.len() == b.len() && a.iter().all(|id| b.contains(id))
}

/// To be called after every change of who is in a guild or its groups, or manages it. Channels
/// show up for those who see them now, and are gone for those who no longer do.
pub async fn update_audiences(app: &App, guild: ObjectId) -> Result<()> {
    for (before, after) in store_audiences(&app.db, guild).await? {
        show_audience(app, &before.members, &after).await?;
    }
    Ok(())
}

/// Shows a channel to those who see it now, and takes it from the others who saw it before.
async fn show_audience(app: &App, before: &[ObjectId], channel: &ChannelDoc) -> Result<()> {
    let channel_id = channel._id.to_hex();
    if channel.private {
        let gone: Vec<ObjectId> = before
            .iter()
            .copied()
            .filter(|id| !channel.members.contains(id))
            .collect();
        let message = ServerMsg::ChannelDeleted {
            channel_id: channel_id.clone(),
        };
        app.bus.send(To::People(gone.into()), &message);
    }
    show_changed(app, channel).await?;
    app.sfu.send(Command::SetAudience {
        channel_id,
        to: channel.audience(),
    });
    Ok(())
}

/// What every new guild starts with.
pub async fn add_first_channels(db: &Database, guild: ObjectId) -> mongodb::error::Result<()> {
    let general = new_channel(guild, "general", ChannelKind::Text);
    let mut lounge = new_channel(guild, "Lounge", ChannelKind::Voice);
    lounge.place = 1.0;
    channels(db).insert_many([general, lounge]).await?;
    Ok(())
}

fn new_channel(guild_id: ObjectId, name: &str, kind: ChannelKind) -> ChannelDoc {
    ChannelDoc {
        _id: ObjectId::new(),
        guild_id: Some(guild_id),
        name: name.to_owned(),
        name_key: name.to_lowercase(),
        kind,
        view: None,
        private: false,
        members: Vec::new(),
        topic: String::new(),
        rules: Vec::new(),
        opened_by: Vec::new(),
        section_id: None,
        place: 0.0,
        archived: false,
        slow_seconds: 0,
        tags: Vec::new(),
        last_message: None,
        created_at: DateTime::now(),
    }
}

/// Finds a channel, provided the user can see it.
pub async fn open_channel(app: &App, user: &User, id: ObjectId) -> Result<ChannelDoc> {
    open_channel_as(app, user.id, id).await
}

/// The same for someone who is not here at the moment.
pub async fn open_channel_as(app: &App, user: ObjectId, id: ObjectId) -> Result<ChannelDoc> {
    let missing = || Error::NotFound("That channel does not exist");
    let channel = channels(&app.db)
        .find_one(doc! { "_id": id })
        .await?
        .ok_or_else(missing)?;
    let in_guild = match channel.guild_id {
        Some(guild) => guild::is_member(&app.db, user, guild).await?,
        None => true,
    };
    let guild_only = channel.guild_id.is_some() && !channel.private;
    if !in_guild || !(guild_only || channel.members.contains(&user)) {
        return Err(missing());
    }
    Ok(channel)
}

/// Finds the channel of a message, provided the user can see it.
pub async fn channel_of(app: &App, user: &User, message: ObjectId) -> Result<ChannelDoc> {
    let missing = || Error::NotFound("That message does not exist");
    let message = messages(&app.db)
        .find_one(doc! { "_id": message })
        .await?
        .ok_or_else(missing)?;
    match open_channel(app, user, message.channel_id).await {
        Err(Error::NotFound(_)) => Err(missing()),
        found => found,
    }
}

/// How many different ones a message can have, as in `change_reaction`.
const MAX_REACTIONS: i32 = 20;

/// Checks that someone who can see a channel may do this there. Conversations outside of guilds
/// have no permissions.
async fn check_allowed(
    app: &App,
    channel: &ChannelDoc,
    person: ObjectId,
    what: Permission,
) -> Result<()> {
    let Some(guild) = channel.guild_id else {
        return Ok(());
    };
    let adds = matches!(
        what,
        Permission::Write | Permission::Voice | Permission::Pin
    );
    if adds {
        check_not_archived(channel)?;
    }
    guild::check_in(&app.db, guild, &channel.rules, person, what).await
}

fn check_not_archived(channel: &ChannelDoc) -> Result<()> {
    if channel.archived {
        return Err(Error::Forbidden("This channel is archived"));
    }
    Ok(())
}

/// Finds a voice channel or conversation, provided this person can see it and may be in calls.
pub async fn voice_channel(app: &App, person: ObjectId, id: &str) -> Result<ChannelDoc> {
    let channel = open_channel_as(app, person, parse_id(id)?).await?;
    match channel.kind {
        ChannelKind::Text | ChannelKind::Forum => {
            return Err(Error::Invalid("This is not a voice channel"));
        }
        ChannelKind::Voice => check_allowed(app, &channel, person, Permission::Voice).await?,
        ChannelKind::Direct => direct::check_can_write(app, &channel, person).await?,
        ChannelKind::Group => {}
    }
    Ok(channel)
}

/// Leaves only those who have not turned a channel off.
pub async fn keep_listening(
    db: &Database,
    channel: ObjectId,
    to: &mut HashSet<ObjectId>,
) -> mongodb::error::Result<()> {
    let off: Vec<MarkDoc> = marks(db)
        .find(doc! { "channel_id": channel, "level": "none" })
        .await?
        .try_collect()
        .await?;
    to.retain(|id| !off.iter().any(|mark| mark.user_id == *id));
    Ok(())
}

/// Shows a direct conversation to both people, also when nothing has been said in it.
pub async fn open_for_all(app: &App, channel: &ChannelDoc) -> Result<()> {
    if channel.kind != ChannelKind::Direct {
        return Ok(());
    }
    channels(&app.db)
        .update_one(
            doc! { "_id": channel._id },
            doc! { "$addToSet": { "opened_by": { "$each": &channel.members } } },
        )
        .await?;
    show_changed(app, channel).await
}

/// Where something in a channel happened, for the title of a notification, and who can see it.
pub async fn reach(
    db: &Database,
    channel: &ChannelDoc,
) -> mongodb::error::Result<(String, HashSet<ObjectId>)> {
    let Some(guild) = channel.guild_id else {
        return direct::audience(db, channel).await;
    };
    let (guild, mut people) = guild::audience(db, guild).await?;
    if channel.private {
        people.retain(|id| channel.members.contains(id));
    }
    Ok((format!(" · {guild}"), people))
}

/// Everything that the user can see: the channels of their guilds, and their conversations.
pub async fn visible(db: &Database, user: ObjectId) -> mongodb::error::Result<Vec<ChannelDoc>> {
    let guilds = guild::of_user(db, user).await?;
    channels(db)
        .find(doc! { "$or": [
            { "guild_id": { "$in": guilds }, "private": { "$ne": true } },
            { "members": user },
        ] })
        .sort(doc! { "_id": 1 })
        .await?
        .try_collect()
        .await
}

/// Counting what is new in a channel stops here.
const MAX_NEWS: u64 = 1000;
/// How many channels are looked into at the same time.
const AT_ONCE: usize = 8;

/// Everything that someone can see, and what is new to them in it.
struct Overview {
    user: ObjectId,
    channels: Vec<ChannelDoc>,
    marks: HashMap<ObjectId, MarkDoc>,
    /// Whom they have blocked. What those people write is not news.
    blocked: Vec<ObjectId>,
    /// How many messages are new to them, in the channels with any.
    unread: HashMap<ObjectId, u64>,
    /// How many new messages are meant for them, by channel.
    pings: HashMap<ObjectId, usize>,
}

impl Overview {
    async fn load(db: &Database, user: ObjectId) -> mongodb::error::Result<Self> {
        let mut channels = visible(db, user).await?;
        // Someone who only thought about writing has not said anything yet.
        channels.retain(|c| {
            c.kind != ChannelKind::Direct || c.last_message.is_some() || c.opened_by.contains(&user)
        });
        let marks: Vec<MarkDoc> = marks(db)
            .find(doc! { "user_id": user })
            .await?
            .try_collect()
            .await?;
        let mut all = Self {
            user,
            channels,
            marks: marks.into_iter().map(|m| (m.channel_id, m)).collect(),
            blocked: block::blocked_by(db, user).await?,
            unread: HashMap::new(),
            pings: HashMap::new(),
        };
        let unread = |c: &&ChannelDoc| {
            all.level(c._id) != Level::None && c.last_message.is_some_and(|m| m > all.seen(c._id))
        };
        let mut news: Vec<&ChannelDoc> = all.channels.iter().filter(unread).collect();
        let since: Vec<_> = news.iter().map(|c| (c._id, all.seen(c._id))).collect();
        let unread = count_news(db, &all.blocked, since.into_iter()).await?;
        news.retain(|c| unread.contains_key(&c._id));
        let since = news.iter().map(|c| (*c, all.seen(c._id)));
        let pings = count_pings(db, user, &all.blocked, since).await?;
        all.unread = unread;
        all.pings = pings;
        Ok(all)
    }

    fn level(&self, channel: ObjectId) -> Level {
        let mark = self.marks.get(&channel);
        mark.map(|m| m.level).unwrap_or_default()
    }

    /// The newest message that they have read. What was written before someone had an account is
    /// not news to them. Ids start with the time, so the id of the account can stand in for a
    /// message.
    fn seen(&self, channel: ObjectId) -> ObjectId {
        let mark = self.marks.get(&channel);
        mark.and_then(|m| m.read).unwrap_or(self.user)
    }
}

pub async fn list_channels(State(app): State<App>, user: User) -> Result<Json<Vec<OwnChannel>>> {
    let all = Overview::load(&app.db, user.id).await?;
    let people: HashSet<ObjectId> = all
        .channels
        .iter()
        .flat_map(|c| c.members.clone())
        .collect();
    let names = guild::names(&app.db, people).await?;
    let own = all.channels.iter().map(|c| OwnChannel {
        channel: Channel::new(c, &names),
        unread: all.unread.contains_key(&c._id),
        news: all.unread.get(&c._id).copied().unwrap_or_default(),
        pings: all.pings.get(&c._id).copied().unwrap_or_default(),
        level: all.level(c._id),
        last_message: c.last_message.map(|id| id.to_hex()),
        read: all.seen(c._id).to_hex(),
        slow_left: all
            .marks
            .get(&c._id)
            .and_then(|m| m.wrote_at)
            .map_or(0, |at| slow_left(at, c.slow_seconds)),
        closed: all
            .marks
            .get(&c._id)
            .and_then(|m| m.closed)
            .is_some_and(|closed| newest(c) <= closed),
    });
    Ok(Json(own.collect()))
}

/// The newest message, or something older than any message while there is none.
fn newest(channel: &ChannelDoc) -> ObjectId {
    channel.last_message.unwrap_or(channel._id)
}

/// The seconds until someone can write again in slow mode, rounded up.
fn slow_left(wrote_at: DateTime, slow_seconds: i64) -> i64 {
    let passed = DateTime::now().timestamp_millis() - wrote_at.timestamp_millis();
    ((slow_seconds * 1000 - passed).max(0) + 999) / 1000
}

/// Counts the messages in each of these channels that are newer than the given ones and not by
/// people they blocked. Channels without any are left out.
async fn count_news(
    db: &Database,
    blocked: &[ObjectId],
    since: impl Iterator<Item = (ObjectId, ObjectId)>,
) -> mongodb::error::Result<HashMap<ObjectId, u64>> {
    let count = |(channel, seen): (ObjectId, ObjectId)| async move {
        let new = doc! {
            "channel_id": channel,
            "_id": { "$gt": seen },
            "author_id": { "$nin": blocked },
            "deleted": { "$ne": true },
        };
        let count = messages(db).count_documents(new).limit(MAX_NEWS).await?;
        Ok::<_, mongodb::error::Error>((channel, count))
    };
    stream::iter(since.map(count))
        .buffered(AT_ONCE)
        .try_filter(|(_, count)| future::ready(*count > 0))
        .try_collect()
        .await
}

/// What messages that are meant for someone have, of which one is enough.
fn meant_for(user: ObjectId) -> Vec<Document> {
    vec![
        doc! { "mentions.id": user },
        doc! { "in_groups": user },
        doc! { "everyone": true },
        doc! { "reply_to": user },
    ]
}

/// Counts what is meant for this user, by channel, in messages newer than the given ones and not
/// by people they blocked.
async fn count_pings(
    db: &Database,
    user: ObjectId,
    blocked: &[ObjectId],
    since: impl Iterator<Item = (&ChannelDoc, ObjectId)>,
) -> mongodb::error::Result<HashMap<ObjectId, usize>> {
    let any: Vec<Document> = since
        .map(|(channel, seen)| {
            let mut new = doc! { "channel_id": channel._id, "_id": { "$gt": seen } };
            if channel.guild_id.is_some() {
                new.insert("$or", meant_for(user));
            }
            new
        })
        .collect();
    let mut not_by = blocked.to_vec();
    not_by.push(user);
    let mut count = HashMap::new();
    if any.is_empty() {
        return Ok(count);
    }
    #[derive(Deserialize)]
    struct Found {
        channel_id: ObjectId,
    }
    let mut found = db
        .collection::<Found>("messages")
        .find(doc! { "$or": any, "author_id": { "$nin": not_by }, "deleted": { "$ne": true } })
        .projection(doc! { "channel_id": 1 })
        .limit(1000)
        .await?;
    while let Some(message) = found.try_next().await? {
        *count.entry(message.channel_id).or_default() += 1;
    }
    Ok(count)
}

#[derive(Deserialize)]
pub struct NewLevel {
    level: Level,
}

/// Chooses what to be notified of in a channel.
pub async fn set_level(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<NewLevel>,
) -> Result<StatusCode> {
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    let level = bson::serialize_to_bson(&input.level).map_err(|e| Error::Internal(e.into()))?;
    marks(&app.db)
        .update_one(
            doc! { "user_id": user.id, "channel_id": channel._id },
            doc! { "$set": { "level": level } },
        )
        .upsert(true)
        .await?;
    let message = ServerMsg::ChannelLevel {
        channel_id: channel._id.to_hex(),
        level: input.level,
    };
    app.bus.send(To::person(user.id), &message);
    Ok(StatusCode::NO_CONTENT)
}

/// Tells the others in a channel that someone is writing.
pub async fn show_typing(app: &App, user: &User, channel_id: String) -> Result<()> {
    let channel = open_channel(app, user, parse_id(&channel_id)?).await?;
    check_can_write(app, &channel, user.id).await?;
    // The other person does not know of a conversation without messages yet.
    if channel.kind == ChannelKind::Direct && channel.last_message.is_none() {
        return Ok(());
    }
    let message = ServerMsg::Typing {
        channel_id,
        user_id: user.id.to_hex(),
    };
    app.bus.send(channel.audience(), &message);
    Ok(())
}

#[derive(Deserialize)]
pub struct Seen {
    /// The newest message that was on screen. There may be newer ones by now.
    message_id: String,
}

pub async fn mark_read(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Seen>,
) -> Result<StatusCode> {
    let seen = parse_id(&input.message_id)?;
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    if let Some(last) = channel.last_message {
        set_read(&app.db, user.id, channel._id, seen.min(last)).await?;
        let message = ServerMsg::ChannelRead {
            channel_id: channel._id.to_hex(),
            message_id: seen.to_hex(),
        };
        app.bus.send(To::person(user.id), &message);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Takes a conversation out of the list of this user, until something new is written in it. What
/// they saw of it counts as read. Nobody else notices.
pub async fn close(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Seen>,
) -> Result<StatusCode> {
    let seen = parse_id(&input.message_id)?;
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    if channel.guild_id.is_some() {
        return Err(Error::Invalid("Only conversations can be closed"));
    }
    // If there is a newer message by now, the conversation stays.
    let seen = seen.min(newest(&channel));
    marks(&app.db)
        .update_one(
            doc! { "user_id": user.id, "channel_id": channel._id },
            doc! { "$set": { "closed": seen }, "$max": { "read": seen } },
        )
        .upsert(true)
        .await?;
    let message = ServerMsg::ConversationClosed {
        channel_id: channel._id.to_hex(),
        message_id: seen.to_hex(),
    };
    app.bus.send(To::person(user.id), &message);
    Ok(StatusCode::NO_CONTENT)
}

/// Puts a closed conversation back into the list.
pub async fn reopen(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    marks(&app.db)
        .update_one(
            doc! { "user_id": user.id, "channel_id": channel._id },
            doc! { "$unset": { "closed": "" } },
        )
        .await?;
    let message = ServerMsg::ConversationReopened {
        channel_id: channel._id.to_hex(),
    };
    app.bus.send(To::person(user.id), &message);
    Ok(StatusCode::NO_CONTENT)
}

/// Makes a message and everything after it unread again.
pub async fn mark_unread(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    let read = just_before(id);
    marks(&app.db)
        .update_one(
            doc! { "user_id": user.id, "channel_id": channel._id },
            doc! { "$set": { "read": read } },
        )
        .upsert(true)
        .await?;
    let blocked = block::blocked_by(&app.db, user.id).await?;
    let since = [(&channel, read)].into_iter();
    let pings = count_pings(&app.db, user.id, &blocked, since).await?;
    let news = count_news(&app.db, &blocked, [(channel._id, read)].into_iter()).await?;
    let message = ServerMsg::ChannelUnread {
        channel_id: channel._id.to_hex(),
        message_id: read.to_hex(),
        news: news.get(&channel._id).copied().unwrap_or_default(),
        pings: pings.get(&channel._id).copied().unwrap_or_default(),
    };
    app.bus.send(To::person(user.id), &message);
    Ok(StatusCode::NO_CONTENT)
}

/// The largest id that is smaller than this one. Ids sort in the order of their messages.
fn just_before(id: ObjectId) -> ObjectId {
    let mut bytes = id.bytes();
    for byte in bytes.iter_mut().rev() {
        let borrow = *byte == 0;
        *byte = byte.wrapping_sub(1);
        if !borrow {
            break;
        }
    }
    ObjectId::from_bytes(bytes)
}

/// A single message, for those who follow a link to it.
pub async fn get_message(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<Json<Message>> {
    Ok(Json(visible_message(&app, &user, &id).await?.into()))
}

/// Finds a message that is not deleted, provided the user can see it.
async fn visible_message(app: &App, user: &User, id: &str) -> Result<MessageDoc> {
    let missing = || Error::NotFound("That message does not exist");
    let id = ObjectId::parse_str(id).map_err(|_| missing())?;
    channel_of(app, user, id).await?;
    let message = messages(&app.db)
        .find_one(doc! { "_id": id, "deleted": { "$ne": true } })
        .await?;
    message.ok_or_else(missing)
}

async fn set_read(
    db: &Database,
    user: ObjectId,
    channel: ObjectId,
    message: ObjectId,
) -> mongodb::error::Result<()> {
    marks(db)
        .update_one(
            doc! { "user_id": user, "channel_id": channel },
            doc! { "$max": { "read": message } },
        )
        .upsert(true)
        .await?;
    Ok(())
}

/// What was written in a guild before someone joined it is not news to them. This also holds for
/// channels that they only get to see later.
pub async fn read_all(
    db: &Database,
    user: ObjectId,
    guild: ObjectId,
) -> mongodb::error::Result<()> {
    let mut all = channels(db).find(doc! { "guild_id": guild }).await?;
    while let Some(channel) = all.try_next().await? {
        if let Some(last) = channel.last_message {
            set_read(db, user, channel._id, last).await?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct NewChannel {
    guild_id: String,
    name: String,
    kind: ChannelKind,
    /// Empty for none.
    #[serde(default)]
    section_id: String,
    /// Asked for by apps from when there were private channels, which are still open somewhere.
    #[serde(default)]
    private: bool,
}

pub async fn create_channel(
    State(app): State<App>,
    user: User,
    Json(input): Json<NewChannel>,
) -> Result<(StatusCode, Json<Channel>)> {
    let guild_id = guild::open_for_channels(&app, &user, &input.guild_id).await?;
    if matches!(input.kind, ChannelKind::Direct | ChannelKind::Group) {
        return Err(Error::Invalid("Guilds have text, voice and forum channels"));
    }
    if input.private {
        // It would be visible to everyone.
        return Err(Error::Invalid(
            "Reload the app. Who sees a channel is now chosen in its settings",
        ));
    }
    let mut channel = new_channel(guild_id, valid_name(&input.name)?, input.kind);
    channel.section_id = section_in(&app, guild_id, &input.section_id).await?;
    let turn = order::turn().await;
    channel.place = order::find(&app, &channel, channel.section_id, Spot::ByKind).await?;
    let added = channels(&app.db).insert_one(&channel).await;
    added.map_err(name_taken)?;
    drop(turn);
    let what = format!("added the channel {}", channel.name);
    log::note_channel(&app, &channel, &user, what).await;
    let to = channel.audience();
    let channel = Channel::load(&app.db, &channel).await?;
    let message = ServerMsg::ChannelCreated {
        channel: channel.clone(),
    };
    app.bus.send(to, &message);
    Ok((StatusCode::CREATED, Json(channel)))
}

/// Channels that not everyone sees may have the same name as others. An error would give away that they exist.
/// Archived ones leave their name to others too.
fn private_key(id: ObjectId) -> String {
    format!("private {}", id.to_hex())
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if !(1..=40).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a channel name of 1 to 40 characters"));
    }
    Ok(name)
}

fn name_taken(e: mongodb::error::Error) -> Error {
    if is_duplicate(&e) {
        Error::Conflict("There is already a channel with that name")
    } else {
        e.into()
    }
}

/// Finds a channel, provided the user may manage it.
pub async fn managed_channel(app: &App, user: &User, id: &str) -> Result<ChannelDoc> {
    let channel = open_channel(app, user, parse_id(id)?).await?;
    let manage = Permission::ManageChannels;
    match (channel.guild_id, channel.kind) {
        (Some(_), _) => check_allowed(app, &channel, user.id, manage).await?,
        // Everyone in there can name it.
        (None, ChannelKind::Group) => {}
        (None, _) => return Err(Error::Invalid("This conversation has no name of its own")),
    }
    Ok(channel)
}

/// The section with this id in a guild. Empty stands for none.
async fn section_in(app: &App, guild: ObjectId, id: &str) -> Result<Option<ObjectId>> {
    if id.is_empty() {
        return Ok(None);
    }
    Ok(Some(section::find(
        &guild::sections(&app.db, guild).await?,
        id,
    )?))
}

#[derive(Deserialize)]
pub struct ChannelSettings {
    name: Option<String>,
    topic: Option<String>,
    /// Empty for none.
    section_id: Option<String>,
    /// 0 turns slow mode off.
    slow_seconds: Option<i64>,
    /// All tags of a forum. Those that are left out are deleted.
    tags: Option<Vec<NewTag>>,
}

pub async fn update_channel(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<ChannelSettings>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    let mut change = Document::new();
    let mut _turn = None;
    if let Some(name) = &input.name {
        let name = valid_name(name)?;
        change.insert("name", name);
        // Conversations and private channels may have the same name as others.
        if channel.guild_id.is_some() && !channel.private && !channel.archived {
            change.insert("name_key", name.to_lowercase());
        }
    }
    if let Some(topic) = &input.topic {
        let topic = topic.trim();
        if topic.chars().count() > MAX_TOPIC || topic.chars().any(char::is_control) {
            return Err(Error::Invalid(
                "A topic is one line of up to 250 characters",
            ));
        }
        change.insert("topic", topic);
    }
    if let Some(section) = &input.section_id {
        let Some(guild) = channel.guild_id else {
            return Err(Error::Invalid("Conversations are not in sections"));
        };
        let section = section_in(&app, guild, section).await?;
        if section != channel.section_id {
            _turn = Some(order::turn().await);
            let place = order::find(&app, &channel, section, Spot::ByKind).await?;
            change.insert("section_id", section);
            change.insert("place", place);
        }
    }
    if let Some(seconds) = input.slow_seconds {
        if !matches!(channel.kind, ChannelKind::Text | ChannelKind::Forum) {
            return Err(Error::Invalid(
                "Only text channels and forums have a slow mode",
            ));
        }
        if !(0..=MAX_SLOW).contains(&seconds) {
            return Err(Error::Invalid("Slow mode goes up to 6 hours"));
        }
        change.insert("slow_seconds", seconds);
    }
    if let Some(tags) = input.tags {
        if channel.kind != ChannelKind::Forum {
            return Err(Error::Invalid("Only forums have tags"));
        }
        change.insert("tags", to_bson(&forum::valid_tags(tags, &channel.tags)?)?);
    }
    if change.is_empty() {
        if input.section_id.is_some() {
            return Ok(StatusCode::NO_CONTENT); // It is there already.
        }
        return Err(Error::Invalid("There is nothing to change"));
    }
    let changed = channels(&app.db)
        .find_one_and_update(doc! { "_id": channel._id }, doc! { "$set": change })
        .return_document(ReturnDocument::After)
        .await
        .map_err(name_taken)?;
    if let Some(after) = changed {
        show_changed(&app, &after).await?;
        forum::forget_tags(&app.db, &channel, &after).await?;
        for what in changes(&channel, &after) {
            log::note_channel(&app, &after, &user, what).await;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// What is different about a channel, for the log.
fn changes(before: &ChannelDoc, after: &ChannelDoc) -> Vec<String> {
    let name = &after.name;
    let mut all = Vec::new();
    if before.name != *name {
        all.push(format!("renamed the channel {} to {name}", before.name));
    }
    if before.topic != after.topic {
        all.push(format!("changed the topic of {name}"));
    }
    if before.section_id != after.section_id {
        all.push(format!("moved {name} to another section"));
    }
    if before.tags != after.tags {
        all.push(format!("changed the tags of {name}"));
    }
    if before.slow_seconds != after.slow_seconds {
        all.push(match after.slow_seconds {
            0 => format!("turned slow mode off in {name}"),
            1 => format!("set slow mode in {name} to 1 second"),
            n if n % 3600 == 0 => format!("set slow mode in {name} to {} h", n / 3600),
            n if n % 60 == 0 => format!("set slow mode in {name} to {} min", n / 60),
            n => format!("set slow mode in {name} to {n} seconds"),
        });
    }
    all
}

/// Chooses who may do what in a channel, where that differs from its guild. Only the owner and
/// admins can, because those who manage channels could otherwise give themselves more.
pub async fn set_rules(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Vec<ChannelRule>>,
) -> Result<StatusCode> {
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    let Some(guild) = channel.guild_id else {
        return Err(Error::Invalid("Conversations have no permissions"));
    };
    let groups = guild::open_for_rules(&app, &user, guild).await?;
    let mut rules: Vec<Rule> = Vec::new();
    for rule in input {
        let fits = match channel.kind {
            ChannelKind::Voice => {
                matches!(rule.permission, Permission::View | Permission::Voice)
            }
            _ => matches!(
                rule.permission,
                Permission::View
                    | Permission::Write
                    | Permission::Pin
                    | Permission::MentionEveryone
                    | Permission::DeleteMessages
            ),
        };
        if !fits || rules.iter().any(|r| r.permission == rule.permission) {
            return Err(Error::Invalid(
                "That permission cannot be chosen for this channel",
            ));
        }
        let mut chosen = Vec::new();
        for id in &rule.group_ids {
            let found = groups.iter().find(|g| g.to_hex() == *id);
            let group = *found.ok_or(Error::NotFound("That group does not exist"))?;
            if !chosen.contains(&group) {
                chosen.push(group);
            }
        }
        rules.push(Rule {
            permission: rule.permission,
            everyone: rule.everyone,
            groups: chosen,
            admins: rule.admins || rule.permission != Permission::View,
        });
    }
    let view = rules
        .iter()
        .position(|r| r.permission == Permission::View)
        .map(|at| rules.remove(at))
        .filter(|view| !view.everyone);
    let crowd = Crowd::load(&app.db, guild).await?;
    let mut set = Document::new();
    if let Some(view) = &view {
        check_not_last(&app.db, &channel).await?;
        let members = crowd.who_may(view);
        if !members.contains(&user.id) {
            return Err(Error::Invalid(
                "You would no longer see this channel yourself. Choose a group you are in too",
            ));
        }
        set.insert("members", members);
        set.insert("name_key", private_key(channel._id));
    } else {
        set.insert("members", Bson::Array(Vec::new()));
        if !channel.archived {
            set.insert("name_key", channel.name.to_lowercase());
        }
    }
    set.insert("private", view.is_some());
    set.insert("view", to_bson(&view)?);
    set.insert("rules", to_bson(&rules)?);
    let changed = channels(&app.db)
        .find_one_and_update(doc! { "_id": channel._id }, doc! { "$set": set })
        .return_document(ReturnDocument::After)
        .await
        .map_err(name_taken)?;
    if let Some(after) = changed {
        if after.kind == ChannelKind::Voice {
            guild::end_forbidden_calls(&app, guild).await?;
        }
        let before = if channel.private {
            &channel.members
        } else {
            crowd.everyone()
        };
        show_audience(&app, before, &after).await?;
        // Someone may have changed the groups in the meantime.
        update_audiences(&app, guild).await?;
        let what = format!("changed the permissions of {}", after.name);
        log::note_channel(&app, &after, &user, what).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The voice channels of a guild with their rules.
pub async fn voice_rules(
    db: &Database,
    guild: ObjectId,
) -> mongodb::error::Result<Vec<(String, Vec<Rule>)>> {
    let found: Vec<ChannelDoc> = channels(db)
        .find(doc! { "guild_id": guild, "kind": "voice" })
        .await?
        .try_collect()
        .await?;
    Ok(found
        .into_iter()
        .map(|c| (c._id.to_hex(), c.rules))
        .collect())
}

/// Takes a group that is being deleted out of all rules.
pub async fn forget_group(
    db: &Database,
    guild: ObjectId,
    group: ObjectId,
) -> mongodb::error::Result<()> {
    channels(db)
        .update_many(
            doc! { "guild_id": guild, "rules.groups": group },
            doc! { "$pull": { "rules.$[].groups": group } },
        )
        .await?;
    channels(db)
        .update_many(
            doc! { "guild_id": guild, "view.groups": group },
            doc! { "$pull": { "view.groups": group } },
        )
        .await?;
    Ok(())
}

/// Where in its guild's list a channel goes.
#[derive(Deserialize)]
pub struct NewPlace {
    /// Empty for none.
    section_id: String,
    /// The channel that it goes above. At the end of the section without one.
    before: Option<String>,
}

/// Moves a channel to another place in the list, which is the same for everyone.
pub async fn set_place(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<NewPlace>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    let Some(guild) = channel.guild_id else {
        return Err(Error::Invalid("Conversations are sorted by what is new"));
    };
    check_not_archived(&channel)?;
    let section = section_in(&app, guild, &input.section_id).await?;
    let spot = match &input.before {
        Some(id) => Spot::Above(parse_id(id)?),
        None => Spot::End,
    };
    let turn = order::turn().await;
    let place = order::find(&app, &channel, section, spot).await?;
    let after = order::store(&app, channel._id, section, place).await?;
    drop(turn);
    if let Some(after) = after {
        let what = if channel.section_id == after.section_id {
            format!("moved the channel {}", after.name)
        } else {
            format!("moved {} to another section", after.name)
        };
        log::note_channel(&app, &after, &user, what).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Puts a channel away: it can still be read, but nothing can be added. A call in it ends.
pub async fn archive(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    if channel.guild_id.is_none() {
        return Err(Error::Invalid("Conversations cannot be archived"));
    }
    check_not_last(&app.db, &channel).await?;
    let set = doc! { "archived": true, "name_key": private_key(channel._id) };
    set_archived(&app, &channel, set).await?;
    let what = format!("archived the channel {}", channel.name);
    log::note_channel(&app, &channel, &user, what).await;
    app.sfu.send(Command::Close {
        channel_id: channel._id.to_hex(),
    });
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unarchive(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    if channel.archived {
        let key = if channel.private {
            private_key(channel._id)
        } else {
            channel.name.to_lowercase()
        };
        set_archived(&app, &channel, doc! { "archived": false, "name_key": key }).await?;
        let what = format!("brought back the channel {}", channel.name);
        log::note_channel(&app, &channel, &user, what).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn set_archived(app: &App, channel: &ChannelDoc, set: Document) -> Result<()> {
    // Not if someone just renamed it or chose who sees it, because the key depends on that.
    let filter = doc! { "_id": channel._id, "name": &channel.name, "private": channel.private };
    let changed = channels(&app.db)
        .find_one_and_update(filter, doc! { "$set": set })
        .return_document(ReturnDocument::After)
        .await
        .map_err(name_taken)?
        .ok_or(Error::Conflict(
            "Someone else just changed this channel. Try again",
        ))?;
    show_changed(app, &changed).await
}

/// Shows a change of the channel itself to everyone in it.
pub async fn show_changed(app: &App, channel: &ChannelDoc) -> Result<()> {
    let message = ServerMsg::ChannelChanged {
        channel: Channel::load(&app.db, channel).await?,
    };
    app.bus.send(channel.audience(), &message);
    Ok(())
}

/// Takes someone out of a group chat.
pub async fn drop_person(
    app: &App,
    channel: ObjectId,
    person: ObjectId,
) -> Result<Option<ChannelDoc>> {
    let left = channels(&app.db)
        .find_one_and_update(
            doc! { "_id": channel },
            doc! { "$pull": { "members": person } },
        )
        .return_document(ReturnDocument::After)
        .await?;
    let channel_id = channel.to_hex();
    if let Some(left) = &left {
        show_changed(app, left).await?;
        app.sfu.send(Command::SetAudience {
            channel_id: channel_id.clone(),
            to: left.audience(),
        });
    }
    let message = ServerMsg::ChannelDeleted { channel_id };
    app.bus.send(To::person(person), &message);
    Ok(left)
}

/// Deletes a channel for good, with all its messages. A call in it ends.
pub async fn delete_channel(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    if channel.guild_id.is_none() {
        return Err(Error::Invalid("Conversations cannot be deleted"));
    }
    check_not_last(&app.db, &channel).await?;
    erase(&app.db, channel._id).await?;
    calendar::forget_channel(&app, &channel).await?;
    let channel_id = channel._id.to_hex();
    app.sfu.send(Command::Close {
        channel_id: channel_id.clone(),
    });
    let message = ServerMsg::ChannelDeleted { channel_id };
    app.bus.send(channel.audience(), &message);
    let what = format!("deleted the channel {}", channel.name);
    log::note_channel(&app, &channel, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

/// The app shows a guild through its channels, so there has to be one that everyone sees.
async fn check_not_last(db: &Database, channel: &ChannelDoc) -> Result<()> {
    let not = doc! { "$ne": true };
    let public = doc! { "guild_id": channel.guild_id, "private": &not, "archived": &not };
    if !channel.private && !channel.archived && channels(db).count_documents(public).await? <= 1 {
        return Err(Error::Invalid(
            "A guild needs at least one channel that everyone sees",
        ));
    }
    Ok(())
}

/// The ids of all channels of a guild.
pub async fn ids_in(db: &Database, guild: ObjectId) -> mongodb::error::Result<Vec<ObjectId>> {
    let found = channels(db).find(doc! { "guild_id": guild }).await?;
    found.map_ok(|channel| channel._id).try_collect().await
}

/// Takes someone whose account is being deleted out of all group chats. Conversations with one
/// other person stay for that person, and are returned.
pub async fn leave_conversations(app: &App, user: ObjectId) -> Result<Vec<ChannelDoc>> {
    let all: Vec<ChannelDoc> = channels(&app.db)
        .find(doc! { "guild_id": null, "members": user })
        .await?
        .try_collect()
        .await?;
    let mut stay = Vec::new();
    for channel in all {
        if channel.kind == ChannelKind::Direct {
            if channel.last_message.is_some() {
                stay.push(channel);
            } else {
                erase(&app.db, channel._id).await?;
            }
            continue;
        }
        let left = drop_person(app, channel._id, user).await?;
        if left.is_some_and(|left| left.members.is_empty()) {
            erase(&app.db, channel._id).await?;
        }
    }
    Ok(stay)
}

/// Replaces the name of someone whose account is being deleted on all they wrote, and deletes
/// what is stored about them in channels.
pub async fn forget_author(
    db: &Database,
    user: ObjectId,
    name: &str,
    instead: &str,
) -> mongodb::error::Result<()> {
    messages(db)
        .update_many(
            doc! { "author_id": user },
            doc! { "$set": { "author_name": instead } },
        )
        .await?;
    // Copies do not say whose they are, but nobody else has ever had this name.
    messages(db)
        .update_many(
            doc! { "forwarded.author_name": name },
            doc! { "$set": { "forwarded.author_name": instead } },
        )
        .await?;
    marks(db).delete_many(doc! { "user_id": user }).await?;
    Ok(())
}

/// Deletes everything that is stored about a channel.
pub async fn erase(db: &Database, id: ObjectId) -> mongodb::error::Result<()> {
    channels(db).delete_one(doc! { "_id": id }).await?;
    messages(db).delete_many(doc! { "channel_id": id }).await?;
    marks(db).delete_many(doc! { "channel_id": id }).await?;
    preview::forget_channel(db, id).await?;
    files::forget_channel(db, id).await?;
    later::forget_channel(db, id).await?;
    Ok(())
}

/// Which top-level messages to load. Without anything, the newest.
#[derive(Deserialize)]
pub struct Around {
    /// Older ones than this.
    before: Option<String>,
    /// Newer ones than this.
    after: Option<String>,
    /// This one with some before and after it.
    around: Option<String>,
}

#[derive(Serialize)]
pub struct Page {
    /// Oldest first, except for posts.
    messages: Vec<Message>,
    /// Whether there are older ones.
    has_more: bool,
    has_newer: bool,
}

pub async fn list_messages(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Query(page): Query<Around>,
) -> Result<Json<Page>> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?._id;
    let db = &app.db;
    let (mut older, has_more, newer, has_newer);
    if let Some(around) = page.around {
        let around = parse_id(&around)?;
        (older, has_more) = page_of(db, channel, "$lte", Some(around), -1, PAGE / 2).await?;
        (newer, has_newer) = page_of(db, channel, "$gt", Some(around), 1, PAGE / 2).await?;
    } else if let Some(after) = page.after {
        (older, has_more) = (Vec::new(), true);
        (newer, has_newer) = page_of(db, channel, "$gt", Some(parse_id(&after)?), 1, PAGE).await?;
    } else {
        let before = page.before.as_deref().map(parse_id).transpose()?;
        (older, has_more) = page_of(db, channel, "$lt", before, -1, PAGE).await?;
        (newer, has_newer) = (Vec::new(), false);
    }
    older.reverse();
    Ok(Json(Page {
        messages: older.into_iter().chain(newer).map(Message::from).collect(),
        has_more,
        has_newer,
    }))
}

/// Top-level messages on one side of `from`, those next to it first, and whether there are
/// more than `limit`.
async fn page_of(
    db: &Database,
    channel: ObjectId,
    side: &str,
    from: Option<ObjectId>,
    order: i32,
    limit: usize,
) -> Result<(Vec<MessageDoc>, bool)> {
    let mut filter = doc! {
        "channel_id": channel,
        "root_id": null,
        // Deleted messages are only shown to hold the replies below them.
        "$nor": [{ "deleted": true, "reply_count": 0 }],
    };
    if let Some(from) = from {
        let mut range = Document::new();
        range.insert(side, from);
        filter.insert("_id", range);
    }
    let mut found: Vec<MessageDoc> = messages(db)
        .find(filter)
        .sort(doc! { "_id": order })
        .limit(limit as i64 + 1)
        .await?
        .try_collect()
        .await?;
    let more = found.len() > limit;
    found.truncate(limit);
    Ok((found, more))
}

/// The pinned messages of a channel, the last one that was pinned first.
pub async fn list_pins(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
) -> Result<Json<Vec<Message>>> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?;
    let found: Vec<MessageDoc> = messages(&app.db)
        .find(pinned_in(&channel))
        .sort(doc! { "pinned_at": -1 })
        .await?
        .try_collect()
        .await?;
    Ok(Json(found.into_iter().map(Message::from).collect()))
}

fn pinned_in(channel: &ChannelDoc) -> Document {
    doc! { "channel_id": channel._id, "pinned_at": { "$gt": DateTime::MIN } }
}

pub async fn pin(State(app): State<App>, user: User, Path(id): Path<String>) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    check_allowed(&app, &channel, user.id, Permission::Pin).await?;
    let pinned = messages(&app.db)
        .count_documents(pinned_in(&channel))
        .await?;
    if pinned >= MAX_PINS {
        return Err(Error::Invalid(
            "A channel can have up to 100 pinned messages. Unpin one first",
        ));
    }
    let set = doc! { "$set": { "pinned_at": DateTime::now() } };
    set_pinned(&app, &channel, id, set).await
}

pub async fn unpin(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    check_allowed(&app, &channel, user.id, Permission::Pin).await?;
    let unset = doc! { "$unset": { "pinned_at": "" } };
    set_pinned(&app, &channel, id, unset).await
}

async fn set_pinned(
    app: &App,
    channel: &ChannelDoc,
    id: ObjectId,
    update: Document,
) -> Result<StatusCode> {
    let _turn = turn(id).await;
    let message = messages(&app.db)
        .find_one_and_update(doc! { "_id": id, "deleted": { "$ne": true } }, update)
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(Error::NotFound("That message does not exist"))?;
    show_message(app, channel.audience(), message);
    Ok(StatusCode::NO_CONTENT)
}

/// All replies below a top-level message, at every depth, oldest first.
pub async fn list_replies(
    State(app): State<App>,
    user: User,
    Path(root): Path<String>,
) -> Result<Json<Vec<Message>>> {
    let root = parse_id(&root)?;
    channel_of(&app, &user, root).await?;
    let found: Vec<MessageDoc> = messages(&app.db)
        .find(doc! { "root_id": root })
        .sort(doc! { "_id": 1 })
        // Deleted replies do not count towards the maximum but are still part of the tree.
        .limit(MAX_REPLIES * 2)
        .await?
        .try_collect()
        .await?;
    Ok(Json(found.into_iter().map(Message::from).collect()))
}

#[derive(Deserialize)]
pub struct NewMessage {
    body: String,
    parent_id: Option<String>,
    /// For a post in a forum.
    title: Option<String>,
    /// The ids of its tags, for a post in a forum.
    #[serde(default)]
    tags: Vec<String>,
    /// Ids of files that were uploaded before.
    #[serde(default)]
    files: Vec<String>,
    /// Those of them that are hidden until someone wants to see them.
    #[serde(default)]
    spoilers: Vec<String>,
    /// Makes the text the question of a poll.
    poll: Option<NewPoll>,
    /// The id of a sticker.
    sticker: Option<String>,
    gif: Option<Gif>,
    /// Chosen by the server, see `forward`.
    #[serde(skip)]
    forward: Option<MessageDoc>,
}

impl NewMessage {
    pub fn text(body: String) -> Self {
        Self {
            body,
            parent_id: None,
            title: None,
            tags: Vec::new(),
            files: Vec::new(),
            spoilers: Vec::new(),
            poll: None,
            sticker: None,
            gif: None,
            forward: None,
        }
    }
}

pub struct Author {
    pub id: ObjectId,
    pub name: String,
}

pub async fn post_message(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Json(input): Json<NewMessage>,
) -> Result<(StatusCode, Json<Message>)> {
    let (id, name) = (user.id, user.name);
    let author = Author { id, name };
    let message = create(&app, author, parse_id(&channel)?, ObjectId::new(), input).await?;
    Ok((StatusCode::CREATED, Json(message)))
}

#[derive(Deserialize)]
pub struct Forward {
    /// What to say about it. May be empty.
    #[serde(default)]
    body: String,
    message_id: String,
}

/// Passes a message that the user can see on to this channel.
pub async fn forward(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Json(input): Json<Forward>,
) -> Result<(StatusCode, Json<Message>)> {
    let original = visible_message(&app, &user, &input.message_id).await?;
    let input = NewMessage {
        forward: Some(original),
        ..NewMessage::text(input.body)
    };
    let (id, name) = (user.id, user.name);
    let author = Author { id, name };
    let message = create(&app, author, parse_id(&channel)?, ObjectId::new(), input).await?;
    Ok((StatusCode::CREATED, Json(message)))
}

/// Checks that someone who can see a channel can write messages in it.
pub async fn check_can_write(app: &App, channel: &ChannelDoc, person: ObjectId) -> Result<()> {
    match channel.kind {
        ChannelKind::Voice => Err(Error::Invalid("Voice channels have no messages")),
        ChannelKind::Direct => direct::check_can_write(app, channel, person).await,
        ChannelKind::Text | ChannelKind::Forum => {
            check_allowed(app, channel, person, Permission::Write).await
        }
        ChannelKind::Group => Ok(()),
    }
}

/// Writes a message with this id, and tells everyone.
pub async fn create(
    app: &App,
    user: Author,
    channel: ObjectId,
    id: ObjectId,
    input: NewMessage,
) -> Result<Message> {
    let channel = open_channel_as(app, user.id, channel).await?;
    check_can_write(app, &channel, user.id).await?;
    if channel.slow_seconds == 0 || is_never_slow(app, &channel, user.id).await? {
        return write(app, user, channel, id, input).await;
    }
    let author = user.id;
    let before = take_turn(&app.db, &channel, author).await?;
    let channel_id = channel._id;
    let written = write(app, user, channel, id, input).await;
    if written.is_err() {
        // They did not write anything, so they do not have to wait.
        marks(&app.db)
            .update_one(
                doc! { "user_id": author, "channel_id": channel_id },
                doc! { "$set": { "wrote_at": before } },
            )
            .await?;
    }
    written
}

/// Slow mode does not hold for those who keep order in a channel.
async fn is_never_slow(app: &App, channel: &ChannelDoc, person: ObjectId) -> Result<bool> {
    let Some(guild) = channel.guild_id else {
        return Ok(true);
    };
    for what in [Permission::DeleteMessages, Permission::ManageChannels] {
        if guild::allows(&app.db, guild, &channel.rules, &[person], what).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Notes that someone writes in slow mode, unless it is too soon. Returns when they did so
/// before. This is atomic, so that two messages at the same moment do not both get through.
async fn take_turn(
    db: &Database,
    channel: &ChannelDoc,
    person: ObjectId,
) -> Result<Option<DateTime>> {
    let now = DateTime::now();
    let latest = DateTime::from_millis(now.timestamp_millis() - channel.slow_seconds * 1000);
    let filter = doc! {
        "user_id": person,
        "channel_id": channel._id,
        "wrote_at": { "$not": { "$gt": latest } },
    };
    let turn = marks(db)
        .find_one_and_update(filter, doc! { "$set": { "wrote_at": now } })
        .upsert(true)
        .await;
    match turn {
        Ok(before) => Ok(before.and_then(|mark| mark.wrote_at)),
        // There is a mark that does not fit the filter, so another one cannot be added.
        Err(e) if is_duplicate(&e) => Err(Error::TooMany(
            "Slow mode is on here. Wait a moment before you write again",
        )),
        Err(e) => Err(e.into()),
    }
}

async fn write(
    app: &App,
    user: Author,
    channel: ChannelDoc,
    id: ObjectId,
    input: NewMessage,
) -> Result<Message> {
    let (to, channel_id) = (channel.audience(), channel._id);
    let title = match input.title.as_deref().map(valid_title).transpose()? {
        _ if channel.kind != ChannelKind::Forum || input.parent_id.is_some() => None,
        None => return Err(Error::Invalid("Give the post a title")),
        title => title,
    };
    let tags = match title {
        Some(_) => forum::tags_in(&channel, &input.tags)?,
        None => Vec::new(),
    };
    let has_more = title.is_some()
        || !input.files.is_empty()
        || input.forward.is_some()
        || input.sticker.is_some()
        || input.gif.is_some();
    let poll = input.poll.map(NewPoll::check).transpose()?;
    let body = valid_body(&input.body, has_more && poll.is_none())?;
    if poll.is_some() && body.chars().count() > poll::MAX_QUESTION {
        return Err(Error::Invalid("The question can have up to 300 characters"));
    }
    let mentioned = mentions_in(app, &channel, user.id, body).await?;

    let mut message = MessageDoc {
        _id: id,
        channel_id,
        root_id: None,
        parent_id: None,
        author_id: user.id,
        author_name: user.name,
        body: body.to_owned(),
        active: title.is_some().then_some(id),
        title,
        tags,
        created_at: DateTime::now(),
        edited: false,
        deleted: false,
        reply_count: 0,
        reactions: Document::new(),
        pinned_at: None,
        previews: Vec::new(),
        files: Vec::new(),
        forwarded: None,
        poll,
        sticker: None,
        gif: None,
        emoji: emoji_in(app, &channel, user.id, body).await?,
        mentions: mentioned.people,
        groups: mentioned.groups,
        in_groups: mentioned.in_groups,
        everyone: mentioned.everyone,
        reply_to: None,
    };

    if let Some(id) = &input.sticker {
        let known = pictures_for(app, &channel, user.id, emoji::List::Stickers).await?;
        let found = known.into_iter().find(|s| s.id.to_hex() == *id);
        message.sticker = Some(found.ok_or(emoji::List::Stickers.missing())?);
    }
    if let Some(gif) = input.gif {
        if app.gif_key.is_none() {
            return Err(Error::Invalid("GIFs are not set up on this server"));
        }
        message.gif = Some(gif.check()?);
    }
    if let Some(parent) = input.parent_id {
        let parent = messages(&app.db)
            .find_one(doc! {
                "_id": parse_id(&parent)?,
                "channel_id": channel_id,
                "deleted": { "$ne": true },
            })
            .await?
            .ok_or(Error::NotFound(
                "The message you are replying to does not exist",
            ))?;
        let root_id = parent.root_id.unwrap_or(parent._id);
        message.root_id = Some(root_id);
        message.parent_id = Some(parent._id);
        message.reply_to = Some(parent.author_id);
    }
    if let Some(original) = input.forward {
        let files = &original.files;
        message.files = files::copy(&app.db, user.id, channel_id, message._id, files).await?;
        message.sticker = original.sticker.clone();
        message.gif = original.gif.clone();
        // What was forwarded before is passed on as it is, without what was said about it.
        let body = original.as_text();
        message.forwarded = Some(original.forwarded.unwrap_or_else(|| Forwarded {
            message_id: original._id.to_hex(),
            channel_id: original.channel_id.to_hex(),
            author_name: original.author_name,
            body,
            emoji: original.emoji,
            created_at: original.created_at.timestamp_millis(),
        }));
    } else {
        let files = &input.files;
        message.files = files::attach(&app.db, user.id, channel_id, message._id, files).await?;
        for file in &mut message.files {
            file.spoiler = input.spoilers.contains(&file.id);
        }
    }

    let mut root_reply_count = None;
    // Until the new count is sent.
    let mut _turn = None;
    if let Some(root_id) = message.root_id {
        _turn = Some(turn(root_id).await);
        let mut update = doc! { "$inc": { "reply_count": 1 } };
        if channel.kind == ChannelKind::Forum {
            update.insert("$max", doc! { "active": message._id });
        }
        // Counting first makes the limit exact even when replies arrive together.
        let root = messages(&app.db)
            .find_one_and_update(
                doc! { "_id": root_id, "reply_count": { "$lt": MAX_REPLIES } },
                update,
            )
            .return_document(ReturnDocument::After)
            .await?;
        let Some(root) = root else {
            files::detach(&app.db, message._id).await?;
            return Err(Error::Invalid("This thread is full"));
        };
        root_reply_count = Some(root.reply_count);
    }
    messages(&app.db).insert_one(&message).await?;
    channels(&app.db)
        .update_one(
            doc! { "_id": channel_id },
            doc! { "$max": { "last_message": message._id } },
        )
        .await?;
    set_read(&app.db, user.id, channel_id, message._id).await?;

    add_previews(app, to.clone(), &message);
    // In the background, so that slow push services do not hold up the sender.
    tokio::spawn(notify(app.clone(), channel, message.clone()));
    let message = Message::from(message);
    let event = ServerMsg::MessageCreated {
        message: message.clone(),
        root_reply_count,
    };
    app.bus.send(to, &event);
    Ok(message)
}

/// The guild emoji or stickers that someone can use in a channel. In conversations, that is
/// what all of their guilds have.
async fn pictures_for(
    app: &App,
    channel: &ChannelDoc,
    person: ObjectId,
    list: emoji::List,
) -> Result<Vec<Emoji>> {
    let guilds = match channel.guild_id {
        Some(guild) => vec![guild],
        None => guild::of_user(&app.db, person).await?,
    };
    guild::emoji(&app.db, &guilds, list).await
}

async fn emoji_in(
    app: &App,
    channel: &ChannelDoc,
    author: ObjectId,
    body: &str,
) -> Result<Vec<Emoji>> {
    if !body.contains(':') {
        return Ok(Vec::new());
    }
    let known = pictures_for(app, channel, author, emoji::List::Emoji).await?;
    Ok(emoji::find(body, &known))
}

/// Who a message is for in particular.
#[derive(Default)]
struct Mentioned {
    people: Vec<Mention>,
    groups: Vec<Mention>,
    in_groups: Vec<ObjectId>,
    everyone: bool,
}

/// Who a message by this author in this channel mentions. For those who may not mention
/// everyone, `@everyone` and the names of groups are only text.
async fn mentions_in(
    app: &App,
    channel: &ChannelDoc,
    author: ObjectId,
    body: &str,
) -> Result<Mentioned> {
    if !body.contains('@') {
        return Ok(Mentioned::default());
    }
    let (_, audience) = reach(&app.db, channel).await?;
    let people = guild::names(&app.db, audience.clone()).await?.into_iter();
    let people: Vec<Mention> = people
        .filter_map(|(id, name)| {
            let id = ObjectId::parse_str(id).ok()?;
            Some(Mention { id, name })
        })
        .collect();
    let mut groups = Vec::new();
    let mut allowed = true;
    if let Some(guild) = channel.guild_id {
        let what = Permission::MentionEveryone;
        allowed = guild::allows(&app.db, guild, &channel.rules, &[author], what).await?;
        if allowed {
            groups = guild::groups(&app.db, guild).await?;
        }
    }
    let names: Vec<Mention> = groups.iter().map(|(group, _)| group.clone()).collect();
    let found = mention::find(body, &people, &names);
    let members = groups.iter().filter(|(g, _)| found.groups.contains(g));
    let members: HashSet<ObjectId> = members.flat_map(|(_, members)| members).copied().collect();
    Ok(Mentioned {
        in_groups: members.intersection(&audience).copied().collect(),
        people: found.people,
        groups: found.groups,
        everyone: found.everyone && allowed,
    })
}

/// Adds previews of the links in a message once they are there.
fn add_previews(app: &App, to: To, message: &MessageDoc) {
    let links = message.links();
    if links.is_empty() {
        return;
    }
    let (app, id, channel) = (app.clone(), message._id, message.channel_id);
    let body = message.body.clone();
    tokio::spawn(async move {
        let previews = preview::make(&app, channel, id, &links).await;
        if previews.is_empty() {
            return;
        }
        if let Err(e) = store_previews(&app, to, id, body, previews).await {
            tracing::warn!("cannot store previews: {e}");
        }
    });
}

async fn store_previews(
    app: &App,
    to: To,
    id: ObjectId,
    body: String,
    previews: Vec<Preview>,
) -> mongodb::error::Result<()> {
    let previews = bson::serialize_to_bson(&previews)?;
    let _turn = turn(id).await;
    // Unless it was changed or deleted in the meantime.
    let changed = messages(&app.db)
        .find_one_and_update(
            doc! { "_id": id, "body": body },
            doc! { "$set": { "previews": previews } },
        )
        .return_document(ReturnDocument::After)
        .await?;
    match changed {
        Some(message) => show_message(app, to, message),
        None => preview::forget_message(&app.db, id).await?,
    }
    Ok(())
}

/// To be held from changing a message until the change is sent. Otherwise two changes at the same
/// moment can be sent in the wrong order, and what people see last is how it was before.
pub async fn turn(message: ObjectId) -> MutexGuard<'static, ()> {
    // Few enough to keep forever. Messages that share one only wait for each other, but nobody
    // may take a second turn while holding one.
    static TURNS: [Mutex<()>; 64] = [const { Mutex::const_new(()) }; 64];
    let [.., last] = message.bytes();
    TURNS[usize::from(last) % TURNS.len()].lock().await
}

/// Shows a change of a message to everyone who can see it. Needs its `turn`.
pub fn show_message(app: &App, to: To, message: MessageDoc) {
    let event = ServerMsg::MessageChanged {
        message: message.into(),
        root_reply_count: None,
    };
    app.bus.send(to, &event);
}

/// Takes away the previews below a message.
pub async fn remove_previews(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    let change = doc! { "$unset": { "previews": "" } };
    let _turn = turn(id).await;
    let message = change_message(&app, id, Some(user.id), change).await?;
    preview::forget_message(&app.db, id).await?;
    show_message(&app, channel.audience(), message);
    Ok(StatusCode::NO_CONTENT)
}

async fn notify(app: App, channel: ChannelDoc, message: MessageDoc) {
    if let Err(e) = try_notify(&app, &channel, message).await {
        tracing::warn!("cannot send notifications: {e}");
    }
}

async fn try_notify(
    app: &App,
    channel: &ChannelDoc,
    message: MessageDoc,
) -> mongodb::error::Result<()> {
    let (mut place, mut to) = reach(&app.db, channel).await?;
    if channel.guild_id.is_some() {
        place = format!(" in #{}{place}", channel.name);
    }
    to.remove(&message.author_id);
    let nicknames = push::notifiable(&app.db, message.author_id, channel, &mut to).await?;
    let author = nicknames.get(&message.author_id);
    let author = author.unwrap_or(&message.author_name);
    let marks: Vec<MarkDoc> = marks(&app.db)
        .find(doc! { "channel_id": channel._id, "level": { "$in": ["mentions", "none"] } })
        .await?
        .try_collect()
        .await?;
    let levels: HashMap<ObjectId, Level> = marks.iter().map(|m| (m.user_id, m.level)).collect();

    let (mut mentioned, mut answered, mut others) =
        (HashSet::new(), HashSet::new(), HashSet::new());
    for person in to {
        let level = levels.get(&person).copied().unwrap_or_default();
        if level == Level::None {
            continue;
        }
        if message.everyone
            || message.in_groups.contains(&person)
            || message.mentions.iter().any(|m| m.id == person)
        {
            mentioned.insert(person);
        } else if message.reply_to == Some(person) {
            answered.insert(person);
        } else if level == Level::All {
            others.insert(person);
        }
    }
    let plain = if message.root_id.is_some() {
        " replied"
    } else if message.title.is_some() {
        " posted"
    } else {
        ""
    };
    let body = shorten(message.summary());
    for (to, action) in [
        (mentioned, " mentioned you"),
        (answered, " replied to you"),
        (others, plain),
    ] {
        if to.is_empty() {
            continue;
        }
        let notification = Notification {
            title: format!("{author}{action}{place}"),
            body: body.clone(),
            channel_id: channel._id.to_hex(),
            ring: None,
            tag: channel._id.to_hex(),
            keep: KEEP_MESSAGE,
        };
        app.push
            .send(&app.db, to, Document::new(), &notification)
            .await;
    }
    Ok(())
}

fn valid_title(title: &str) -> Result<String> {
    let title = title.trim();
    if !(1..=MAX_TITLE).contains(&title.chars().count()) || title.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a title of 1 to 100 characters"));
    }
    Ok(title.to_owned())
}

/// `has_more` says whether there is something in the message besides its text.
pub fn valid_body(body: &str, has_more: bool) -> Result<&str> {
    let body = body.trim();
    if body.is_empty() && !has_more {
        return Err(Error::Invalid("Write something first"));
    }
    if body.chars().count() > MAX_BODY {
        return Err(Error::Invalid("Messages can be up to 4000 characters"));
    }
    Ok(body)
}

#[derive(Deserialize)]
pub struct Edit {
    body: String,
    /// For posts in a forum.
    title: Option<String>,
}

pub async fn edit_message(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Edit>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    check_allowed(&app, &channel, user.id, Permission::Write).await?;
    block::check_in(&app.db, &channel, user.id).await?;
    let before = messages(&app.db).find_one(doc! { "_id": id }).await?;
    if (before.as_ref()).is_some_and(|m| m.poll.is_some() && m.body != input.body.trim()) {
        return Err(Error::Invalid(
            "A poll cannot be changed, because people may have voted already",
        ));
    }
    let has_more = |m: &MessageDoc| {
        m.title.is_some()
            || !m.files.is_empty()
            || m.forwarded.is_some()
            || m.sticker.is_some()
            || m.gif.is_some()
    };
    let body = valid_body(&input.body, before.as_ref().is_some_and(has_more))?;
    // Only for how it looks. Nobody is notified of a change.
    let mentioned = mentions_in(&app, &channel, user.id, body).await?;
    let mut change = doc! { "$set": {
        "body": body,
        "edited": true,
        "emoji": to_bson(&emoji_in(&app, &channel, user.id, body).await?)?,
        "mentions": to_bson(&mentioned.people)?,
        "groups": to_bson(&mentioned.groups)?,
        "in_groups": mentioned.in_groups,
        "everyone": mentioned.everyone,
    } };
    let is_post = before.as_ref().is_some_and(|m| m.title.is_some());
    if let Some(title) = input.title.as_deref().filter(|_| is_post)
        && let Ok(set) = change.get_document_mut("$set")
    {
        set.insert("title", valid_title(title)?);
    }
    let new_links = before.is_some_and(|m| preview::links(&m.body) != preview::links(body));
    if new_links {
        change.insert("$unset", doc! { "previews": "" });
    }
    let _turn = turn(id).await;
    let message = change_message(&app, id, Some(user.id), change).await?;
    if new_links {
        preview::forget_message(&app.db, id).await?;
        add_previews(&app, channel.audience(), &message);
    }
    show_message(&app, channel.audience(), message);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_message(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let change = doc! {
        "$set": { "body": "", "reactions": {}, "deleted": true },
        "$unset": {
            "pinned_at": "", "previews": "", "files": "", "mentions": "", "everyone": "",
            "forwarded": "", "title": "", "tags": "", "poll": "", "sticker": "", "gif": "", "emoji": "", "groups": "", "in_groups": "",
        },
    };
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    let moderates = match channel.guild_id {
        Some(guild) => {
            let what = Permission::DeleteMessages;
            guild::allows(&app.db, guild, &channel.rules, &[user.id], what).await?
        }
        None => false, // In conversations outside of guilds, nobody can.
    };
    let author = (!moderates).then_some(user.id);
    let mut held = turn(id).await;
    let message = change_message(&app, id, author, change).await?;
    if message.author_id != user.id {
        let what = format!(
            "deleted a message by {} in {}",
            message.author_name, channel.name
        );
        log::note_channel(&app, &channel, &user, what).await;
    }
    preview::forget_message(&app.db, id).await?;
    files::forget_message(&app.db, id).await?;
    later::forget_message(&app.db, id).await?;
    let root_reply_count = match message.root_id {
        None => None,
        Some(root) => {
            // Nothing changes a deleted reply any more, so from here on only the count matters.
            drop(held);
            held = turn(root).await;
            messages(&app.db)
                .find_one_and_update(doc! { "_id": root }, doc! { "$inc": { "reply_count": -1 } })
                .return_document(ReturnDocument::After)
                .await?
                .map(|root| root.reply_count)
        }
    };
    let event = ServerMsg::MessageChanged {
        message: message.into(),
        root_reply_count,
    };
    app.bus.send(channel.audience(), &event);
    drop(held);
    Ok(StatusCode::NO_CONTENT)
}

/// Updates a message, unless it is deleted or by someone else than `author`. Needs its `turn`.
pub async fn change_message(
    app: &App,
    id: ObjectId,
    author: Option<ObjectId>,
    update: Document,
) -> Result<MessageDoc> {
    let mut filter = doc! { "_id": id, "deleted": { "$ne": true } };
    if let Some(author) = author {
        filter.insert("author_id", author);
    }
    let changed = messages(&app.db)
        .find_one_and_update(filter, update)
        .return_document(ReturnDocument::After)
        .await?;
    if let Some(message) = changed {
        return Ok(message);
    }
    Err(
        match messages(&app.db).find_one(doc! { "_id": id }).await? {
            Some(m) if !m.deleted => Error::Forbidden("You can only change your own messages"),
            _ => Error::NotFound("That message does not exist"),
        },
    )
}

pub async fn add_reaction(
    state: State<App>,
    user: User,
    path: Path<(String, String)>,
) -> Result<StatusCode> {
    change_reaction(state, user, path, "$addToSet").await
}

pub async fn remove_reaction(
    state: State<App>,
    user: User,
    path: Path<(String, String)>,
) -> Result<StatusCode> {
    change_reaction(state, user, path, "$pull").await
}

/// The channel of a message, provided the user can react to it or vote in it.
pub async fn channel_to_react(app: &App, user: &User, message: ObjectId) -> Result<ChannelDoc> {
    let channel = channel_of(app, user, message).await?;
    check_not_archived(&channel)?;
    block::check_in(&app.db, &channel, user.id).await?;
    if let Some(guild) = channel.guild_id {
        guild::check_active(&app.db, guild, user.id).await?;
    }
    Ok(channel)
}

/// Finds messages that can get another reaction. Those that everyone took back do not count.
fn has_room_for_reactions() -> Document {
    let all = doc! { "$objectToArray": { "$ifNull": ["$reactions", {}] } };
    let used = doc! { "$filter": { "input": all, "cond": { "$ne": ["$$this.v", []] } } };
    doc! { "$expr": { "$lt": [{ "$size": used }, MAX_REACTIONS] } }
}

async fn change_reaction(
    State(app): State<App>,
    user: User,
    Path((id, emoji)): Path<(String, String)>,
    operator: &str,
) -> Result<StatusCode> {
    let custom = emoji::is_reaction(&emoji);
    if !custom && !is_emoji(&emoji) {
        return Err(Error::Invalid("That is not an emoji"));
    }
    let id = parse_id(&id)?;
    let channel = channel_to_react(&app, &user, id).await?;
    // Reactions that are there can be joined and taken back in any case, also when the emoji is
    // from a guild that this person is not in, or gone.
    if custom {
        let mut same = doc! { "_id": id };
        same.insert(format!("reactions.{emoji}"), doc! { "$exists": true });
        let known = pictures_for(&app, &channel, user.id, emoji::List::Emoji).await?;
        if !known.iter().any(|e| emoji::reaction(e) == emoji)
            && messages(&app.db).find_one(same).await?.is_none()
        {
            return Err(Error::NotFound("That emoji does not exist"));
        }
    }
    let field = format!("reactions.{emoji}");
    let mut change = Document::new();
    change.insert(&field, user.id);
    let mut update = Document::new();
    update.insert(operator, change);

    let there = doc! { "_id": id, "deleted": { "$ne": true } };
    let mut wanted = there.clone();
    if operator == "$addToSet" {
        let mut joins = Document::new();
        joins.insert(format!("{field}.0"), doc! { "$exists": true });
        wanted.insert("$or", vec![joins, has_room_for_reactions()]);
    }
    let _turn = turn(id).await;
    let changed = messages(&app.db)
        .find_one_and_update(wanted, update)
        .return_document(ReturnDocument::After)
        .await?;
    let Some(message) = changed else {
        return Err(match messages(&app.db).find_one(there).await? {
            Some(_) => Error::Invalid("A message can have up to 20 different reactions"),
            None => Error::NotFound("That message does not exist"),
        });
    };
    if operator == "$pull" {
        // Otherwise the message would keep the name of every reaction that it ever had.
        let (mut nobody, mut unset) = (doc! { "_id": id }, Document::new());
        nobody.insert(&field, doc! { "$size": 0 });
        unset.insert(&field, "");
        messages(&app.db)
            .update_one(nobody, doc! { "$unset": unset })
            .await?;
    }
    let event = ServerMsg::ReactionsChanged {
        channel_id: message.channel_id.to_hex(),
        root_id: message.root_id.map(|id| id.to_hex()),
        message_id: message._id.to_hex(),
        reactions: reactions(&message.reactions),
    };
    app.bus.send(channel.audience(), &event);
    Ok(StatusCode::NO_CONTENT)
}

/// The emoji becomes a field name, so plain text and MongoDB's special characters must
/// not get through. ASCII is only valid inside keycaps such as "1️⃣".
pub fn is_emoji(s: &str) -> bool {
    let keycap = s.ends_with('\u{20e3}');
    !s.is_empty()
        && s.len() <= 40
        && s.chars().all(|c| {
            (keycap && (c.is_ascii_digit() || c == '#' || c == '*'))
                || !(c.is_ascii() || c.is_alphanumeric() || c.is_whitespace() || c.is_control())
        })
}

pub fn parse_id(id: &str) -> Result<ObjectId> {
    ObjectId::parse_str(id).map_err(|_| Error::NotFound("Not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emoji() {
        for good in ["👍", "❤️", "👩‍👩‍👧‍👦", "🇹🇷", "1️⃣", "👋🏽"]
        {
            assert!(is_emoji(good), "{good}");
        }
        for bad in [
            "",
            "a",
            "1",
            "$set",
            "👍.x",
            "é",
            "👍 👍",
            "\u{0}",
            &"👍".repeat(11),
        ] {
            assert!(!is_emoji(bad), "{bad:?}");
        }
    }

    #[test]
    fn ids_have_one_before() {
        let before = |id: &str| just_before(ObjectId::parse_str(id).unwrap()).to_hex();
        assert_eq!(
            before("65a000000000000000000001"),
            "65a000000000000000000000"
        );
        assert_eq!(
            before("65a000000000000000010000"),
            "65a00000000000000000ffff"
        );
    }

    #[test]
    fn empty_reactions_are_hidden() {
        let id = ObjectId::new();
        let shown = reactions(&doc! { "👍": [id], "🎉": [] });
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].user_ids, [id.to_hex()]);
    }
}
