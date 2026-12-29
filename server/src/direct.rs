//! Conversations outside of guilds, between two people or in a small group.
//!
//! They are stored as channels without a guild, so messages work the same everywhere. People
//! can start one with anyone who is in a guild with them.

use std::collections::HashSet;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, doc, oid::ObjectId};
use mongodb::{Database, options::ReturnDocument};
use serde::Deserialize;

use crate::{
    App,
    auth::User,
    chat::{self, Channel, ChannelDoc, ChannelKind, channels, open_channel, parse_id},
    error::{Error, Result, is_duplicate},
    events::{ServerMsg, To},
    guild::{self, Member},
    sfu::Command,
};

const MAX_PEOPLE: usize = 10;
const TOO_MANY: Error = Error::Invalid("A group chat can have up to 10 people");

/// Everyone the user can write to.
pub async fn list_people(State(app): State<App>, user: User) -> Result<Json<Vec<Member>>> {
    Ok(Json(guild::acquaintances(&app.db, user.id).await?))
}

#[derive(Deserialize)]
pub struct People {
    /// Ids of others.
    people: Vec<String>,
}

impl People {
    /// Checks that all of them are among the people that the user can choose from.
    fn check(self, known: &[Member]) -> Result<Vec<ObjectId>> {
        let mut ids = Vec::new();
        for id in self.people {
            if !known.iter().any(|m| m.id == id) {
                return Err(Error::NotFound("You are in no guild with that person"));
            }
            let id = parse_id(&id)?;
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.is_empty() {
            return Err(Error::Invalid("Choose someone first"));
        }
        Ok(ids)
    }
}

/// Opens the conversation with one other person, which exists only once, or starts a new one
/// with several.
pub async fn open(
    State(app): State<App>,
    user: User,
    Json(input): Json<People>,
) -> Result<Json<Channel>> {
    let mut members = input.check(&guild::acquaintances(&app.db, user.id).await?)?;
    if members.len() >= MAX_PEOPLE {
        return Err(TOO_MANY);
    }
    let direct = members.len() == 1;
    members.insert(0, user.id);
    let id = ObjectId::new();
    let new = ChannelDoc {
        _id: id,
        guild_id: None,
        name: String::new(),
        name_key: if direct {
            direct_key(&members)
        } else {
            id.to_hex()
        },
        kind: if direct {
            ChannelKind::Direct
        } else {
            ChannelKind::Group
        },
        private: false,
        topic: String::new(),
        rules: Vec::new(),
        members,
        opened_by: vec![user.id],
        last_message: None,
        created_at: DateTime::now(),
    };
    let channel = match channels(&app.db).insert_one(&new).await {
        Ok(_) => new,
        Err(e) if direct && is_duplicate(&e) => channels(&app.db)
            .find_one_and_update(
                doc! { "guild_id": null, "kind": "direct", "name_key": &new.name_key },
                doc! { "$addToSet": { "opened_by": user.id } },
            )
            .return_document(ReturnDocument::After)
            .await?
            .ok_or(Error::NotFound("That conversation does not exist"))?,
        Err(e) => return Err(e.into()),
    };
    // The other person hears of a direct conversation with the first message in it.
    let to = if direct {
        To::person(user.id)
    } else {
        channel.audience()
    };
    let channel = Channel::load(&app.db, &channel).await?;
    let message = ServerMsg::ChannelCreated {
        channel: channel.clone(),
    };
    app.bus.send(to, &message);
    Ok(Json(channel))
}

/// The same for both people, so that they cannot end up with two conversations.
fn direct_key(members: &[ObjectId]) -> String {
    let mut ids: Vec<String> = members.iter().map(|id| id.to_hex()).collect();
    ids.sort_unstable();
    ids.join("-")
}

/// Two people can write to each other for as long as they are in a guild together.
pub async fn check_can_write(app: &App, channel: &ChannelDoc) -> Result<()> {
    if let [one, other] = channel.members[..] {
        let guilds = guild::of_user(&app.db, one).await?;
        let others = guild::of_user(&app.db, other).await?;
        if guilds.iter().any(|id| others.contains(id)) {
            return Ok(());
        }
    }
    Err(Error::Forbidden(
        "You are no longer in a guild with this person",
    ))
}

const FOR_EVERYONE: Error = Error::Invalid("Everyone in the guild can see this channel");

/// Adds people to a group chat or a private channel.
pub async fn add_people(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<People>,
) -> Result<StatusCode> {
    let channel = chat::managed_channel(&app, &user, &id).await?;
    let known = match channel.guild_id {
        Some(_) if !channel.private => return Err(FOR_EVERYONE),
        Some(guild) => guild::others(&app, &user, guild).await?,
        None => guild::acquaintances(&app.db, user.id).await?,
    };
    let mut new = input.check(&known)?;
    new.retain(|id| !channel.members.contains(id));
    if channel.guild_id.is_none() && channel.members.len() + new.len() > MAX_PEOPLE {
        return Err(TOO_MANY);
    }
    // The filter keeps two people who add others at the same moment within the limit.
    let changed = channels(&app.db)
        .find_one_and_update(
            doc! { "_id": channel._id, "members": &channel.members },
            doc! { "$push": { "members": { "$each": new } } },
        )
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(Error::Conflict("Someone else changed the group. Try again"))?;
    // A call in there goes on, and shows up for the new people too.
    app.sfu.send(Command::SetAudience {
        channel_id: id,
        to: changed.audience(),
    });
    chat::show_changed(&app, &changed).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Takes someone else out of a private channel.
pub async fn remove_person(
    State(app): State<App>,
    user: User,
    Path((id, person)): Path<(String, String)>,
) -> Result<StatusCode> {
    let channel = chat::managed_channel(&app, &user, &id).await?;
    if !channel.private {
        return Err(Error::Invalid(
            "People can only be removed from private channels",
        ));
    }
    let person = parse_id(&person)?;
    if person == user.id || !channel.members.contains(&person) {
        return Err(Error::NotFound("That person is not in this channel"));
    }
    chat::drop_person(&app, channel._id, person).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Leaves a group chat or a private channel. When the last person does, it is deleted.
pub async fn leave(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let channel = open_channel(&app, &user, parse_id(&id)?).await?;
    match channel.kind {
        ChannelKind::Direct => return Err(Error::Invalid("This is not a group chat")),
        ChannelKind::Text | ChannelKind::Voice if !channel.private => return Err(FOR_EVERYONE),
        _ => {}
    }
    let left = chat::drop_person(&app, channel._id, user.id).await?;
    if left.is_some_and(|left| left.members.is_empty()) {
        chat::erase(&app.db, channel._id).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Where a message was written, for the title of a notification, and who should know.
pub async fn audience(
    db: &Database,
    channel: &ChannelDoc,
) -> mongodb::error::Result<(String, HashSet<ObjectId>)> {
    let to: HashSet<ObjectId> = channel.members.iter().copied().collect();
    let place = if channel.kind == ChannelKind::Direct {
        String::new()
    } else if channel.name.is_empty() {
        let mut names: Vec<String> = guild::names(db, to.clone()).await?.into_values().collect();
        names.sort_unstable();
        format!(" · {}", names.join(", "))
    } else {
        format!(" · {}", channel.name)
    };
    Ok((place, to))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_people_share_one_key() {
        let (a, b) = (ObjectId::new(), ObjectId::new());
        assert_eq!(direct_key(&[a, b]), direct_key(&[b, a]));
        assert_ne!(direct_key(&[a, b]), direct_key(&[a, ObjectId::new()]));
    }
}
