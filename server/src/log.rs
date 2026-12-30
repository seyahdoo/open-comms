//! A log of what the owner, admins and moderators of a guild did in it.
//!
//! Entries are sentences without their beginning, which is the name of whoever did it.

use std::time::Duration;

use bson::{Bson, DateTime, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::{
    App,
    auth::User,
    chat::{ChannelDoc, parse_id},
    error::Result,
};

const KEEP: Duration = Duration::from_secs(90 * 24 * 60 * 60);
const PAGE: usize = 50;

#[derive(Serialize, Deserialize)]
struct EntryDoc {
    _id: ObjectId,
    guild_id: ObjectId,
    by: String,
    what: String,
    reason: String,
    /// For channels that not everyone sees: who did at that time. Others, also admins, must not
    /// find out about the channel here.
    only: Option<Vec<ObjectId>>,
    at: DateTime,
}

#[derive(Serialize)]
pub struct Entry {
    id: String,
    by: String,
    what: String,
    reason: String,
    /// In milliseconds.
    at: i64,
}

#[derive(Serialize)]
pub struct Page {
    /// The newest first.
    entries: Vec<Entry>,
    has_more: bool,
}

fn entries(db: &Database) -> Collection<EntryDoc> {
    db.collection("guild_log")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    let expiry = IndexOptions::builder().expire_after(KEEP).build();
    entries(db)
        .create_indexes([
            IndexModel::builder()
                .keys(doc! { "guild_id": 1, "_id": -1 })
                .build(),
            IndexModel::builder()
                .keys(doc! { "at": 1 })
                .options(expiry)
                .build(),
        ])
        .await?;
    Ok(())
}

pub async fn note(app: &App, guild: ObjectId, user: &User, what: impl Into<String>) {
    write(app, guild, user, what.into(), "", None).await;
}

pub async fn note_with(app: &App, guild: ObjectId, user: &User, what: String, reason: &str) {
    write(app, guild, user, what, reason, None).await;
}

/// The same about a channel. Does nothing for conversations.
pub async fn note_channel(app: &App, channel: &ChannelDoc, user: &User, what: String) {
    let only = channel.private.then(|| channel.members.clone());
    if let Some(guild) = channel.guild_id {
        write(app, guild, user, what, "", only).await;
    }
}

/// What was done stays done if this fails.
async fn write(
    app: &App,
    guild_id: ObjectId,
    user: &User,
    what: String,
    reason: &str,
    only: Option<Vec<ObjectId>>,
) {
    let entry = EntryDoc {
        _id: ObjectId::new(),
        guild_id,
        by: user.name.clone(),
        what,
        reason: reason.to_owned(),
        only,
        at: DateTime::now(),
    };
    if let Err(e) = entries(&app.db).insert_one(entry).await {
        warn!("cannot write to the log of a guild: {e}");
    }
}

/// What this person can see of the log, older than the entry `before`.
pub async fn page(
    db: &Database,
    guild: ObjectId,
    reader: ObjectId,
    before: Option<&str>,
) -> Result<Page> {
    let mut filter =
        doc! { "guild_id": guild, "only": { "$in": [Bson::Null, Bson::ObjectId(reader)] } };
    if let Some(before) = before {
        filter.insert("_id", doc! { "$lt": parse_id(before)? });
    }
    let mut found: Vec<Entry> = entries(db)
        .find(filter)
        .sort(doc! { "_id": -1 })
        .limit(PAGE as i64 + 1)
        .await?
        .map_ok(|e| Entry {
            id: e._id.to_hex(),
            by: e.by,
            what: e.what,
            reason: e.reason,
            at: e.at.timestamp_millis(),
        })
        .try_collect()
        .await?;
    let has_more = found.len() > PAGE;
    found.truncate(PAGE);
    Ok(Page {
        entries: found,
        has_more,
    })
}

pub async fn forget(db: &Database, guild: ObjectId) -> mongodb::error::Result<()> {
    entries(db).delete_many(doc! { "guild_id": guild }).await?;
    Ok(())
}
