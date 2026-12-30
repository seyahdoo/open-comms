//! What people see of each other: their picture, and whether they are there.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::{StatusCode, header},
    response::IntoResponse,
};
use bson::{Binary, doc, oid::ObjectId, spec::BinarySubtype};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tracing::warn;

use crate::{
    App,
    auth::User,
    chat::{channels, parse_id},
    error::{Error, Result},
    events::{ServerMsg, To},
    guild,
    preview::rand_id,
    status::{Quiet, Status},
};

/// The app makes pictures small before it sends them.
const MAX_PICTURE: usize = 60 * 1024;
const MAX_BIO: usize = 300;
/// Someone who has not had the app on screen for this long is away.
const AWAY_AFTER: Duration = Duration::from_secs(5 * 60);
/// Long enough to load the app again, or to change from one network to another.
const GONE_AFTER: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Presence {
    Online,
    Away,
    Offline,
}

#[derive(Clone, Serialize)]
pub struct Person {
    id: String,
    name: String,
    /// Id of the picture.
    picture: Option<String>,
    presence: Presence,
    status: Option<ShownStatus>,
    /// What they say about themselves. May be empty.
    bio: String,
    /// Whether they get no notifications at the moment.
    quiet: bool,
}

#[derive(Clone, Serialize)]
struct ShownStatus {
    emoji: String,
    text: String,
    /// In milliseconds.
    until: Option<i64>,
}

/// The part of an account that this is about.
#[derive(Deserialize)]
struct ProfileDoc {
    _id: ObjectId,
    name: String,
    #[serde(default)]
    picture: Option<ObjectId>,
    #[serde(default)]
    status: Option<Status>,
    #[serde(default)]
    bio: String,
    #[serde(default)]
    quiet: Option<Quiet>,
}

#[derive(Serialize, Deserialize)]
struct PictureDoc {
    /// Random, and new for every picture, so that browsers can keep them for good.
    _id: ObjectId,
    data: Binary,
}

fn profiles(db: &Database) -> Collection<ProfileDoc> {
    db.collection("users")
}

fn pictures(db: &Database) -> Collection<PictureDoc> {
    db.collection("pictures")
}

/// Everyone who sees this user somewhere, including the user.
pub async fn known(db: &Database, user: ObjectId) -> mongodb::error::Result<HashSet<ObjectId>> {
    let acquaintances = guild::acquaintances(db, user).await?.into_iter();
    let mut known: HashSet<ObjectId> = acquaintances
        .filter_map(|m| ObjectId::parse_str(m.id).ok())
        .collect();
    // In group chats, not everyone has to share a guild with everyone else.
    let mut own = channels(db).find(doc! { "members": user }).await?;
    while let Some(channel) = own.try_next().await? {
        known.extend(channel.members);
    }
    known.insert(user);
    Ok(known)
}

async fn load(app: &App, ids: HashSet<ObjectId>) -> mongodb::error::Result<Vec<Person>> {
    let found: Vec<ProfileDoc> = profiles(&app.db)
        .find(doc! { "_id": { "$in": Vec::from_iter(ids) } })
        .projection(doc! { "name": 1, "picture": 1, "status": 1, "bio": 1, "quiet": 1 })
        .await?
        .try_collect()
        .await?;
    let person = |p: ProfileDoc| Person {
        id: p._id.to_hex(),
        name: p.name,
        picture: p.picture.map(|id| id.to_hex()),
        presence: app.presence.of(p._id),
        status: p.status.filter(|s| !s.is_over()).map(|s| ShownStatus {
            emoji: s.emoji().to_owned(),
            text: s.text().to_owned(),
            until: s.until(),
        }),
        bio: p.bio,
        quiet: p.quiet.is_some_and(|quiet| quiet.is_now()),
    };
    Ok(found.into_iter().map(person).collect())
}

pub async fn list(State(app): State<App>, user: User) -> Result<Json<Vec<Person>>> {
    let known = known(&app.db, user.id).await?;
    Ok(Json(load(&app, known).await?))
}

/// Tells everyone who sees this user how they look now.
pub async fn show(app: &App, user: ObjectId) -> mongodb::error::Result<()> {
    let Some(person) = load(app, HashSet::from([user])).await?.pop() else {
        return Ok(());
    };
    let to: Vec<ObjectId> = known(&app.db, user).await?.into_iter().collect();
    app.bus
        .send(To::People(to.into()), &ServerMsg::PersonChanged { person });
    Ok(())
}

#[derive(Deserialize)]
pub struct Bio {
    /// Empty for none.
    text: String,
}

