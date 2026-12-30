//! Deleting an account.
//!
//! What the person wrote stays, because others answered it, but without their name. So does an
//! empty account, which stands for them in conversations with others.

use axum::{Json, extract::State, response::Response};
use bson::doc;

use crate::{
    App,
    auth::{self, Confirmation, Revoked, User, random_hex, sessions, users},
    block, chat,
    error::{Error, Result},
    files, guild, later, profile, recovery,
};

/// Nobody can choose this name, because it has a space in it.
const GONE: &str = "Deleted user";

pub async fn delete(
    State(app): State<App>,
    user: User,
    Json(input): Json<Confirmation>,
) -> Result<Response> {
    let db = &app.db;
    auth::confirm(&app, &user, input).await?;
    if recovery::runs_server(db, user.id).await? {
        return Err(Error::Invalid(
            "You run this server. Someone else has to take that over first",
        ));
    }
    // Everything up to the account itself can be done again if it fails half way.
    guild::deletion::leave_everything(&app, user.id).await?;
    auth::cancel_invites_by(db, user.id).await?;
    let conversations = chat::leave_conversations(&app, user.id).await?;
    chat::forget_author(db, user.id, &user.name, GONE).await?;
    later::forget_person(db, user.id).await?;
    files::forget_waiting(db, user.id).await?;
    block::forget(db, user.id).await?;
    recovery::cancel_resets(db, user.id).await?;
    profile::forget_picture(db, user.id).await?;

    let password = random_hex::<32>().map_err(Error::Internal)?;
    let empty = doc! {
        "$set": {
            "name": GONE,
            "name_key": format!("deleted {}", user.id.to_hex()),
            "password": auth::hash_password(&app, password).await?,
            "guilds": [],
            "recovery_codes": [],
        },
        "$unset": {
            "second_factor": "", "new_second_factor": "", "picture": "", "status": "", "bio": "",
            "quiet": "", "blocked": "",
        },
    };
    users(db).update_one(doc! { "_id": user.id }, empty).await?;
    sessions(db)
        .delete_many(doc! { "user_id": user.id })
        .await?;
    app.revoke(Revoked::all(user.id));
    for channel in conversations {
        chat::show_changed(&app, &channel).await?;
    }
    profile::show(&app, user.id).await?;
    tracing::info!("{} deleted their account", user.name);
    Ok(auth::without_cookie())
}
