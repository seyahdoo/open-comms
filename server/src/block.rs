//! Blocking: someone who does not want to hear from another person.
//!
//! The two can no longer write to each other alone, and what the blocked person does notifies
//! the other one of nothing. In channels and group chats everyone still sees everything; the app
//! folds the messages of blocked people. Nobody is told that they are blocked.

use std::collections::HashSet;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel};
use serde::Deserialize;

use crate::{
    App,
    auth::User,
    chat::{ChannelDoc, ChannelKind, parse_id},
    error::{Error, Result},
    events::{ServerMsg, To},
    guild::{self, Member},
    profile,
};

const MAX_BLOCKED: usize = 1000;

/// The part of an account that this is about.
#[derive(Deserialize)]
struct BlockerDoc {
    _id: ObjectId,
    #[serde(default)]
    blocked: Vec<ObjectId>,
}

fn accounts(db: &Database) -> Collection<BlockerDoc> {
    db.collection("users")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    accounts(db)
        .create_index(IndexModel::builder().keys(doc! { "blocked": 1 }).build())
        .await?;
    Ok(())
}

/// Whom this person has blocked.
pub async fn blocked_by(db: &Database, user: ObjectId) -> mongodb::error::Result<Vec<ObjectId>> {
    let found = accounts(db)
        .find_one(doc! { "_id": user })
        .projection(doc! { "blocked": 1 })
        .await?;
    Ok(found.map(|b| b.blocked).unwrap_or_default())
}

/// Takes out those who have blocked this person, before something by them is announced.
pub async fn keep_open_to(
    db: &Database,
    person: ObjectId,
    to: &mut HashSet<ObjectId>,
) -> mongodb::error::Result<()> {
    let mut found = accounts(db)
        .find(doc! { "blocked": person })
        .projection(doc! { "_id": 1 })
        .await?;
    while let Some(blocker) = found.try_next().await? {
        to.remove(&blocker._id);
    }
    Ok(())
}

/// Checks that nobody has blocked the other between this person and any of the others.
pub async fn check(db: &Database, person: ObjectId, others: &[ObjectId]) -> Result<()> {
    let own = blocked_by(db, person).await?;
    if others.iter().any(|other| own.contains(other)) {
        return Err(Error::Forbidden("You have blocked this person"));
    }
    let by_them = doc! { "_id": { "$in": others }, "blocked": person };
    if accounts(db).count_documents(by_them).await? > 0 {
        return Err(Error::Forbidden("You cannot write to this person"));
    }
    Ok(())
}

/// The same for a conversation between two people. Everywhere else, it makes no difference.
pub async fn check_in(db: &Database, channel: &ChannelDoc, person: ObjectId) -> Result<()> {
    if channel.kind != ChannelKind::Direct {
        return Ok(());
    }
    let others = channel.members.iter().copied().filter(|id| *id != person);
    check(db, person, &others.collect::<Vec<_>>()).await
}

pub async fn list(State(app): State<App>, user: User) -> Result<Json<Vec<Member>>> {
    let ids = blocked_by(&app.db, user.id).await?;
    let names = guild::names(&app.db, ids.into_iter().collect()).await?;
    let mut blocked: Vec<Member> = names
        .into_iter()
        .map(|(id, name)| Member { id, name })
        .collect();
    blocked.sort_by_key(|member| member.name.to_lowercase());
    Ok(Json(blocked))
}

pub async fn block(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    if id == user.id {
        return Err(Error::Invalid("You cannot do this to yourself"));
    }
    if !profile::known(&app.db, user.id).await?.contains(&id) {
        return Err(Error::NotFound("That person does not exist"));
    }
    if blocked_by(&app.db, user.id).await?.len() >= MAX_BLOCKED {
        return Err(Error::TooMany("You have blocked too many people"));
    }
    set(&app, &user, doc! { "$addToSet": { "blocked": id } }).await
}

pub async fn unblock(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    set(&app, &user, doc! { "$pull": { "blocked": parse_id(&id)? } }).await
}

async fn set(app: &App, user: &User, update: bson::Document) -> Result<StatusCode> {
    accounts(&app.db)
        .update_one(doc! { "_id": user.id }, update)
        .await?;
    app.bus.send(To::person(user.id), &ServerMsg::BlocksChanged);
    Ok(StatusCode::NO_CONTENT)
}

/// For an account that is being deleted.
pub async fn forget(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    accounts(db)
        .update_many(
            doc! { "blocked": user },
            doc! { "$pull": { "blocked": user } },
        )
        .await?;
    Ok(())
}