pub async fn set_bio(
    State(app): State<App>,
    user: User,
    Json(input): Json<Bio>,
) -> Result<StatusCode> {
    let text = input.text.trim();
    if text.chars().count() > MAX_BIO || text.chars().any(|c| c.is_control() && c != '\n') {
        return Err(Error::Invalid(
            "What you say about yourself can have up to 300 characters",
        ));
    }
    profiles(&app.db)
        .update_one(doc! { "_id": user.id }, doc! { "$set": { "bio": text } })
        .await?;
    show(&app, user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn set_picture(State(app): State<App>, user: User, data: Bytes) -> Result<StatusCode> {
    if data.len() > MAX_PICTURE {
        return Err(Error::TooLarge("That picture is too large"));
    }
    if !data.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(Error::Invalid("Profile pictures have to be JPEG"));
    }
    let id = ObjectId::from_bytes(rand_id());
    pictures(&app.db)
        .insert_one(PictureDoc {
            _id: id,
            data: Binary {
                subtype: BinarySubtype::Generic,
                bytes: data.to_vec(),
            },
        })
        .await?;
    replace_picture(&app, user.id, Some(id)).await
}

pub async fn remove_picture(State(app): State<App>, user: User) -> Result<StatusCode> {
    replace_picture(&app, user.id, None).await
}

async fn replace_picture(app: &App, user: ObjectId, new: Option<ObjectId>) -> Result<StatusCode> {
    let before = profiles(&app.db)
        .find_one_and_update(doc! { "_id": user }, doc! { "$set": { "picture": new } })
        .await?;
    if let Some(old) = before.and_then(|p| p.picture) {
        pictures(&app.db).delete_one(doc! { "_id": old }).await?;
    }
    show(app, user).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// For an account that is being deleted.
pub async fn forget_picture(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    let found = profiles(db).find_one(doc! { "_id": user }).await?;
    if let Some(id) = found.and_then(|p| p.picture) {
        pictures(db).delete_one(doc! { "_id": id }).await?;
    }
    Ok(())
}

/// Only people who see someone get to know the random id of their picture.
pub async fn picture(
    State(app): State<App>,
    _: User,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    let picture = pictures(&app.db)
        .find_one(doc! { "_id": parse_id(&id)? })
        .await?
        .ok_or(Error::NotFound("That picture does not exist"))?;
    let headers = [
        (header::CONTENT_TYPE, "image/jpeg"),
        (
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        ),
    ];
    Ok((headers, picture.data.bytes))
}

/// Who has the app open. Only kept in memory: after a restart, everyone connects again.
#[derive(Clone, Default)]
pub struct Presences(Arc<Inner>);

#[derive(Default)]
struct Inner {
    people: Mutex<HashMap<ObjectId, Connections>>,
    /// Someone came or went.
    changed: Notify,
}

struct Connections {
    /// WebSockets, and whether their window is on screen.
    open: HashMap<u64, bool>,
    /// When a window was last on screen, or the last connection was closed.
    since: Instant,
    /// What others have been told.
    shown: Presence,
}

impl Connections {
    fn presence(&self, now: Instant) -> Presence {
        let quiet = now.duration_since(self.since);
        if self.open.is_empty() {
            if quiet < GONE_AFTER {
                self.shown
            } else {
                Presence::Offline
            }
        } else if self.open.values().any(|on_screen| *on_screen) || quiet < AWAY_AFTER {
            Presence::Online
        } else {
            Presence::Away
        }
    }
}

impl Presences {
    fn of(&self, user: ObjectId) -> Presence {
        let people = self.0.people.lock().expect("presence lock");
        people.get(&user).map_or(Presence::Offline, |c| c.shown)
    }

    /// A window was opened, or came on screen, or left it.
    pub fn set(&self, user: ObjectId, socket: u64, on_screen: bool) {
        let mut people = self.0.people.lock().expect("presence lock");
        let connections = people.entry(user).or_insert_with(|| Connections {
            open: HashMap::new(),
            since: Instant::now(),
            shown: Presence::Offline,
        });
        let before = connections.open.insert(socket, on_screen);
        if on_screen || before != Some(false) {
            connections.since = Instant::now();
        }
        self.0.changed.notify_one();
    }

    pub fn close(&self, user: ObjectId, socket: u64) {
        let mut people = self.0.people.lock().expect("presence lock");
        if let Some(connections) = people.get_mut(&user) {
            connections.open.remove(&socket);
            if connections.open.is_empty() {
                connections.since = Instant::now();
            }
        }
    }

    /// Whose presence is no longer what others have been told.
    fn take_changes(&self, now: Instant) -> Vec<ObjectId> {
        let mut changed = Vec::new();
        let mut people = self.0.people.lock().expect("presence lock");
        people.retain(|user, connections| {
            let presence = connections.presence(now);
            if presence != connections.shown {
                connections.shown = presence;
                changed.push(*user);
            }
            presence != Presence::Offline
        });
        changed
    }
}

/// Tells people about each other's presence, forever.
pub async fn watch(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = timer.tick() => {}
            _ = app.presence.0.changed.notified() => {}
        }
        for user in app.presence.take_changes(Instant::now()) {
            if let Err(e) = show(&app, user).await {
                warn!("cannot show a presence: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence() {
        let all = Presences::default();
        let user = ObjectId::new();
        let start = Instant::now();
        let after = |seconds| start + Duration::from_secs(seconds);
        assert_eq!(all.of(user), Presence::Offline);

        all.set(user, 1, true);
        assert_eq!(all.take_changes(start), [user]);
        assert_eq!(all.of(user), Presence::Online);
        assert!(all.take_changes(after(3600)).is_empty());

        // Away only after a while, and not when another window is on screen.
        all.set(user, 1, false);
        assert!(all.take_changes(after(200)).is_empty());
        all.set(user, 2, true);
        assert!(all.take_changes(after(400)).is_empty());
        all.close(user, 2);
        assert_eq!(all.take_changes(after(400)), [user]);
        assert_eq!(all.of(user), Presence::Away);

        // Loading the app again does not count as leaving.
        all.close(user, 1);
        assert!(all.take_changes(after(5)).is_empty());
        assert_eq!(all.of(user), Presence::Away);
        assert_eq!(all.take_changes(after(60)), [user]);
        assert_eq!(all.of(user), Presence::Offline);
    }
}
