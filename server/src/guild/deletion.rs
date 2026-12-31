//! Deleting guilds with everything in them, and leaving all of them when an account is deleted.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::Database;

use super::{
    GuildDoc, MembershipDoc, Role, accounts, drop_member, guilds, members, new_guild, of_user,
    open_as,
};
use crate::{
    App,
    auth::{self, Confirmation, User},
    calendar, chat, emoji,
    error::{Error, Result},
    events::Event,
    log,
    sfu::Command,
    sound,
};

/// Deletes a guild for good. Only its owner can, who has to confirm it like other important
/// things.
pub async fn delete(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Confirmation>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Owner).await?;
    auth::confirm(&app, &user, input).await?;
    remove(&app, &guild).await?;
    tracing::info!("{} deleted the guild {}", user.name, guild.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(app: &App, guild: &GuildDoc) -> Result<()> {
    let id = guild._id;
    // From here on it will be gone, if need be after a restart.
    guilds(&app.db)
        .update_one(
            doc! { "_id": id },
            doc! { "$set": { "deleting": true, "original": false } },
        )
        .await?;
    if guild.original {
        // Invites from the command line have to lead somewhere.
        let next = GuildDoc {
            original: true,
            ..new_guild("Open Comms", None)
        };
        guilds(&app.db).insert_one(&next).await?;
        chat::add_first_channels(&app.db, next._id).await?;
    }
    let people = members(&app.db, id).await?;
    let channels = chat::ids_in(&app.db, id).await?;
    leave_all(&app.db, id).await?;
    for person in people {
        let user = person._id;
        app.bus.publish(Event::Left { user, id });
    }
    for channel in channels {
        app.sfu.send(Command::Close {
            channel_id: channel.to_hex(),
        });
    }
    erase(&app.db, guild).await?;
    Ok(())
}

async fn leave_all(db: &Database, id: ObjectId) -> mongodb::error::Result<()> {
    accounts::<MembershipDoc>(db)
        .update_many(doc! { "guilds": id }, doc! { "$pull": { "guilds": id } })
        .await?;
    Ok(())
}

/// Deletes everything that is stored about a guild that nobody is in any more.
async fn erase(db: &Database, guild: &GuildDoc) -> mongodb::error::Result<()> {
    let id = guild._id;
    auth::forget_invites(db, id).await?;
    for channel in chat::ids_in(db, id).await? {
        chat::erase(db, channel).await?;
    }
    calendar::forget_guild(db, id).await?;
    let emoji = guild.emoji.iter().chain(&guild.stickers).map(|e| e.id);
    emoji::forget(db, emoji.chain(guild.icon)).await?;
    sound::forget(db, &guild.sounds).await?;
    log::forget(db, id).await?;
    guilds(db).delete_one(doc! { "_id": id }).await?;
    Ok(())
}

/// Goes on with what was interrupted when the server stopped.
pub async fn finish(db: &Database) -> mongodb::error::Result<()> {
    let left: Vec<GuildDoc> = guilds(db)
        .find(doc! { "deleting": true })
        .await?
        .try_collect()
        .await?;
    for guild in left {
        leave_all(db, guild._id).await?;
        erase(db, &guild).await?;
    }
    Ok(())
}

/// Takes someone out of all guilds, because their account is being deleted. Those that they own
/// and nobody else is in are deleted.
pub async fn leave_everything(app: &App, user: ObjectId) -> Result<()> {
    let ids = of_user(&app.db, user).await?;
    let all: Vec<GuildDoc> = guilds(&app.db)
        .find(doc! { "_id": { "$in": ids } })
        .await?
        .try_collect()
        .await?;
    let owns = |guild: &GuildDoc| guild.role_of(user) == Role::Owner;
    for guild in all.iter().filter(|g| owns(g)) {
        if members(&app.db, guild._id).await?.len() > 1 {
            return Err(Error::Invalid(
                "You own a guild with other people in it. Make someone else its owner or delete it first",
            ));
        }
    }
    for guild in &all {
        if owns(guild) {
            remove(app, guild).await?;
        } else {
            drop_member(app, guild, user).await?;
        }
    }
    // Also in guilds that they had left. There it was kept in case they came back.
    guilds(&app.db)
        .update_many(
            doc! { "silenced": user },
            doc! { "$pull": { "silenced": user } },
        )
        .await?;
    Ok(())
}
