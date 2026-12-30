//! What is new to someone in all channels at once, and everything that was meant for them.

use std::{cmp::Reverse, time::Duration};

use axum::{
    Json,
    extract::{Query, State},
};
use bson::{doc, oid::ObjectId};
use futures_util::{StreamExt, TryStreamExt, stream};
use serde::{Deserialize, Serialize};

use super::{ChannelKind, Message, Overview, meant_for, messages, parse_id, visible};
use crate::{App, auth::User, block, error::Result};

/// How many messages of each channel are listed.
const PER_CHANNEL: usize = 15;
/// How many channels are looked into at the same time.
const AT_ONCE: usize = 8;
const PAGE: usize = 30;
/// Finding mentions goes through all messages, like a search.
const MAX_TIME: Duration = Duration::from_secs(10);

/// What someone has not read in one channel.
#[derive(Serialize)]
pub struct Unread {
    channel_id: String,
    /// The newest ones, oldest first. Empty when all of them were deleted.
    messages: Vec<Message>,
    /// Whether there are older ones.
    has_more: bool,
}

/// Every channel with something new. Those where something is meant for this user come first, and
/// otherwise those with the newest messages.
pub async fn unread(State(app): State<App>, user: User) -> Result<Json<Vec<Unread>>> {
    let all = Overview::load(&app.db, user.id).await?;
    let mut news: Vec<_> = all
        .channels
        .iter()
        .filter(|c| all.unread.contains(&c._id))
        .collect();
    news.sort_by_key(|c| (!all.pings.contains_key(&c._id), Reverse(c.last_message)));

    let load = |channel: ObjectId| {
        let filter = doc! {
            "channel_id": channel,
            "_id": { "$gt": all.seen(channel) },
            "author_id": { "$nin": &all.blocked },
            "deleted": { "$ne": true },
        };
        let messages = messages(&app.db);
        async move {
            let mut found: Vec<Message> = messages
                .find(filter)
                .sort(doc! { "_id": -1 })
                .limit(PER_CHANNEL as i64 + 1)
                .await?
                .map_ok(Message::from)
                .try_collect()
                .await?;
            let has_more = found.len() > PER_CHANNEL;
            found.truncate(PER_CHANNEL);
            found.reverse();
            Ok::<_, mongodb::error::Error>(Unread {
                channel_id: channel.to_hex(),
                messages: found,
                has_more,
            })
        }
    };
    let ids: Vec<ObjectId> = news.iter().map(|c| c._id).collect();
    let found = stream::iter(ids.into_iter().map(load)).buffered(AT_ONCE);
    Ok(Json(found.try_collect().await?))
}

#[derive(Deserialize)]
pub struct Older {
    /// Only messages older than this one.
    before: Option<String>,
}

#[derive(Serialize)]
pub struct Mentions {
    /// Newest first.
    messages: Vec<Message>,
    has_more: bool,
}

/// Mentions of this user and replies to them, whether they have read them or not. Between two
/// people everything is meant for the other, so those conversations are left out.
pub async fn mentions(
    State(app): State<App>,
    user: User,
    Query(page): Query<Older>,
) -> Result<Json<Mentions>> {
    let channels: Vec<ObjectId> = visible(&app.db, user.id)
        .await?
        .into_iter()
        .filter(|c| c.kind != ChannelKind::Direct)
        .map(|c| c._id)
        .collect();
    let mut not_by = block::blocked_by(&app.db, user.id).await?;
    not_by.push(user.id);
    let mut filter = doc! {
        "channel_id": { "$in": channels },
        "author_id": { "$nin": not_by },
        "deleted": { "$ne": true },
        "$or": meant_for(user.id),
    };
    if let Some(before) = &page.before {
        filter.insert("_id", doc! { "$lt": parse_id(before)? });
    }
    let mut messages: Vec<Message> = messages(&app.db)
        .find(filter)
        .sort(doc! { "_id": -1 })
        .limit(PAGE as i64 + 1)
        .max_time(MAX_TIME)
        .await?
        .map_ok(Message::from)
        .try_collect()
        .await?;
    let has_more = messages.len() > PAGE;
    messages.truncate(PAGE);
    Ok(Json(Mentions { messages, has_more }))
}
