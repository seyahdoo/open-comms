//! What people keep for later: saved messages, reminders and messages to be sent at some time.

use std::{collections::HashSet, sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tracing::warn;

use crate::{
    App,
    auth::User,
    chat::{self, Author, ChannelKind, Message, MessageDoc, NewMessage, open_channel_as, parse_id},
    error::{Error, Result},
    events::{ServerMsg, To},
    guild,
    push::{KEEP_MESSAGE, Notification, shorten},
};

const MAX_SAVED: u64 = 500;
const MAX_SCHEDULED: u64 = 100;
const MAX_AHEAD: Duration = Duration::from_secs(366 * 24 * 60 * 60);

#[derive(Serialize, Deserialize)]
struct SavedDoc {
    _id: ObjectId,
    user_id: ObjectId,
    message_id: ObjectId,
    channel_id: ObjectId,
    remind_at: Option<DateTime>,
    /// Whether the person has been told, or there is nothing to tell.
    reminded: bool,
}

#[derive(Serialize, Deserialize)]
struct ScheduledDoc {
    _id: ObjectId,
    user_id: ObjectId,
    channel_id: ObjectId,
    body: String,
    send_at: DateTime,
    /// Chosen right before sending. If the server stops at that moment, this tells afterwards
    /// whether the message was sent.
    message_id: Option<ObjectId>,
    /// Why it could not be sent.
    failed: Option<String>,
}

#[derive(Serialize)]
struct Saved {
    message: Message,
    /// In milliseconds, like all times.
    remind_at: Option<i64>,
    /// The time of the reminder has come.
    due: bool,
}

#[derive(Serialize)]
struct Scheduled {
    id: String,
    channel_id: String,
    body: String,
    send_at: i64,
    failed: Option<String>,
}

#[derive(Serialize)]
pub struct Later {
    /// What was saved last comes first.
    saved: Vec<Saved>,
    /// What is sent next comes first.
    scheduled: Vec<Scheduled>,
}

/// Wakes up whoever waits for the next time.
#[derive(Clone, Default)]
pub struct Alarm(Arc<Notify>);

fn all_saved(db: &Database) -> Collection<SavedDoc> {
    db.collection("saved")
}

fn all_scheduled(db: &Database) -> Collection<ScheduledDoc> {
    db.collection("scheduled")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    let index = |keys: Document, unique: bool| {
        IndexModel::builder()
            .keys(keys)
            .options(IndexOptions::builder().unique(unique).build())
            .build()
    };
    all_saved(db)
        .create_indexes([
            index(doc! { "user_id": 1, "message_id": 1 }, true),
            index(doc! { "message_id": 1 }, false),
            index(doc! { "channel_id": 1 }, false),
            index(doc! { "reminded": 1, "remind_at": 1 }, false),
        ])
        .await?;
    all_scheduled(db)
        .create_indexes([
            index(doc! { "user_id": 1, "send_at": 1 }, false),
            index(doc! { "failed": 1, "send_at": 1 }, false),
        ])
        .await?;
    Ok(())
}

pub async fn list(State(app): State<App>, user: User) -> Result<Json<Later>> {
    let visible: HashSet<ObjectId> = chat::visible(&app.db, user.id)
        .await?
        .into_iter()
        .map(|c| c._id)
        .collect();
    let docs: Vec<SavedDoc> = all_saved(&app.db)
        .find(doc! { "user_id": user.id })
        .sort(doc! { "_id": -1 })
        .await?
        .try_collect()
        .await?;
    let ids: Vec<ObjectId> = docs.iter().map(|s| s.message_id).collect();
    let mut messages: std::collections::HashMap<ObjectId, MessageDoc> = chat::messages(&app.db)
        .find(doc! { "_id": { "$in": ids }, "deleted": { "$ne": true } })
        .await?
        .map_ok(|m| (m._id, m))
        .try_collect()
        .await?;
    let now = DateTime::now();
    let saved = docs
        .into_iter()
        // They may have left the guild since.
        .filter(|s| visible.contains(&s.channel_id))
        .filter_map(|s| {
            Some(Saved {
                message: messages.remove(&s.message_id)?.into(),
                remind_at: s.remind_at.map(|at| at.timestamp_millis()),
                due: s.remind_at.is_some_and(|at| at <= now),
            })
        })
        .collect();
    let scheduled = all_scheduled(&app.db)
        .find(doc! { "user_id": user.id })
        .sort(doc! { "send_at": 1 })
        .await?
        .map_ok(|s| Scheduled {
            id: s._id.to_hex(),
            channel_id: s.channel_id.to_hex(),
            body: s.body,
            send_at: s.send_at.timestamp_millis(),
            failed: s.failed,
        })
        .try_collect()
        .await?;
    Ok(Json(Later { saved, scheduled }))
}

/// Makes all devices of this person load the list again. The reminder is shown right away.
pub fn changed(app: &App, user: ObjectId, reminder: Option<String>) {
    let to = To::People([user].as_slice().into());
    app.bus.send(to, &ServerMsg::LaterChanged { reminder });
}

pub fn time(millis: i64) -> Result<DateTime> {
    let at = DateTime::from_millis(millis);
    let latest = DateTime::from_system_time(std::time::SystemTime::now() + MAX_AHEAD);
    if at > latest {
        return Err(Error::Invalid("Choose a time within the next year"));
    }
    Ok(at)
}

#[derive(Deserialize)]
pub struct Save {
    remind_at: Option<i64>,
}

/// Saves a message, or changes when to be reminded of it.
pub async fn save(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Save>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let remind_at = input.remind_at.map(time).transpose()?;
    let channel = chat::channel_of(&app, &user, id).await?;
    let saved = all_saved(&app.db);
    let others = doc! { "user_id": user.id, "message_id": { "$ne": id } };
    if saved.count_documents(others).await? >= MAX_SAVED {
        return Err(Error::TooMany("You have saved too many messages"));
    }
    saved
        .update_one(
            doc! { "user_id": user.id, "message_id": id },
            doc! {
                "$set": { "remind_at": remind_at, "reminded": remind_at.is_none() },
                "$setOnInsert": { "_id": ObjectId::new(), "channel_id": channel._id },
            },
        )
        .upsert(true)
        .await?;
    changed(&app, user.id, None);
    app.alarm.0.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unsave(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    all_saved(&app.db)
        .delete_one(doc! { "user_id": user.id, "message_id": parse_id(&id)? })
        .await?;
    changed(&app, user.id, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Schedule {
    body: String,
    send_at: i64,
}

pub async fn schedule(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Json(input): Json<Schedule>,
) -> Result<StatusCode> {
    let channel = open_channel_as(&app, user.id, parse_id(&channel)?).await?;
    chat::check_can_write(&app, &channel, user.id).await?;
    if channel.kind == ChannelKind::Forum {
        return Err(Error::Invalid(
            "Posts in a forum can only be sent right away",
        ));
    }
    let send_at = time(input.send_at)?;
    let scheduled = all_scheduled(&app.db);
    if scheduled
        .count_documents(doc! { "user_id": user.id })
        .await?
        >= MAX_SCHEDULED
    {
        return Err(Error::TooMany("You have scheduled too many messages"));
    }
    scheduled
        .insert_one(ScheduledDoc {
            _id: ObjectId::new(),
            user_id: user.id,
            channel_id: channel._id,
            body: chat::valid_body(&input.body, false)?.to_owned(),
            send_at,
            message_id: None,
            failed: None,
        })
        .await?;
    changed(&app, user.id, None);
    app.alarm.0.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

/// Finds a message that is not being sent at this moment.
fn waiting(user: &User, id: &str) -> Result<Document> {
    Ok(doc! { "_id": parse_id(id)?, "user_id": user.id, "message_id": null })
}

const SENT: Error = Error::NotFound("That message has been sent or deleted");

#[derive(Deserialize)]
pub struct Reschedule {
    /// A time that has passed means now.
    send_at: i64,
}

pub async fn reschedule(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Reschedule>,
) -> Result<StatusCode> {
    let change = doc! { "$set": { "send_at": time(input.send_at)?, "failed": null } };
    let result = all_scheduled(&app.db)
        .update_one(waiting(&user, &id)?, change)
        .await?;
    if result.matched_count == 0 {
        return Err(SENT);
    }
    changed(&app, user.id, None);
    app.alarm.0.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unschedule(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let result = all_scheduled(&app.db)
        .delete_one(waiting(&user, &id)?)
        .await?;
    if result.deleted_count == 0 {
        return Err(SENT);
    }
    changed(&app, user.id, None);
    Ok(StatusCode::NO_CONTENT)
}

/// Does everything whose time has come, forever.
pub async fn watch(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = timer.tick() => {}
            _ = app.alarm.0.notified() => {}
        }
        if let Err(e) = remind(&app).await {
            warn!("cannot remind: {e}");
        }
        if let Err(e) = send(&app).await {
            warn!("cannot send scheduled messages: {e}");
        }
    }
}

async fn remind(app: &App) -> mongodb::error::Result<()> {
    // If the server stops in between, the reminder still counts as due in the app.
    while let Some(due) = all_saved(&app.db)
        .find_one_and_update(
            doc! { "reminded": false, "remind_at": { "$lte": DateTime::now() } },
            doc! { "$set": { "reminded": true } },
        )
        .await?
    {
        let message = chat::messages(&app.db)
            .find_one(doc! { "_id": due.message_id })
            .await?;
        let can_see = open_channel_as(app, due.user_id, due.channel_id).await;
        let (Some(message), Ok(_)) = (message, can_see) else {
            continue;
        };
        let author = message.author_name.clone();
        let text = shorten(message.summary());
        changed(
            app,
            due.user_id,
            Some(format!("Reminder: {author}: {text}")),
        );
        let title = format!("Reminder: {author}");
        push(
            app,
            due.user_id,
            due.channel_id,
            title,
            text,
            due.message_id,
        );
    }
    Ok(())
}

/// Notifies devices that do not have the app on screen, without waiting for it.
pub fn push(
    app: &App,
    user: ObjectId,
    channel: ObjectId,
    title: String,
    body: String,
    tag: ObjectId,
) {
    let app = app.clone();
    tokio::spawn(async move {
        let notification = Notification {
            title,
            body,
            channel_id: channel.to_hex(),
            ring: None,
            tag: tag.to_hex(),
            keep: KEEP_MESSAGE,
        };
        app.push
            .send(
                &app.db,
                HashSet::from([user]),
                Document::new(),
                &notification,
            )
            .await;
    });
}

async fn send(app: &App) -> mongodb::error::Result<()> {
    let due: Vec<ScheduledDoc> = all_scheduled(&app.db)
        .find(doc! { "failed": null, "send_at": { "$lte": DateTime::now() } })
        .sort(doc! { "send_at": 1 })
        .await?
        .try_collect()
        .await?;
    for scheduled in due {
        send_one(app, scheduled).await?;
    }
    Ok(())
}

async fn send_one(app: &App, scheduled: ScheduledDoc) -> mongodb::error::Result<()> {
    let all = all_scheduled(&app.db);
    let this = doc! { "_id": scheduled._id };
    let id = match scheduled.message_id {
        // The server stopped while sending it.
        Some(id) => {
            let sent = chat::messages(&app.db).find_one(doc! { "_id": id }).await?;
            if sent.is_some() {
                all.delete_one(this).await?;
                changed(app, scheduled.user_id, None);
                return Ok(());
            }
            id
        }
        None => {
            let id = ObjectId::new();
            let claimed = all
                .update_one(
                    doc! {
                        "_id": scheduled._id,
                        "message_id": null,
                        "send_at": scheduled.send_at,
                    },
                    doc! { "$set": { "message_id": id } },
                )
                .await?;
            if claimed.matched_count == 0 {
                return Ok(()); // Deleted or postponed at the last moment.
            }
            id
        }
    };
    let Some((_, name)) = guild::names(&app.db, HashSet::from([scheduled.user_id]))
        .await?
        .into_iter()
        .next()
    else {
        all.delete_one(this).await?;
        return Ok(());
    };
    let author = Author {
        id: scheduled.user_id,
        name,
    };
    let input = NewMessage::text(scheduled.body.clone());
    let reason = match chat::create(app, author, scheduled.channel_id, id, input).await {
        Ok(_) => {
            all.delete_one(this).await?;
            changed(app, scheduled.user_id, None);
            return Ok(());
        }
        // Tried again soon, with the same id.
        Err(Error::Internal(e)) => {
            warn!("cannot send a scheduled message yet: {e:#}");
            return Ok(());
        }
        // Slow mode: they wrote there a moment ago. It can be changed again until the next try.
        Err(Error::TooMany(_)) => {
            all.update_one(this, doc! { "$set": { "message_id": null } })
                .await?;
            return Ok(());
        }
        Err(e) => e.reason(),
    };
    all.update_one(
        this,
        doc! { "$set": { "failed": reason, "message_id": null } },
    )
    .await?;
    let title = "Your scheduled message was not sent".to_owned();
    changed(app, scheduled.user_id, Some(format!("{title}: {reason}")));
    push(
        app,
        scheduled.user_id,
        scheduled.channel_id,
        title,
        shorten(scheduled.body),
        scheduled._id,
    );
    Ok(())
}

pub async fn forget_message(db: &Database, message: ObjectId) -> mongodb::error::Result<()> {
    all_saved(db)
        .delete_many(doc! { "message_id": message })
        .await?;
    Ok(())
}

/// For an account that is being deleted.
pub async fn forget_person(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    let own = doc! { "user_id": user };
    all_saved(db).delete_many(own.clone()).await?;
    all_scheduled(db).delete_many(own).await?;
    Ok(())
}

/// Messages that were to be sent there stay, so that their authors get to know.
pub async fn forget_channel(db: &Database, channel: ObjectId) -> mongodb::error::Result<()> {
    all_saved(db)
        .delete_many(doc! { "channel_id": channel })
        .await?;
    Ok(())
}
