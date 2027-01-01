//! What happens around calls: ringing in conversations, and what moderators can do in guilds.
//! The calls themselves are in `sfu.rs`.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{Document, doc, oid::ObjectId};
use serde::Deserialize;
use tracing::warn;

use crate::{
    App,
    auth::User,
    block,
    chat::{self, Author, ChannelDoc, NewMessage, parse_id},
    error::{Error, Result},
    events::{Ringing, ServerMsg, To},
    guild, log,
    push::{Notification, Ring as RingPush},
    sfu::Command,
    status,
};

const RING_FOR: Duration = Duration::from_secs(45);
/// A caller whose connection fails is back sooner than this, in seconds.
const GONE_AFTER: u32 = 4;

/// Who is being called at the moment, by conversation.
#[derive(Clone, Default)]
pub struct Rings(Arc<Mutex<HashMap<ObjectId, Ring>>>);

struct Ring {
    /// Who is calling.
    name: String,
    /// Those who have neither answered nor declined.
    waiting: HashSet<ObjectId>,
    declined: bool,
}

impl Rings {
    pub fn of(&self, user: ObjectId) -> Vec<Ringing> {
        let rings = self.0.lock().expect("rings lock");
        rings
            .iter()
            .filter(|(_, ring)| ring.waiting.contains(&user))
            .map(|(channel, ring)| Ringing {
                channel_id: channel.to_hex(),
                name: ring.name.clone(),
            })
            .collect()
    }

    /// Returns false when it is ringing there already.
    fn add(&self, channel: ObjectId, ring: Ring) -> bool {
        let mut rings = self.0.lock().expect("rings lock");
        if rings.contains_key(&channel) {
            return false;
        }
        rings.insert(channel, ring);
        true
    }

    /// Returns false when nobody was calling this person there.
    fn stop(&self, channel: ObjectId, person: ObjectId, declined: bool) -> bool {
        let mut rings = self.0.lock().expect("rings lock");
        let Some(ring) = rings.get_mut(&channel) else {
            return false;
        };
        let stopped = ring.waiting.remove(&person);
        ring.declined |= stopped && declined;
        stopped
    }

    fn remove(&self, channel: ObjectId) -> Option<Ring> {
        self.0.lock().expect("rings lock").remove(&channel)
    }
}

/// Calls the others in a conversation, until they answer or the caller gives up.
pub async fn ring(app: App, caller: User, channel: ChannelDoc) {
    let (id, author) = (channel._id, caller.id);
    let name = caller.name.clone();
    match try_ring(&app, caller, &channel).await {
        Ok(true) => {
            let input = NewMessage::text("📞 Missed call".to_owned());
            let author = Author { id: author, name };
            if let Err(e) = chat::create(&app, author, id, ObjectId::new(), input).await {
                warn!("cannot leave a message about a call: {}", e.reason());
            }
        }
        Ok(false) => {}
        Err(e) => warn!("cannot ring: {}", e.reason()),
    }
}

/// Returns whether the call was missed.
async fn try_ring(app: &App, caller: User, channel: &ChannelDoc) -> Result<bool> {
    let channel_id = channel._id.to_hex();
    let mut to: HashSet<ObjectId> = channel.members.iter().copied().collect();
    to.remove(&caller.id);
    status::keep_reachable(&app.db, &mut to).await?;
    block::keep_open_to(&app.db, caller.id, &mut to).await?;
    chat::keep_listening(&app.db, channel._id, &mut to).await?;
    chat::open_for_all(app, channel).await?;

    let ring = Ring {
        name: caller.name.clone(),
        waiting: to.clone(),
        declined: false,
    };
    if !app.rings.add(channel._id, ring) {
        return Ok(false);
    }
    let people: Vec<ObjectId> = to.iter().copied().collect();
    let message = ServerMsg::Ringing(Ringing {
        channel_id: channel_id.clone(),
        name: caller.name.clone(),
    });
    app.bus.send(To::People(people.into()), &message);
    let notification = Notification {
        title: format!("📞 {} is calling", caller.name),
        body: "Open the app to answer".to_owned(),
        channel_id: channel_id.clone(),
        ring: Some(RingPush::Start(caller.name.clone())),
        tag: channel_id.clone(),
        keep: RING_FOR,
    };
    let background = app.clone();
    tokio::spawn(async move {
        let (db, only) = (&background.db, Document::new());
        background.push.send(db, to, only, &notification).await;
    });

    let own_id = caller.id.to_hex();
    let mut answered = false;
    let mut empty = 0;
    for _ in 0..RING_FOR.as_secs() {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let present = app.sfu.participants(&channel_id);
        empty = if present.is_empty() { empty + 1 } else { 0 };
        if empty >= GONE_AFTER {
            break;
        }
        for person in present.iter().filter(|p| p.user_id != own_id) {
            answered = true;
            if let Ok(person) = ObjectId::parse_str(&person.user_id)
                && app.rings.stop(channel._id, person, false)
            {
                show_ended(app, &channel_id, vec![person]);
            }
        }
    }
    let Some(ring) = app.rings.remove(channel._id) else {
        return Ok(false);
    };
    show_ended(app, &channel_id, ring.waiting.into_iter().collect());
    Ok(!answered && !ring.declined)
}

fn show_ended(app: &App, channel_id: &str, people: Vec<ObjectId>) {
    let notification = Notification {
        title: String::new(),
        body: String::new(),
        channel_id: channel_id.to_owned(),
        ring: Some(RingPush::Stop),
        // Not that of the channel, or it could take the place of "Missed call".
        tag: format!("ring{channel_id}"),
        keep: RING_FOR,
    };
    let (background, to) = (app.clone(), people.iter().copied().collect());
    tokio::spawn(async move {
        let (db, only) = (&background.db, doc! { "push.app": true });
        background.push.send(db, to, only, &notification).await;
    });
    let message = ServerMsg::RingingEnded {
        channel_id: channel_id.to_owned(),
    };
    app.bus.send(To::People(people.into()), &message);
}

