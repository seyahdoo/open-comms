//! Channels, messages, nested replies and reactions.
//!
//! Every reply stores both its direct parent and the top-level message it hangs
//! under. Channels list only top-level messages; a whole reply tree loads with one
//! query on `root_id`.
//!
//! Everything belongs to the guild of its channel. For people outside of that guild, it
//! does not exist.

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use bson::{Bson, DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{
    Collection, Database, IndexModel,
    options::{IndexOptions, ReturnDocument},
};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::User,
    error::{Error, Result, is_duplicate},
    events::ServerMsg,
    guild,
    push::{KEEP_MESSAGE, Notification, shorten},
    sfu::Command,
};

const PAGE: usize = 50;
const MAX_REPLIES: i64 = 1000;
const MAX_BODY: usize = 4000;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Text,
    Voice,
}

#[derive(Serialize, Deserialize)]
struct ChannelDoc {
    _id: ObjectId,
    guild_id: ObjectId,
    name: String,
    name_key: String,
    kind: ChannelKind,
    created_at: DateTime,
}

#[derive(Serialize, Deserialize)]
struct MessageDoc {
    _id: ObjectId,
    channel_id: ObjectId,
    /// Top-level message of the thread; null when this is one.
    root_id: Option<ObjectId>,
    /// Message this one directly replies to.
    parent_id: Option<ObjectId>,
    author_id: ObjectId,
    author_name: String,
    body: String,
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
}

#[derive(Clone, Serialize)]
pub struct Channel {
    id: String,
    guild_id: String,
    name: String,
    kind: ChannelKind,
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
    created_at: i64,
    edited: bool,
    deleted: bool,
    reply_count: i64,
    reactions: Vec<Reaction>,
}

#[derive(Clone, Serialize)]
pub struct Reaction {
    emoji: String,
    user_ids: Vec<String>,
}

