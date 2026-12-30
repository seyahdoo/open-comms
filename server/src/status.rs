//! What people say about themselves: a short status, and when they do not want to be disturbed.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use axum::{Json, extract::State, http::StatusCode};
use bson::{DateTime, doc, oid::ObjectId};
use chrono::{TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use futures_util::TryStreamExt;
use mongodb::{Collection, Database};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::{
    App,
    auth::User,
    chat::is_emoji,
    error::{Error, Result},
    profile,
};

const MAX_TEXT: usize = 80;
const MAX_AHEAD: Duration = Duration::from_secs(366 * 24 * 60 * 60);
const MINUTES_PER_DAY: u32 = 24 * 60;

#[derive(Clone, Serialize, Deserialize)]
pub struct Status {
    emoji: String,
    text: String,
    /// When it goes away by itself.
    until: Option<DateTime>,
}

/// When someone gets no notifications. The app itself stays the same.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Quiet {
    /// Paused by hand until this moment.
    #[serde(default)]
    until: Option<DateTime>,
    /// Every day.
    #[serde(default)]
    hours: Option<Hours>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Hours {
    /// In minutes since midnight. When the end is before the start, it is on the next day.
    from: u32,
    to: u32,
    /// Such as `Europe/Istanbul`. The offset would change with summer time.
    zone: String,
}

impl Status {
    pub fn is_over(&self) -> bool {
        self.until.is_some_and(|until| until <= DateTime::now())
    }

    pub fn emoji(&self) -> &str {
        &self.emoji
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn until(&self) -> Option<i64> {
        self.until.map(DateTime::timestamp_millis)
    }
}

impl Quiet {
    pub fn is_now(&self) -> bool {
        self.is_at(DateTime::now())
    }

    fn is_at(&self, now: DateTime) -> bool {
        self.until.is_some_and(|until| now < until)
            || self.hours.as_ref().is_some_and(|hours| hours.include(now))
    }
}

impl Hours {
    fn include(&self, now: DateTime) -> bool {
        let Ok(zone) = self.zone.parse::<Tz>() else {
            return false;
        };
        let Some(now) = Utc.timestamp_millis_opt(now.timestamp_millis()).single() else {
            return false;
        };
        let now = now.with_timezone(&zone);
        let minute = now.hour() * 60 + now.minute();
        if self.from < self.to {
            (self.from..self.to).contains(&minute)
        } else {
            minute >= self.from || minute < self.to
        }
    }
}

/// The part of an account that this is about.
#[derive(Deserialize)]
struct StatusDoc {
    _id: ObjectId,
    #[serde(default)]
    quiet: Option<Quiet>,
}

fn people(db: &Database) -> Collection<StatusDoc> {
    db.collection("users")
}

fn time(millis: i64) -> Result<DateTime> {
    let at = DateTime::from_millis(millis);
    let latest = DateTime::from_system_time(std::time::SystemTime::now() + MAX_AHEAD);
    if at <= DateTime::now() || at > latest {
        return Err(Error::Invalid("Choose a time within the next year"));
    }
    Ok(at)
}

#[derive(Deserialize)]
pub struct NewStatus {
    emoji: String,
    text: String,
    until: Option<i64>,
}

pub async fn set(
    State(app): State<App>,
    user: User,
    Json(input): Json<NewStatus>,
) -> Result<StatusCode> {
    if !is_emoji(&input.emoji) {
        return Err(Error::Invalid("That is not an emoji"));
    }
    let text = input.text.trim();
    if !(1..=MAX_TEXT).contains(&text.chars().count()) || text.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a status of 1 to 80 characters"));
    }
    let status = Status {
        emoji: input.emoji,
        text: text.to_owned(),
        until: input.until.map(time).transpose()?,
    };
    let status = bson::serialize_to_bson(&status).map_err(|e| Error::Internal(e.into()))?;
    let update = doc! { "$set": { "status": status } };
    people(&app.db)
        .update_one(doc! { "_id": user.id }, update)
        .await?;
    profile::show(&app, user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn clear(State(app): State<App>, user: User) -> Result<StatusCode> {
    let update = doc! { "$unset": { "status": "" } };
    people(&app.db)
        .update_one(doc! { "_id": user.id }, update)
        .await?;
    profile::show(&app, user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The same as `Quiet`, as the app has it.
#[derive(Serialize, Deserialize)]
pub struct QuietTimes {
    /// In milliseconds. Null once it has passed.
    until: Option<i64>,
    hours: Option<Hours>,
}

pub async fn quiet(State(app): State<App>, user: User) -> Result<Json<QuietTimes>> {
    let found = people(&app.db).find_one(doc! { "_id": user.id }).await?;
    let quiet = found.and_then(|p| p.quiet).unwrap_or_default();
    let until = quiet.until.filter(|until| *until > DateTime::now());
    Ok(Json(QuietTimes {
        until: until.map(DateTime::timestamp_millis),
        hours: quiet.hours,
    }))
}

pub async fn set_quiet(
    State(app): State<App>,
    user: User,
    Json(input): Json<QuietTimes>,
) -> Result<StatusCode> {
    if let Some(hours) = &input.hours {
        let day = 0..MINUTES_PER_DAY;
        if !day.contains(&hours.from) || !day.contains(&hours.to) || hours.from == hours.to {
            return Err(Error::Invalid("Choose two different times"));
        }
        if hours.zone.parse::<Tz>().is_err() {
            return Err(Error::Invalid("The server does not know your time zone"));
        }
    }
    let now = DateTime::now().timestamp_millis();
    // The app may send back a pause that has just ended.
    let until = input.until.filter(|at| *at > now);
    let quiet = Quiet {
        until: until.map(time).transpose()?,
        hours: input.hours,
    };
    let quiet = bson::serialize_to_bson(&quiet).map_err(|e| Error::Internal(e.into()))?;
    let update = doc! { "$set": { "quiet": quiet } };
    people(&app.db)
        .update_one(doc! { "_id": user.id }, update)
        .await?;
    profile::show(&app, user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Leaves only those who can be disturbed at this moment.
pub async fn keep_reachable(
    db: &Database,
    to: &mut HashSet<ObjectId>,
) -> mongodb::error::Result<()> {
    let ids: Vec<ObjectId> = to.iter().copied().collect();
    let mut found = people(db)
        .find(doc! { "_id": { "$in": ids }, "quiet": { "$exists": true } })
        .projection(doc! { "quiet": 1 })
        .await?;
    while let Some(person) = found.try_next().await? {
        if person.quiet.is_some_and(|quiet| quiet.is_now()) {
            to.remove(&person._id);
        }
    }
    Ok(())
}

/// Shows when a status ends, and when quiet times start and end, forever.
pub async fn watch(app: App) {
    let mut shown = HashMap::new();
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    loop {
        timer.tick().await;
        if let Err(e) = show_changes(&app, &mut shown).await {
            warn!("cannot show a status: {e}");
        }
    }
}

/// `shown` is who has quiet times, and whether others have been told that it is one now.
async fn show_changes(
    app: &App,
    shown: &mut HashMap<ObjectId, bool>,
) -> mongodb::error::Result<()> {
    let over = doc! { "status.until": { "$lte": DateTime::now() } };
    while let Some(person) = people(&app.db)
        .find_one_and_update(over.clone(), doc! { "$unset": { "status": "" } })
        .await?
    {
        profile::show(app, person._id).await?;
    }
    let mut found = people(&app.db)
        .find(doc! { "quiet": { "$exists": true } })
        .projection(doc! { "quiet": 1 })
        .await?;
    while let Some(person) = found.try_next().await? {
        let now = person.quiet.is_some_and(|quiet| quiet.is_now());
        if shown.get(&person._id) != Some(&now) {
            profile::show(app, person._id).await?;
            shown.insert(person._id, now);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> DateTime {
        DateTime::parse_rfc3339_str(text).unwrap()
    }

    #[test]
    fn quiet_hours_follow_the_clock_on_the_wall() {
        let hours = |from: u32, to: u32, zone: &str| Quiet {
            until: None,
            hours: Some(Hours {
                from: from * 60,
                to: to * 60,
                zone: zone.to_owned(),
            }),
        };
        // Istanbul is three hours ahead of UTC.
        let night = hours(22, 8, "Europe/Istanbul");
        assert!(!night.is_at(at("2026-12-30T18:59:00Z")));
        assert!(night.is_at(at("2026-12-30T19:00:00Z")));
        assert!(night.is_at(at("2026-12-30T04:59:00Z")));
        assert!(!night.is_at(at("2026-12-30T05:00:00Z")));

        // Berlin is one hour ahead in winter and two in summer.
        let lunch = hours(12, 13, "Europe/Berlin");
        assert!(lunch.is_at(at("2026-01-15T11:30:00Z")));
        assert!(!lunch.is_at(at("2026-07-15T11:30:00Z")));
        assert!(lunch.is_at(at("2026-07-15T10:30:00Z")));
    }

    #[test]
    fn a_pause_ends() {
        let quiet = Quiet {
            until: Some(at("2026-12-30T12:00:00Z")),
            hours: None,
        };
        assert!(quiet.is_at(at("2026-12-30T11:59:59Z")));
        assert!(!quiet.is_at(at("2026-12-30T12:00:00Z")));
    }
}