pub fn decline(app: &App, user: &User, channel_id: String) {
    let Ok(channel) = parse_id(&channel_id) else {
        return;
    };
    if !app.rings.stop(channel, user.id, true) {
        return;
    }
    show_ended(app, &channel_id, vec![user.id]);
    let present = app.sfu.participants(&channel_id).into_iter();
    let present: Vec<ObjectId> = present
        .filter_map(|p| ObjectId::parse_str(p.user_id).ok())
        .collect();
    let message = ServerMsg::CallDeclined {
        channel_id,
        name: user.name.clone(),
    };
    app.bus.send(To::People(present.into()), &message);
}

/// For the notification of the app for phones, which has no WebSocket.
pub async fn decline_ring(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
) -> StatusCode {
    decline(&app, &user, channel);
    StatusCode::NO_CONTENT
}

/// Mutes someone in the calls of a guild. It lasts, also when they join again.
pub async fn silence(
    State(app): State<App>,
    user: User,
    Path((guild, member)): Path<(String, String)>,
) -> Result<StatusCode> {
    set_silenced(&app, &user, &guild, &member, true).await
}

pub async fn unsilence(
    State(app): State<App>,
    user: User,
    Path((guild, member)): Path<(String, String)>,
) -> Result<StatusCode> {
    set_silenced(&app, &user, &guild, &member, false).await
}

async fn set_silenced(
    app: &App,
    user: &User,
    guild: &str,
    member: &str,
    on: bool,
) -> Result<StatusCode> {
    let (guild_id, member) = guild::open_for_calls(app, user, guild, member).await?;
    let changed = guild::set_silenced(&app.db, guild_id, member, on).await?;
    app.sfu.send(Command::Silence {
        guild_id,
        user: member,
        on,
    });
    if changed {
        let name = guild::name_of(&app.db, member).await?;
        let what = if on {
            format!("muted {name} in calls")
        } else {
            format!("let {name} speak in calls again")
        };
        log::note(app, guild_id, user, what).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Takes someone out of the call they are in. Nothing keeps them from joining again.
pub async fn disconnect(
    State(app): State<App>,
    user: User,
    Path((guild, member)): Path<(String, String)>,
) -> Result<StatusCode> {
    let (guild, member) = guild::open_for_calls(&app, &user, &guild, &member).await?;
    remove(&app, &user, guild, member, None)?;
    let name = guild::name_of(&app.db, member).await?;
    let what = format!("disconnected {name} from a call");
    log::note(&app, guild, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Place {
    channel_id: String,
}

/// Moves someone from the call they are in to another voice channel of the guild. Everyone may
/// do that with themselves, on whichever device they are in the call.
pub async fn move_to(
    State(app): State<App>,
    user: User,
    Path((guild, member)): Path<(String, String)>,
    Json(input): Json<Place>,
) -> Result<StatusCode> {
    if member == user.id.to_hex() {
        let guild = parse_id(&guild)?;
        let channel = chat::voice_channel(&app, user.id, &input.channel_id).await?;
        if channel.guild_id != Some(guild) {
            return Err(Error::NotFound("That channel does not exist"));
        }
        remove(&app, &user, guild, user.id, Some(input.channel_id))?;
        return Ok(StatusCode::NO_CONTENT);
    }
    let (guild, member) = guild::open_for_calls(&app, &user, &guild, &member).await?;
    let channel = chat::open_channel(&app, &user, parse_id(&input.channel_id)?).await?;
    if channel.guild_id != Some(guild) {
        return Err(Error::NotFound("That channel does not exist"));
    }
    match chat::voice_channel(&app, member, &input.channel_id).await {
        Ok(_) => remove(&app, &user, guild, member, Some(input.channel_id))?,
        Err(Error::NotFound(_) | Error::Forbidden(_)) => {
            return Err(Error::Forbidden(
                "This person is not allowed to join calls there",
            ));
        }
        Err(e) => return Err(e),
    }
    let name = guild::name_of(&app.db, member).await?;
    let what = format!("moved {name} to the call in {}", channel.name);
    log::note_channel(&app, &channel, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

fn remove(
    app: &App,
    user: &User,
    guild: ObjectId,
    member: ObjectId,
    into: Option<String>,
) -> Result<()> {
    let mut calls = app.sfu.calls_of(member, guild, user.id);
    if calls.is_empty() {
        return Err(Error::NotFound("That person is not in a call"));
    }
    calls.retain(|channel_id| into.as_ref() != Some(channel_id));
    for channel_id in calls {
        app.sfu.send(Command::Remove {
            channel_id,
            user: member,
            into: into.clone(),
            by_self: member == user.id,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everyone_is_called_until_they_answer_or_decline() {
        let [ada, bob, channel] = [(); 3].map(|_| ObjectId::new());
        let rings = Rings::default();
        let ring = || Ring {
            name: "Cem".to_owned(),
            waiting: [ada, bob].into(),
            declined: false,
        };
        assert!(rings.add(channel, ring()));
        assert!(!rings.add(channel, ring()));
        assert_eq!(rings.of(ada).len(), 1);
        assert!(rings.stop(channel, ada, false));
        assert!(rings.of(ada).is_empty());
        // Declining after answering, on another device, changes nothing.
        assert!(!rings.stop(channel, ada, true));
        assert!(rings.stop(channel, bob, true));
        assert!(rings.remove(channel).unwrap().declined);
        assert!(!rings.stop(channel, bob, true));
    }
}
