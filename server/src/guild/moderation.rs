//! What moderators can do about people: ban them, or time them out, which leaves them only
//! reading. Also what people are called in a guild.
//!
//! The owner can do this to everyone, admins to ordinary members, and those who are allowed to
//! by a permission only to people who have none of these permissions themselves.

use std::time::Duration;

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use tracing::warn;

use super::{
    GuildDoc, MISSING, Permission, Role, change, change_permissions, drop_member, guilds, members,
    name_of, open_as, open_to, other_member, show, to_bson,
};
use crate::{
    App,
    auth::{self, User},
    error::{Error, Result},
    log,
    mention::EVERYONE,
};

const MAX_REASON: usize = 200;
const MAX_NICKNAME: usize = 32;
/// Four weeks.
const MAX_MINUTES: u32 = 28 * 24 * 60;

/// Keeps someone from joining again. This goes by account, so a new one with a new invite would
/// get in.
#[derive(Clone, Serialize, Deserialize)]
pub struct Ban {
    pub user: ObjectId,
    /// Kept, because the account may be deleted.
    name: String,
    by: String,
    reason: String,
    at: DateTime,
}

/// Stays when someone leaves, so that coming back does not end it.
#[derive(Clone, Serialize, Deserialize)]
pub struct Timeout {
    pub user: ObjectId,
    until: DateTime,
}

impl Timeout {
    pub fn is_over(&self) -> bool {
        self.until <= DateTime::now()
    }
}

#[derive(Clone, Serialize)]
pub struct TimeoutJson {
    user_id: String,
    /// In milliseconds.
    until: i64,
}

