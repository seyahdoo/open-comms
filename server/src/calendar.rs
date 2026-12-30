//! Events that a guild plans. People say that they are coming, and are reminded in time.
//!
//! An event can be in a voice channel. Then only those who see the channel see the event.

use std::{collections::HashSet, time::Duration};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Collection, Database, IndexModel, options::ReturnDocument};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::{
    App,
    auth::User,
    block,
    chat::{self, ChannelDoc, ChannelKind, parse_id},
    error::{Error, Result},
    events::{ServerMsg, To},
    guild::{self, Permission},
    later, log,
    push::shorten,
};

const MAX_EVENTS: u64 = 100;
const HOUR: i64 = 60 * 60 * 1000;
/// How long an event without an end is shown after its start.
const USUAL_LENGTH: i64 = 2 * HOUR;
/// How long before the start people can be reminded, in minutes.
const MAX_AHEAD: i64 = 7 * 24 * 60;
/// Reminders that are later than this, because the server was off, are of no use any more.
const TOO_LATE: i64 = HOUR;
const MISSING: Error = Error::NotFound("That event does not exist");

#[derive(Clone, Serialize, Deserialize)]
struct EventDoc {
    _id: ObjectId,
    guild_id: ObjectId,
    title: String,
    about: String,
    /// Empty when it is in a channel.
    place: String,
    /// The voice channel that it is in.
    channel_id: Option<ObjectId>,
    starts_at: DateTime,
    /// When it is over, also if nobody has said when that is.
    over_at: DateTime,
    has_end: bool,
    created_by: ObjectId,
    going: Vec<Going>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Going {
    user_id: ObjectId,
    /// How many minutes before the start to remind them. Null for no reminder.
    remind: Option<i64>,
    /// When that is. Null once it is done.
    remind_at: Option<DateTime>,
}

#[derive(Serialize)]
pub struct EventJson {
    id: String,
    guild_id: String,
    title: String,
    about: String,
    place: String,
    channel_id: Option<String>,
    starts_at: i64,
    ends_at: Option<i64>,
    created_by: String,
    /// Who is coming.
    going: Vec<String>,
    /// How many minutes before the start this user is reminded.
    remind: Option<i64>,
}

impl EventJson {
    fn new(event: EventDoc, user: ObjectId) -> Self {
        let own = event.going.iter().find(|g| g.user_id == user);
        Self {
            remind: own.and_then(|g| g.remind),
            id: event._id.to_hex(),
            guild_id: event.guild_id.to_hex(),
            title: event.title,
            about: event.about,
            place: event.place,
            channel_id: event.channel_id.map(|id| id.to_hex()),
            starts_at: event.starts_at.timestamp_millis(),
            ends_at: event.has_end.then(|| event.over_at.timestamp_millis()),
            created_by: event.created_by.to_hex(),
            going: event.going.iter().map(|g| g.user_id.to_hex()).collect(),
        }
    }
}

fn events(db: &Database) -> Collection<EventDoc> {
    db.collection("events")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    for keys in [
        doc! { "guild_id": 1, "over_at": 1 },
        doc! { "going.remind_at": 1 },
        doc! { "channel_id": 1 },
    ] {
        events(db)
            .create_index(IndexModel::builder().keys(keys).build())
            .await?;
    }
    Ok(())
}

/// Everything that is not over, in the guilds of this user, what is next first.
pub async fn list(State(app): State<App>, user: User) -> Result<Json<Vec<EventJson>>> {
    let guilds = guild::of_user(&app.db, user.id).await?;
    let visible: HashSet<ObjectId> = chat::visible(&app.db, user.id)
        .await?
        .into_iter()
        .map(|c| c._id)
        .collect();
    let found: Vec<EventDoc> = events(&app.db)
        .find(doc! { "guild_id": { "$in": guilds }, "over_at": { "$gt": DateTime::now() } })
        .sort(doc! { "starts_at": 1, "_id": 1 })
        .await?
        .try_collect()
        .await?;
    let seen = found
        .into_iter()
        .filter(|e| e.channel_id.is_none_or(|id| visible.contains(&id)));
    Ok(Json(seen.map(|e| EventJson::new(e, user.id)).collect()))
}

/// Makes the apps of everyone in the guild load the list again, in which each only finds what
/// they can see.
fn show(app: &App, guild: ObjectId) {
    let message = ServerMsg::EventsChanged {
        guild_id: guild.to_hex(),
    };
    app.bus.send(To::Guild(guild), &message);
}

#[derive(Deserialize)]
pub struct NewEvent {
    title: String,
    #[serde(default)]
    about: String,
    #[serde(default)]
    place: String,
    /// A voice channel of the guild.
    channel_id: Option<String>,
    starts_at: i64,
    ends_at: Option<i64>,
}

fn text(text: &str, limit: usize, lines: bool, problem: &'static str) -> Result<String> {
    let text = text.trim();
    let control = |c: char| c.is_control() && !(lines && c == '\n');
    if text.chars().count() > limit || text.chars().any(control) {
        return Err(Error::Invalid(problem));
    }
    Ok(text.to_owned())
}

impl NewEvent {
    /// What to store of it, for a new event as well as for a change.
    async fn check(&self, app: &App, user: &User, guild: ObjectId) -> Result<Document> {
        let title = text(
            &self.title,
            100,
            false,
            "A title can have up to 100 characters",
        )?;
        if title.is_empty() {
            return Err(Error::Invalid("Give the event a title"));
        }
        let mut place = text(
            &self.place,
            100,
            false,
            "A place can have up to 100 characters",
        )?;
        let about = text(
            &self.about,
            1000,
            true,
            "The description can have up to 1000 characters",
        )?;
        let mut channel_id = None;
        if let Some(id) = &self.channel_id {
            let channel = chat::open_channel(app, user, parse_id(id)?).await?;
            if channel.guild_id != Some(guild) || channel.kind != ChannelKind::Voice {
                return Err(Error::Invalid("Choose a voice channel of this guild"));
            }
            channel_id = Some(channel._id);
            place.clear();
        }
        let starts_at = later::time(self.starts_at)?;
        let over_at = match self.ends_at {
            Some(end) => DateTime::from_millis(end),
            None => DateTime::from_millis(self.starts_at.saturating_add(USUAL_LENGTH)),
        };
        let length = over_at
            .timestamp_millis()
            .saturating_sub(starts_at.timestamp_millis());
        if !(1..=31 * 24 * HOUR).contains(&length) {
            return Err(Error::Invalid(
                "The end has to be after the start, within a month",
            ));
        }
        if over_at <= DateTime::now() {
            return Err(Error::Invalid("That time has passed"));
        }
        Ok(doc! {
            "title": title,
            "about": about,
            "place": place,
            "channel_id": channel_id,
            "starts_at": starts_at,
            "over_at": over_at,
            "has_end": self.ends_at.is_some(),
        })
    }
}

/// Plans an event. Everyone who may write in the guild can.
pub async fn create(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    Json(input): Json<NewEvent>,
) -> Result<(StatusCode, Json<EventJson>)> {
    let guild = guild::open_for_events(&app, &user, &guild).await?;
    let coming = doc! { "guild_id": guild, "over_at": { "$gt": DateTime::now() } };
    if events(&app.db).count_documents(coming).await? >= MAX_EVENTS {
        return Err(Error::TooMany("This guild has planned too many events"));
    }
    let mut new = input.check(&app, &user, guild).await?;
    new.insert("_id", ObjectId::new());
    new.insert("guild_id", guild);
    new.insert("created_by", user.id);
    new.insert("going", Vec::<Document>::new());
    let event: EventDoc =
        bson::deserialize_from_document(new).map_err(|e| Error::Internal(e.into()))?;
    events(&app.db).insert_one(&event).await?;
    show(&app, guild);
    Ok((StatusCode::CREATED, Json(EventJson::new(event, user.id))))
}

/// Finds an event, provided the user can see it.
async fn open(app: &App, user: &User, id: &str) -> Result<EventDoc> {
    let id = ObjectId::parse_str(id).map_err(|_| MISSING)?;
    let event = events(&app.db).find_one(doc! { "_id": id }).await?;
    let event = event.ok_or(MISSING)?;
    if !can_see(app, user.id, &event).await? {
        return Err(MISSING);
    }
    Ok(event)
}

async fn can_see(app: &App, user: ObjectId, event: &EventDoc) -> Result<bool> {
    let Some(channel) = event.channel_id else {
        return guild::is_member(&app.db, user, event.guild_id).await;
    };
    match chat::open_channel_as(app, user, channel).await {
        Ok(_) => Ok(true),
        Err(Error::NotFound(_)) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Finds an event that the user may change: their own, or any if they manage the guild.
async fn open_to_change(app: &App, user: &User, id: &str) -> Result<EventDoc> {
    let event = open(app, user, id).await?;
    guild::check_active(&app.db, event.guild_id, user.id).await?;
    let what = Permission::ManageGuild;
    if event.created_by != user.id
        && !guild::allows(&app.db, event.guild_id, &[], &[user.id], what).await?
    {
        return Err(Error::Forbidden(
            "Only whoever planned this event and those who manage the guild can change it",
        ));
    }
    Ok(event)
}

pub async fn update(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<NewEvent>,
) -> Result<StatusCode> {
    let before = open_to_change(&app, &user, &id).await?;
    let set = input.check(&app, &user, before.guild_id).await?;
    let after = events(&app.db)
        .find_one_and_update(doc! { "_id": before._id }, doc! { "$set": set })
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(MISSING)?;
    show(&app, after.guild_id);
    if after.starts_at != before.starts_at {
        for person in &after.going {
            set_reminder(&app, &after, person.user_id, person.remind).await?;
        }
        tell_all(&app, &user, &after, "has a new time").await?;
    }
    note(&app, &user, &before, "changed").await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn cancel(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let event = open_to_change(&app, &user, &id).await?;
    let gone = events(&app.db)
        .delete_one(doc! { "_id": event._id })
        .await?;
    if gone.deleted_count > 0 {
        show(&app, event.guild_id);
        if event.over_at > DateTime::now() {
            tell_all(&app, &user, &event, "was cancelled").await?;
            note(&app, &user, &event, "cancelled").await?;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Coming {
    remind: Option<i64>,
}

/// Says that the user is coming, or changes when to remind them.
pub async fn go(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Coming>,
) -> Result<StatusCode> {
    if input.remind.is_some_and(|m| !(0..=MAX_AHEAD).contains(&m)) {
        return Err(Error::Invalid(
            "Choose a reminder within a week before the start",
        ));
    }
    let event = open(&app, &user, &id).await?;
    guild::check_active(&app.db, event.guild_id, user.id).await?;
    let new = doc! { "user_id": user.id, "remind": null, "remind_at": null };
    events(&app.db)
        .update_one(
            doc! { "_id": event._id, "going.user_id": { "$ne": user.id } },
            doc! { "$push": { "going": new } },
        )
        .await?;
    set_reminder(&app, &event, user.id, input.remind).await?;
    show(&app, event.guild_id);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn stay_away(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let event = open(&app, &user, &id).await?;
    events(&app.db)
        .update_one(
            doc! { "_id": event._id },
            doc! { "$pull": { "going": { "user_id": user.id } } },
        )
        .await?;
    show(&app, event.guild_id);
    Ok(StatusCode::NO_CONTENT)
}

/// When to remind someone. Not if that moment has passed already.
fn reminder_time(starts_at: DateTime, remind: Option<i64>, now: DateTime) -> Option<DateTime> {
    let at = starts_at.timestamp_millis() - remind? * 60 * 1000;
    let at = DateTime::from_millis(at);
    (at > now).then_some(at)
}

async fn set_reminder(
    app: &App,
    event: &EventDoc,
    user: ObjectId,
    remind: Option<i64>,
) -> Result<()> {
    let at = reminder_time(event.starts_at, remind, DateTime::now());
    events(&app.db)
        .update_one(
            // Not if the event was moved in the meantime, which sets the reminders itself.
            doc! { "_id": event._id, "starts_at": event.starts_at, "going.user_id": user },
            doc! { "$set": { "going.$.remind": remind, "going.$.remind_at": at } },
        )
        .await?;
    Ok(())
}

/// Tells everyone who is coming, except for whoever did it and those who have blocked them.
async fn tell_all(app: &App, by: &User, event: &EventDoc, what: &str) -> Result<()> {
    let mut to: HashSet<ObjectId> = event.going.iter().map(|g| g.user_id).collect();
    to.remove(&by.id);
    block::keep_open_to(&app.db, by.id, &mut to).await?;
    let title = format!("{} {what}", event.title);
    for person in to {
        tell(app, event, person, &title).await?;
    }
    Ok(())
}

/// Writes to the log of the guild what someone did to an event that another person planned.
async fn note(app: &App, by: &User, event: &EventDoc, what: &str) -> Result<()> {
    if event.created_by == by.id {
        return Ok(());
    }
    let what = format!("{what} the event {}", event.title);
    match event.channel_id {
        Some(channel) => {
            let channel = chat::open_channel(app, by, channel).await?;
            log::note_channel(app, &channel, by, what).await;
        }
        None => log::note(app, event.guild_id, by, what).await,
    }
    Ok(())
}

/// Tells one person about an event, unless they can no longer see it.
async fn tell(app: &App, event: &EventDoc, user: ObjectId, title: &str) -> Result<()> {
    if !can_see(app, user, event).await? {
        return Ok(());
    }
    later::changed(app, user, Some(title.to_owned()));
    // A click on the notification leads into the guild.
    let channel = match event.channel_id {
        Some(channel) => Some(channel),
        None => {
            let seen = chat::visible(&app.db, user).await?;
            let mut own = seen.iter().filter(|c| c.guild_id == Some(event.guild_id));
            own.next().map(|c| c._id)
        }
    };
    if let Some(channel) = channel {
        let body = shorten(event.about.clone());
        later::push(app, user, channel, title.to_owned(), body, event._id);
    }
    Ok(())
}

/// Reminds people of events, forever.
pub async fn watch(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    loop {
        timer.tick().await;
        if let Err(e) = remind(&app).await {
            warn!("cannot remind of events: {e:?}");
        }
    }
}

async fn remind(app: &App) -> Result<()> {
    loop {
        let now = DateTime::now();
        // The person is ticked off first, so that nobody is reminded over and over.
        let Some(event) = events(&app.db)
            .find_one_and_update(
                doc! { "going.remind_at": { "$lte": now } },
                doc! { "$set": { "going.$[due].remind_at": null } },
            )
            .array_filters([doc! { "due.remind_at": { "$lte": now } }])
            .await?
        else {
            return Ok(());
        };
        if now.timestamp_millis() - event.starts_at.timestamp_millis() > TOO_LATE {
            continue;
        }
        // This is how it was before, so it tells who was due.
        let due = |g: &&Going| g.remind_at.is_some_and(|at| at <= now);
        for person in event.going.iter().filter(due) {
            let title = format!("{} {}", event.title, starts(event.starts_at, now));
            if let Err(e) = tell(app, &event, person.user_id, &title).await {
                warn!("cannot remind someone of an event: {e:?}");
            }
        }
    }
}

/// Without a time of day, because the server does not know where people are.
fn starts(at: DateTime, now: DateTime) -> String {
    let minutes = (at.timestamp_millis() - now.timestamp_millis() + 30_000).div_euclid(60_000);
    let (n, unit) = match minutes {
        ..=0 => return "starts now".to_owned(),
        1..=90 => (minutes, "minute"),
        91..=2160 => ((minutes + 30) / 60, "hour"),
        _ => ((minutes + 720) / 1440, "day"),
    };
    let plural = if n == 1 { "" } else { "s" };
    format!("starts in {n} {unit}{plural}")
}

/// Events in a channel that is being deleted keep its name as their place. Until now only those
/// who saw the channel knew of them, so if that was not everyone, they go with it.
pub async fn forget_channel(app: &App, channel: &ChannelDoc) -> mongodb::error::Result<()> {
    let own = doc! { "channel_id": channel._id };
    if channel.private {
        events(&app.db).delete_many(own).await?;
    } else {
        let change = doc! { "$set": { "channel_id": null, "place": &channel.name } };
        events(&app.db).update_many(own, change).await?;
    }
    if let Some(guild) = channel.guild_id {
        show(app, guild);
    }
    Ok(())
}

/// For someone who leaves a guild: they are not coming any more.
pub async fn forget_person(
    app: &App,
    guild: ObjectId,
    person: ObjectId,
) -> mongodb::error::Result<()> {
    let changed = events(&app.db)
        .update_many(
            doc! { "guild_id": guild, "going.user_id": person },
            doc! { "$pull": { "going": { "user_id": person } } },
        )
        .await?;
    if changed.modified_count > 0 {
        show(app, guild);
    }
    Ok(())
}

/// For a guild that is being deleted.
pub async fn forget_guild(db: &Database, guild: ObjectId) -> mongodb::error::Result<()> {
    events(db).delete_many(doc! { "guild_id": guild }).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reminders_say_how_long_it_is() {
        let at = |minutes: i64| {
            let now = DateTime::from_millis(1_700_000_000_000);
            starts(
                DateTime::from_millis(now.timestamp_millis() + minutes * 60_000 - 4000),
                now,
            )
        };
        assert_eq!(at(0), "starts now");
        assert_eq!(at(1), "starts in 1 minute");
        assert_eq!(at(15), "starts in 15 minutes");
        assert_eq!(at(60), "starts in 60 minutes");
        assert_eq!(at(24 * 60), "starts in 24 hours");
        assert_eq!(at(7 * 24 * 60), "starts in 7 days");
    }

    #[test]
    fn reminders_are_never_in_the_past() {
        let at = |minutes: i64| DateTime::from_millis(minutes * 60_000);
        assert_eq!(reminder_time(at(100), Some(15), at(80)), Some(at(85)));
        assert_eq!(reminder_time(at(100), Some(15), at(85)), None);
        assert_eq!(reminder_time(at(100), None, at(80)), None);
    }
}
