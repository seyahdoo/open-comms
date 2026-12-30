//! The devices that an account is signed in on, which are its login sessions.

use std::time::Duration;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, doc};
use futures_util::TryStreamExt;
use mongodb::Database;
use serde::Serialize;

use crate::{
    App,
    auth::{Revoked, User, sessions},
    error::{Error, Result},
};

/// How exact the time is at which a device was last used. Saves writing it with every request.
pub const SEEN_EVERY: Duration = Duration::from_secs(5 * 60);

#[derive(Serialize)]
pub struct Device {
    id: String,
    /// Whether this is the one that asks.
    current: bool,
    /// How the browser describes itself. Missing until the device is used again, if it signed
    /// in before there was this list. The same goes for the times, in milliseconds.
    browser: Option<String>,
    signed_in_at: Option<i64>,
    seen_at: Option<i64>,
}

/// The one that asks comes first, then those that were used last.
pub async fn list(State(app): State<App>, user: User) -> Result<Json<Vec<Device>>> {
    let mut devices: Vec<Device> = sessions(&app.db)
        .find(doc! { "user_id": user.id, "expires_at": { "$gt": DateTime::now() } })
        .await?
        .map_ok(|s| Device {
            current: s._id == user.session(),
            id: s._id,
            browser: s.browser,
            signed_in_at: s.created_at.map(DateTime::timestamp_millis),
            seen_at: s.seen_at.map(DateTime::timestamp_millis),
        })
        .try_collect()
        .await?;
    devices.sort_by_key(|d| std::cmp::Reverse((d.current, d.seen_at)));
    Ok(Json(devices))
}

pub async fn sign_out(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let gone = sessions(&app.db)
        .delete_one(doc! { "_id": &id, "user_id": user.id })
        .await?;
    if gone.deleted_count == 0 {
        return Err(Error::NotFound("That device is already signed out"));
    }
    app.revoke(Revoked::one(user.id, id));
    Ok(StatusCode::NO_CONTENT)
}

pub async fn sign_out_others(State(app): State<App>, user: User) -> Result<StatusCode> {
    sessions(&app.db)
        .delete_many(doc! { "user_id": user.id, "_id": { "$ne": user.session() } })
        .await?;
    app.revoke(Revoked::others(&user));
    Ok(StatusCode::NO_CONTENT)
}

/// Notes that a device is in use. Returns false when it is no longer signed in.
pub async fn seen(db: &Database, session: &str) -> mongodb::error::Result<bool> {
    let now = DateTime::now();
    let found = sessions(db)
        .update_one(
            doc! { "_id": session, "expires_at": { "$gt": now } },
            doc! { "$set": { "seen_at": now } },
        )
        .await?;
    Ok(found.matched_count == 1)
}