impl From<&Timeout> for TimeoutJson {
    fn from(t: &Timeout) -> Self {
        Self {
            user_id: t.user.to_hex(),
            until: t.until.timestamp_millis(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Nickname {
    pub user: ObjectId,
    pub name: String,
}

#[derive(Clone, Serialize)]
pub struct NicknameJson {
    user_id: String,
    name: String,
}

impl From<&Nickname> for NicknameJson {
    fn from(n: &Nickname) -> Self {
        Self {
            user_id: n.user.to_hex(),
            name: n.name.clone(),
        }
    }
}

impl GuildDoc {
    pub(super) fn is_banned(&self, person: ObjectId) -> bool {
        self.bans.iter().any(|ban| ban.user == person)
    }

    fn is_moderator(&self, member: ObjectId) -> bool {
        [
            Permission::RemovePeople,
            Permission::BanPeople,
            Permission::TimeOut,
            Permission::ManageCalls,
        ]
        .into_iter()
        .any(|what| self.allows(member, what))
    }

    /// Whether the user stands above this member. What they may do is checked on its own.
    pub(super) fn check_over(&self, user: ObjectId, member: ObjectId) -> Result<()> {
        let own = self.role_of(user);
        if own != Role::Owner && self.role_of(member) >= Role::Admin {
            return Err(Error::Forbidden("Only the owner can do this to an admin"));
        }
        if own == Role::Member && self.is_moderator(member) {
            return Err(Error::Forbidden(
                "Only the owner and admins can do this to another moderator",
            ));
        }
        Ok(())
    }
}

/// Why something was done to someone. Only shown in the log and the list of bans.
#[derive(Deserialize)]
pub struct Reason {
    #[serde(default)]
    reason: String,
}

impl Reason {
    pub fn checked(&self) -> Result<&str> {
        let reason = self.reason.trim();
        if reason.chars().count() > MAX_REASON || reason.chars().any(char::is_control) {
            return Err(Error::Invalid(
                "A reason is one line of up to 200 characters",
            ));
        }
        Ok(reason)
    }
}

#[derive(Serialize)]
pub struct BanJson {
    user_id: String,
    name: String,
    by: String,
    reason: String,
    /// In milliseconds.
    at: i64,
}

/// The newest first.
pub async fn list_bans(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<Json<Vec<BanJson>>> {
    let guild = open_to(&app, &user, &id, Permission::BanPeople).await?;
    let bans = guild.bans.into_iter().rev().map(|ban| BanJson {
        user_id: ban.user.to_hex(),
        name: ban.name,
        by: ban.by,
        reason: ban.reason,
        at: ban.at.timestamp_millis(),
    });
    Ok(Json(bans.collect()))
}

pub async fn ban(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
    Json(input): Json<Reason>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::BanPeople).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    guild.check_over(user.id, member)?;
    let reason = input.checked()?;
    let name = name_of(&app.db, member).await?;
    let ban = Ban {
        user: member,
        name: name.clone(),
        by: user.name.clone(),
        reason: reason.to_owned(),
        at: DateTime::now(),
    };
    // First, so that they cannot come back in between.
    guilds(&app.db)
        .update_one(
            doc! { "_id": guild._id, "bans.user": { "$ne": member } },
            doc! { "$push": { "bans": to_bson(&ban)? } },
        )
        .await?;
    drop_member(&app, &guild, member).await?;
    auth::cancel_invites(&app.db, guild._id, guild.original, Some(member)).await?;
    log::note_with(&app, guild._id, &user, format!("banned {name}"), reason).await;
    Ok(StatusCode::NO_CONTENT)
}

/// Lets someone join again. They still need an invite.
pub async fn unban(
    State(app): State<App>,
    user: User,
    Path((id, person)): Path<(String, String)>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::BanPeople).await?;
    let missing = Error::NotFound("That person is not banned");
    let ban = guild.bans.iter().find(|ban| ban.user.to_hex() == person);
    let ban = ban.ok_or(missing)?;
    guilds(&app.db)
        .update_one(
            doc! { "_id": guild._id },
            doc! { "$pull": { "bans": { "user": ban.user } } },
        )
        .await?;
    let what = format!("lifted the ban of {}", ban.name);
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct NewTimeout {
    minutes: u32,
    #[serde(flatten)]
    reason: Reason,
}

/// Replaces an earlier one.
pub async fn time_out(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
    Json(input): Json<NewTimeout>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::TimeOut).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    guild.check_over(user.id, member)?;
    if guild.role_of(member) >= Role::Admin {
        return Err(Error::Invalid(
            "Admins cannot be timed out. Make them an ordinary member first",
        ));
    }
    if !(1..=MAX_MINUTES).contains(&input.minutes) {
        return Err(Error::Invalid("A timeout lasts up to 28 days"));
    }
    let reason = input.reason.checked()?;
    let length = Duration::from_secs(u64::from(input.minutes) * 60);
    let timeout = Timeout {
        user: member,
        until: DateTime::now().saturating_add_duration(length),
    };
    guilds(&app.db)
        .update_one(of(&guild), without(member))
        .await?;
    let update = doc! { "$push": { "timeouts": to_bson(&timeout)? } };
    change_permissions(&app, of(&guild), update)
        .await?
        .ok_or(MISSING)?;
    let name = name_of(&app.db, member).await?;
    let what = format!("timed {name} out for {}", in_words(input.minutes));
    log::note_with(&app, guild._id, &user, what, reason).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn end_timeout(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
) -> Result<StatusCode> {
    let guild = open_to(&app, &user, &id, Permission::TimeOut).await?;
    let member = other_member(&app, &user, &guild, &member).await?;
    change(&app, of(&guild), without(member)).await?;
    let what = format!("ended the timeout of {}", name_of(&app.db, member).await?);
    log::note(&app, guild._id, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

fn of(guild: &GuildDoc) -> Document {
    doc! { "_id": guild._id }
}

fn without(member: ObjectId) -> Document {
    doc! { "$pull": { "timeouts": { "user": member } } }
}

fn in_words(minutes: u32) -> String {
    let (number, unit) = match minutes {
        m if m % (24 * 60) == 0 => (m / (24 * 60), "day"),
        m if m % 60 == 0 => (m / 60, "hour"),
        m => (m, "minute"),
    };
    let s = if number == 1 { "" } else { "s" };
    format!("{number} {unit}{s}")
}

/// Shows it when a timeout is over, forever. The permissions themselves follow the clock.
pub async fn watch(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    loop {
        timer.tick().await;
        if let Err(e) = show_ended(&app).await {
            warn!("cannot show the end of a timeout: {e}");
        }
    }
}

async fn show_ended(app: &App) -> mongodb::error::Result<()> {
    let over = doc! { "$lte": DateTime::now() };
    let found: Vec<GuildDoc> = guilds(&app.db)
        .find(doc! { "timeouts.until": &over })
        .await?
        .try_collect()
        .await?;
    for guild in found {
        let update = doc! { "$pull": { "timeouts": { "until": &over } } };
        let changed = guilds(&app.db)
            .find_one_and_update(of(&guild), update)
            .return_document(mongodb::options::ReturnDocument::After)
            .await?;
        if let Some(guild) = changed {
            show(app, guild);
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct NewNickname {
    /// Empty to be called by the own name again.
    name: String,
}

/// Chooses what someone is called in a guild. Everyone can do so for themselves, the owner and
/// admins also for ordinary members.
pub async fn set_nickname(
    State(app): State<App>,
    user: User,
    Path((id, member)): Path<(String, String)>,
    Json(input): Json<NewNickname>,
) -> Result<StatusCode> {
    let guild = open_as(&app, &user, &id, Role::Member).await?;
    let own = member == "me" || member == user.id.to_hex();
    let member = if own {
        guild.check_active(user.id)?;
        user.id
    } else {
        guild.require(user.id, Role::Admin)?;
        let member = other_member(&app, &user, &guild, &member).await?;
        guild.check_over(user.id, member)?;
        member
    };
    let name = input.name.trim();
    if name.chars().count() > MAX_NICKNAME || name.chars().any(is_hidden) {
        return Err(Error::Invalid("Use a nickname of up to 32 characters"));
    }
    // So that nobody can pass for someone else.
    let key = name.to_lowercase();
    let same = |other: ObjectId, name: &str| other != member && name.to_lowercase() == key;
    let people = members(&app.db, guild._id).await?;
    if key == EVERYONE
        || people.iter().any(|m| same(m._id, &m.name))
        || guild.nicknames.iter().any(|n| same(n.user, &n.name))
    {
        return Err(Error::Conflict("Someone else here has that name"));
    }
    let pull = doc! { "$pull": { "nicknames": { "user": member } } };
    if name.is_empty() {
        change(&app, of(&guild), pull).await?;
    } else {
        guilds(&app.db).update_one(of(&guild), pull).await?;
        let nickname = Nickname {
            user: member,
            name: name.to_owned(),
        };
        let push = doc! { "$push": { "nicknames": to_bson(&nickname)? } };
        change(&app, of(&guild), push).await?;
    }
    if !own {
        let who = name_of(&app.db, member).await?;
        let what = if name.is_empty() {
            format!("removed the nickname of {who}")
        } else {
            format!("gave {who} the nickname {name}")
        };
        log::note(&app, guild._id, &user, what).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// These would make a name look like another one, or turn the text around it.
fn is_hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

#[derive(Deserialize)]
pub struct Before {
    /// Only what is older than this entry.
    before: Option<String>,
}

/// What was done in a guild, for its owner and admins.
pub async fn list_log(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Query(input): Query<Before>,
) -> Result<Json<log::Page>> {
    let guild = open_as(&app, &user, &id, Role::Admin).await?;
    let page = log::page(&app.db, guild._id, user.id, input.before.as_deref()).await?;
    Ok(Json(page))
}

#[cfg(test)]
mod tests {
    use super::super::{GroupDoc, Rule, new_guild};
    use super::*;

    #[test]
    fn moderators_stand_above_ordinary_members_only() {
        let [owner, admin, mod1, mod2, member] = [(); 5].map(|_| ObjectId::new());
        let mut guild = new_guild("Chess", Some(owner));
        guild.admins.push(admin);
        for (person, permission) in [
            (mod1, Permission::TimeOut),
            (mod2, Permission::RemovePeople),
        ] {
            guild.groups.push(GroupDoc {
                _id: ObjectId::new(),
                name: "Mods".to_owned(),
                name_key: "mods".to_owned(),
                permissions: [permission].into(),
                members: vec![person],
                color: String::new(),
            });
        }
        let below = |user| {
            [owner, admin, mod1, mod2, member].map(|other| guild.check_over(user, other).is_ok())
        };
        assert_eq!(below(owner), [true; 5]);
        assert_eq!(below(admin), [false, false, true, true, true]);
        assert_eq!(below(mod1), [false, false, false, false, true]);
    }

    #[test]
    fn a_timeout_leaves_only_reading_until_it_is_over() {
        let [owner, member] = [(); 2].map(|_| ObjectId::new());
        let mut guild = new_guild("Chess", Some(owner));
        let rule = |permission| Rule {
            permission,
            everyone: true,
            groups: Vec::new(),
            admins: true,
        };
        let all = [rule(Permission::Voice)];
        let may = |guild: &GuildDoc| {
            (
                guild.allows(member, Permission::Write),
                guild.allows_in(&all, member, Permission::Voice),
                guild.fits(&rule(Permission::View), member),
            )
        };
        assert_eq!(may(&guild), (true, true, true));
        guild.timeouts.push(Timeout {
            user: member,
            until: DateTime::MAX,
        });
        assert_eq!(may(&guild), (false, false, true));
        guild.admins.push(member);
        assert_eq!(may(&guild), (true, true, true));
        guild.admins.clear();
        guild.timeouts[0].until = DateTime::now();
        assert_eq!(may(&guild), (true, true, true));
    }

    #[test]
    fn lengths_in_words() {
        assert_eq!(in_words(1), "1 minute");
        assert_eq!(in_words(90), "90 minutes");
        assert_eq!(in_words(60), "1 hour");
        assert_eq!(in_words(7 * 24 * 60), "7 days");
    }
}