impl From<ChannelDoc> for Channel {
    fn from(c: ChannelDoc) -> Self {
        Self {
            id: c._id.to_hex(),
            guild_id: c.guild_id.to_hex(),
            name: c.name,
            kind: c.kind,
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
            created_at: m.created_at.timestamp_millis(),
            edited: m.edited,
            deleted: m.deleted,
            reply_count: m.reply_count,
            reactions: reactions(&m.reactions),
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

fn channels(db: &Database) -> Collection<ChannelDoc> {
    db.collection("channels")
}

fn messages(db: &Database) -> Collection<MessageDoc> {
    db.collection("messages")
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
    // From before there were guilds. It allows every name only once on the whole server.
    let old_index = "kind_1_name_key_1";
    let indexes = channels(db).list_index_names().await?;
    if indexes.iter().any(|name| name == old_index) {
        channels(db).drop_index(old_index).await?;
    }
    for keys in [
        doc! { "channel_id": 1, "root_id": 1, "_id": -1 },
        doc! { "root_id": 1, "_id": 1 },
    ] {
        messages(db)
            .create_index(IndexModel::builder().keys(keys).build())
            .await?;
    }

    let in_original = doc! { "guild_id": original };
    if channels(db).find_one(in_original).await?.is_none() {
        add_first_channels(db, original).await?;
    }
    Ok(())
}

/// What every new guild starts with.
pub async fn add_first_channels(db: &Database, guild: ObjectId) -> mongodb::error::Result<()> {
    channels(db)
        .insert_many([
            new_channel(guild, "general", ChannelKind::Text),
            new_channel(guild, "Lounge", ChannelKind::Voice),
        ])
        .await?;
    Ok(())
}

fn new_channel(guild_id: ObjectId, name: &str, kind: ChannelKind) -> ChannelDoc {
    ChannelDoc {
        _id: ObjectId::new(),
        guild_id,
        name: name.to_owned(),
        name_key: name.to_lowercase(),
        kind,
        created_at: DateTime::now(),
    }
}

/// Finds a channel, provided the user is in its guild.
async fn open_channel(app: &App, user: &User, id: ObjectId) -> Result<ChannelDoc> {
    let missing = || Error::NotFound("That channel does not exist");
    let channel = channels(&app.db)
        .find_one(doc! { "_id": id })
        .await?
        .ok_or_else(missing)?;
    if !guild::is_member(&app.db, user.id, channel.guild_id).await? {
        return Err(missing());
    }
    Ok(channel)
}

/// Finds the guild of a message, provided the user is in it.
async fn guild_of(app: &App, user: &User, message: ObjectId) -> Result<ObjectId> {
    let missing = || Error::NotFound("That message does not exist");
    let message = messages(&app.db)
        .find_one(doc! { "_id": message })
        .await?
        .ok_or_else(missing)?;
    match open_channel(app, user, message.channel_id).await {
        Ok(channel) => Ok(channel.guild_id),
        Err(Error::NotFound(_)) => Err(missing()),
        Err(e) => Err(e),
    }
}

/// The guild and the name of a voice channel, if the user can use one with this id.
pub async fn voice_channel(app: &App, user: &User, id: &str) -> Result<Option<(ObjectId, String)>> {
    let channel = open_channel(app, user, parse_id(id)?).await?;
    Ok((channel.kind == ChannelKind::Voice).then_some((channel.guild_id, channel.name)))
}

/// The channels of all guilds that the user is in.
pub async fn list_channels(State(app): State<App>, user: User) -> Result<Json<Vec<Channel>>> {
    let guilds = guild::of_user(&app.db, user.id).await?;
    let all: Vec<ChannelDoc> = channels(&app.db)
        .find(doc! { "guild_id": { "$in": guilds } })
        .sort(doc! { "_id": 1 })
        .await?
        .try_collect()
        .await?;
    Ok(Json(all.into_iter().map(Channel::from).collect()))
}

#[derive(Deserialize)]
pub struct NewChannel {
    guild_id: String,
    name: String,
    kind: ChannelKind,
}

pub async fn create_channel(
    State(app): State<App>,
    user: User,
    Json(input): Json<NewChannel>,
) -> Result<(StatusCode, Json<Channel>)> {
    let guild_id = guild::open_as_admin(&app, &user, &input.guild_id).await?;
    let channel = new_channel(guild_id, valid_name(&input.name)?, input.kind);
    let added = channels(&app.db).insert_one(&channel).await;
    added.map_err(name_taken)?;
    let channel = Channel::from(channel);
    let message = ServerMsg::ChannelCreated {
        channel: channel.clone(),
    };
    app.bus.send(guild_id, &message);
    Ok((StatusCode::CREATED, Json(channel)))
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
async fn managed_channel(app: &App, user: &User, id: &str) -> Result<ChannelDoc> {
    let channel = open_channel(app, user, parse_id(id)?).await?;
    guild::open_as_admin(app, user, &channel.guild_id.to_hex()).await?;
    Ok(channel)
}

#[derive(Deserialize)]
pub struct Rename {
    name: String,
}

pub async fn rename_channel(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Rename>,
) -> Result<StatusCode> {
    let mut channel = managed_channel(&app, &user, &id).await?;
    let name = valid_name(&input.name)?;
    channels(&app.db)
        .update_one(
            doc! { "_id": channel._id },
            doc! { "$set": { "name": name, "name_key": name.to_lowercase() } },
        )
        .await
        .map_err(name_taken)?;
    channel.name = name.to_owned();
    let guild_id = channel.guild_id;
    let message = ServerMsg::ChannelChanged {
        channel: channel.into(),
    };
    app.bus.send(guild_id, &message);
    Ok(StatusCode::NO_CONTENT)
}

/// Deletes a channel for good, with all its messages. A call in it ends.
pub async fn delete_channel(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = managed_channel(&app, &user, &id).await?;
    let in_guild = doc! { "guild_id": channel.guild_id };
    // The app shows a guild through its channels, so there has to be one.
    if channels(&app.db).count_documents(in_guild).await? <= 1 {
        return Err(Error::Invalid("A guild needs at least one channel"));
    }
    channels(&app.db)
        .delete_one(doc! { "_id": channel._id })
        .await?;
    messages(&app.db)
        .delete_many(doc! { "channel_id": channel._id })
        .await?;
    let channel_id = channel._id.to_hex();
    app.sfu.send(Command::Close {
        channel_id: channel_id.clone(),
    });
    let message = ServerMsg::ChannelDeleted { channel_id };
    app.bus.send(channel.guild_id, &message);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Before {
    before: Option<String>,
}

#[derive(Serialize)]
pub struct Page {
    /// Oldest first.
    messages: Vec<Message>,
    has_more: bool,
}

pub async fn list_messages(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Query(page): Query<Before>,
) -> Result<Json<Page>> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?;
    let mut filter = doc! {
        "channel_id": channel._id,
        "root_id": null,
        // Deleted messages are only shown to hold the replies below them.
        "$nor": [{ "deleted": true, "reply_count": 0 }],
    };
    if let Some(before) = page.before {
        filter.insert("_id", doc! { "$lt": parse_id(&before)? });
    }
    let mut found: Vec<MessageDoc> = messages(&app.db)
        .find(filter)
        .sort(doc! { "_id": -1 })
        .limit(PAGE as i64 + 1)
        .await?
        .try_collect()
        .await?;
    let has_more = found.len() > PAGE;
    found.truncate(PAGE);
    Ok(Json(Page {
        messages: found.into_iter().rev().map(Message::from).collect(),
        has_more,
    }))
}

/// All replies below a top-level message, at every depth, oldest first.
pub async fn list_replies(
    State(app): State<App>,
    user: User,
    Path(root): Path<String>,
) -> Result<Json<Vec<Message>>> {
    let root = parse_id(&root)?;
    guild_of(&app, &user, root).await?;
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
}

pub async fn post_message(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Json(input): Json<NewMessage>,
) -> Result<(StatusCode, Json<Message>)> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?;
    if channel.kind != ChannelKind::Text {
        return Err(Error::Invalid("Voice channels have no messages"));
    }
    let (guild_id, channel_id) = (channel.guild_id, channel._id);
    let body = valid_body(&input.body)?;

    let mut message = MessageDoc {
        _id: ObjectId::new(),
        channel_id,
        root_id: None,
        parent_id: None,
        author_id: user.id,
        author_name: user.name,
        body: body.to_owned(),
        created_at: DateTime::now(),
        edited: false,
        deleted: false,
        reply_count: 0,
        reactions: Document::new(),
    };

    let mut root_reply_count = None;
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
        // Counting first makes the limit exact even when replies arrive together.
        let root = messages(&app.db)
            .find_one_and_update(
                doc! { "_id": root_id, "reply_count": { "$lt": MAX_REPLIES } },
                doc! { "$inc": { "reply_count": 1 } },
            )
            .return_document(ReturnDocument::After)
            .await?
            .ok_or(Error::Invalid("This thread is full"))?;
        root_reply_count = Some(root.reply_count);
    }
    messages(&app.db).insert_one(&message).await?;

    // In the background, so that slow push services do not hold up the sender.
    tokio::spawn(notify(
        app.clone(),
        channel,
        user.id,
        message.author_name.clone(),
        message.body.clone(),
        message.root_id.is_some(),
    ));
    let message = Message::from(message);
    let event = ServerMsg::MessageCreated {
        message: message.clone(),
        root_reply_count,
    };
    app.bus.send(guild_id, &event);
    Ok((StatusCode::CREATED, Json(message)))
}

async fn notify(
    app: App,
    channel: ChannelDoc,
    author_id: ObjectId,
    author: String,
    body: String,
    is_reply: bool,
) {
    let (guild, mut to) = match guild::audience(&app.db, channel.guild_id).await {
        Ok(found) => found,
        Err(e) => return tracing::warn!("cannot send notifications: {e}"),
    };
    to.remove(&author_id);
    let action = if is_reply { " replied" } else { "" };
    let notification = Notification {
        title: format!("{author}{action} in #{} · {guild}", channel.name),
        body: shorten(body),
        channel_id: channel._id.to_hex(),
        keep: KEEP_MESSAGE,
    };
    app.push
        .send(&app.db, to, Document::new(), &notification)
        .await;
}

fn valid_body(body: &str) -> Result<&str> {
    let body = body.trim();
    if body.is_empty() {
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
}

pub async fn edit_message(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Edit>,
) -> Result<StatusCode> {
    let body = valid_body(&input.body)?;
    let change = doc! { "$set": { "body": body, "edited": true } };
    let (guild_id, message) = change_own(&app, &user, &id, change).await?;
    let event = ServerMsg::MessageChanged {
        message: message.into(),
        root_reply_count: None,
    };
    app.bus.send(guild_id, &event);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_message(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let change = doc! { "$set": { "body": "", "reactions": {}, "deleted": true } };
    let (guild_id, message) = change_own(&app, &user, &id, change).await?;
    let root_reply_count = match message.root_id {
        None => None,
        Some(root) => messages(&app.db)
            .find_one_and_update(doc! { "_id": root }, doc! { "$inc": { "reply_count": -1 } })
            .return_document(ReturnDocument::After)
            .await?
            .map(|root| root.reply_count),
    };
    let event = ServerMsg::MessageChanged {
        message: message.into(),
        root_reply_count,
    };
    app.bus.send(guild_id, &event);
    Ok(StatusCode::NO_CONTENT)
}

/// Updates a message, provided the user wrote it and has not deleted it. Also returns the
/// guild that it is in.
async fn change_own(
    app: &App,
    user: &User,
    id: &str,
    update: Document,
) -> Result<(ObjectId, MessageDoc)> {
    let id = parse_id(id)?;
    let guild_id = guild_of(app, user, id).await?;
    let changed = messages(&app.db)
        .find_one_and_update(
            doc! { "_id": id, "author_id": user.id, "deleted": { "$ne": true } },
            update,
        )
        .return_document(ReturnDocument::After)
        .await?;
    if let Some(message) = changed {
        return Ok((guild_id, message));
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

async fn change_reaction(
    State(app): State<App>,
    user: User,
    Path((id, emoji)): Path<(String, String)>,
    operator: &str,
) -> Result<StatusCode> {
    if !is_emoji(&emoji) {
        return Err(Error::Invalid("That is not an emoji"));
    }
    let id = parse_id(&id)?;
    let guild_id = guild_of(&app, &user, id).await?;
    let mut change = Document::new();
    change.insert(format!("reactions.{emoji}"), user.id);
    let mut update = Document::new();
    update.insert(operator, change);

    let message = messages(&app.db)
        .find_one_and_update(doc! { "_id": id, "deleted": { "$ne": true } }, update)
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(Error::NotFound("That message does not exist"))?;
    let event = ServerMsg::ReactionsChanged {
        channel_id: message.channel_id.to_hex(),
        root_id: message.root_id.map(|id| id.to_hex()),
        message_id: message._id.to_hex(),
        reactions: reactions(&message.reactions),
    };
    app.bus.send(guild_id, &event);
    Ok(StatusCode::NO_CONTENT)
}

/// The emoji becomes a field name, so plain text and MongoDB's special characters must
/// not get through. ASCII is only valid inside keycaps such as "1️⃣".
fn is_emoji(s: &str) -> bool {
    let keycap = s.ends_with('\u{20e3}');
    !s.is_empty()
        && s.len() <= 40
        && s.chars().all(|c| {
            (keycap && (c.is_ascii_digit() || c == '#' || c == '*'))
                || !(c.is_ascii() || c.is_alphanumeric() || c.is_whitespace() || c.is_control())
        })
}

fn parse_id(id: &str) -> Result<ObjectId> {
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
    fn empty_reactions_are_hidden() {
        let id = ObjectId::new();
        let shown = reactions(&doc! { "👍": [id], "🎉": [] });
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].user_ids, [id.to_hex()]);
    }
}
