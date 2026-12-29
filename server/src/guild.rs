//! Guilds: groups of people with channels of their own.
//!
//! Which guilds a person is in is stored with their account. People who are not in a guild
//! cannot find out what is in it, or that it exists.

use std::collections::HashSet;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::ReturnDocument};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::{self, User},
    chat,
    error::{Error, Result},
    events::{Event, ServerMsg},
};

#[derive(Serialize, Deserialize)]
struct GuildDoc {
    _id: ObjectId,
    name: String,
    /// Missing for the original guild.
    created_by: Option<ObjectId>,
    created_at: DateTime,
    /// The guild that holds everything from before there were guilds. Invites made on the
    /// command line lead to it.
    #[serde(default)]
    original: bool,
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
}

#[derive(Serialize)]
pub struct Member {
    id: String,
    name: String,
}

impl From<GuildDoc> for Guild {
    fn from(g: GuildDoc) -> Self {
        Self {
            id: g._id.to_hex(),
            name: g.name,
        }
    }
}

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
    Ok(original)
}

fn new_guild(name: &str, created_by: Option<ObjectId>) -> GuildDoc {
    GuildDoc {
        _id: ObjectId::new(),
        name: name.to_owned(),
        created_by,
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

/// Fails for people who are not in the guild, as if it did not exist.
pub async fn open(app: &App, user: &User, id: &str) -> Result<ObjectId> {
    let id = ObjectId::parse_str(id).map_err(|_| MISSING)?;
    if !is_member(&app.db, user.id, id).await? {
        return Err(MISSING);
    }
    Ok(id)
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

pub async fn create(
    State(app): State<App>,
    user: User,
    Json(input): Json<Name>,
) -> Result<(StatusCode, Json<Guild>)> {
    let guild = new_guild(valid_name(&input.name)?, Some(user.id));
    guilds(&app.db).insert_one(&guild).await?;
    chat::add_first_channels(&app.db, guild._id).await?;
    let id = guild._id;
    let guild = Guild::from(guild);
    // Last, so that nobody sees a guild that is only half there.
    add_member(&app, user.id, id, &guild).await?;
    Ok((StatusCode::CREATED, Json(guild)))
}

pub async fn rename(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Name>,
) -> Result<StatusCode> {
    let id = open(&app, &user, &id).await?;
    let guild = guilds(&app.db)
        .find_one_and_update(
            doc! { "_id": id },
            doc! { "$set": { "name": valid_name(&input.name)? } },
        )
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(MISSING)?
        .into();
    app.bus.send(id, &ServerMsg::GuildChanged { guild });
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_members(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<Json<Vec<Member>>> {
    let id = open(&app, &user, &id).await?;
    let found = members(&app.db, id).await?.into_iter().map(|m| Member {
        id: m._id.to_hex(),
        name: m.name,
    });
    Ok(Json(found.collect()))
}

#[derive(Serialize)]
pub struct InviteJson {
    code: String,
}

/// Everyone in a guild can invite others to it, in line with the permissive rules elsewhere.
pub async fn create_invite(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<InviteJson>)> {
    let id = open(&app, &user, &id).await?;
    let code = auth::new_invite(&app.db, Some(user.id), Some(id))
        .await
        .map_err(Error::Internal)?;
    Ok((StatusCode::CREATED, Json(InviteJson { code })))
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
    let guild = guilds(&app.db).find_one(doc! { "_id": id }).await?;
    let guild = Guild::from(guild.ok_or(MISSING)?);
    // Someone who is in already does not use up the invite.
    if !is_member(&app.db, user.id, id).await? {
        let invite = auth::take_invite(&app.db, &input.invite).await?;
        if let Err(e) = add_member(&app, user.id, id, &guild).await {
            auth::return_invite(&app.db, invite).await?;
            return Err(e);
        }
    }
    Ok(Json(guild))
}

async fn add_member(app: &App, user: ObjectId, id: ObjectId, guild: &Guild) -> Result<()> {
    accounts::<MembershipDoc>(&app.db)
        .update_one(doc! { "_id": user }, doc! { "$addToSet": { "guilds": id } })
        .await?;
    app.bus.publish(Event::Joined {
        user,
        id,
        guild: guild.clone(),
    });
    Ok(())
}

pub async fn leave(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = open(&app, &user, &id).await?;
    accounts::<MembershipDoc>(&app.db)
        .update_one(doc! { "_id": user.id }, doc! { "$pull": { "guilds": id } })
        .await?;
    app.bus.publish(Event::Left { user: user.id, id });
    Ok(StatusCode::NO_CONTENT)
}
