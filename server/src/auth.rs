//! Accounts and login sessions.
//!
//! The browser holds a random token in an HttpOnly cookie. The database only
//! holds its hash, so a leaked database does not contain usable sessions.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use argon2::{
    Argon2,
    password_hash::{PasswordHasher, PasswordVerifier, phc::PasswordHash},
};
use axum::{
    Json,
    extract::{FromRequestParts, State},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
};
use bson::{Bson, DateTime, Document, doc, oid::ObjectId};
use mongodb::{Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    App, chat, devices,
    error::{Error, Result, is_duplicate},
    guild, mention,
    push::Subscription,
    recovery,
    second_factor::{self, SecondFactor},
};

const COOKIE: &str = "oc_session";
const SESSION_DAYS: u64 = 30;
const INVITE_DAYS: u64 = 7;
const MAX_ATTEMPTS: u32 = 10;
const ATTEMPT_WINDOW: Duration = Duration::from_secs(15 * 60);

#[derive(Serialize, Deserialize)]
pub struct UserDoc {
    pub _id: ObjectId,
    pub name: String,
    /// Lowercased name, unique, so "Ada" and "ada" cannot both exist.
    pub name_key: String,
    password: String,
    created_at: DateTime,
    /// The guilds this person is in. Only guild.rs changes it afterwards.
    #[serde(default)]
    guilds: Vec<ObjectId>,
    /// Hashes of the recovery codes that have not been used, see recovery.rs.
    #[serde(default)]
    pub recovery_codes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_factor: Option<SecondFactor>,
    /// A secret for `second_factor` that has not been confirmed yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_second_factor: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct SessionDoc {
    pub _id: String,
    pub user_id: ObjectId,
    name: String,
    expires_at: DateTime,
    /// How the browser describes itself. This and the times are missing in older sessions.
    #[serde(default)]
    pub browser: Option<String>,
    #[serde(default)]
    pub created_at: Option<DateTime>,
    /// When it was last used, to within `devices::SEEN_EVERY`.
    #[serde(default)]
    pub seen_at: Option<DateTime>,
    /// Where notifications for this device go. Part of the session, so that they end with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<Subscription>,
}

/// Lets one person into a guild, with a new or an existing account. Like sessions, only the
/// hash of the code is stored.
#[derive(Serialize, Deserialize)]
pub struct InviteDoc {
    _id: String,
    /// Missing when it was made on the command line.
    created_by: Option<ObjectId>,
    /// Missing when it was made on the command line, or before there were guilds. Then it
    /// leads to the original one.
    #[serde(default)]
    guild_id: Option<ObjectId>,
    expires_at: DateTime,
}

/// The signed-in user. Taking this as a handler argument requires a session.
#[derive(Clone, Debug)]
pub struct User {
    pub id: ObjectId,
    pub name: String,
    /// Id of the login session, not the secret token.
    session: String,
}

/// Login sessions of a user have ended.
#[derive(Clone)]
pub struct Revoked {
    user_id: ObjectId,
    which: Which,
}

#[derive(Clone)]
enum Which {
    All,
    One(String),
    AllExcept(String),
}

impl User {
    pub fn session(&self) -> &str {
        &self.session
    }
}

impl Revoked {
    pub fn one(user_id: ObjectId, session: String) -> Self {
        let which = Which::One(session);
        Self { user_id, which }
    }

    pub fn all(user_id: ObjectId) -> Self {
        let which = Which::All;
        Self { user_id, which }
    }

    /// All but the one that this user is using.
    pub fn others(user: &User) -> Self {
        Self {
            user_id: user.id,
            which: Which::AllExcept(user.session.clone()),
        }
    }

    pub fn applies_to(&self, user: &User) -> bool {
        user.id == self.user_id
            && match &self.which {
                Which::All => true,
                Which::One(session) => user.session == *session,
                Which::AllExcept(session) => user.session != *session,
            }
    }
}

/// Counts password checks per name, so passwords cannot be guessed at full speed.
#[derive(Default)]
pub struct Attempts(Mutex<HashMap<String, (u32, Instant)>>);

impl Attempts {
    /// Counts before the check, so parallel guesses cannot slip through.
    pub fn begin(&self, name_key: &str) -> Result<()> {
        let mut names = self.0.lock().expect("attempts lock");
        if names.len() > 10_000 {
            names.retain(|_, (_, since)| since.elapsed() < ATTEMPT_WINDOW);
        }
        let entry = names
            .entry(name_key.to_owned())
            .or_insert((0, Instant::now()));
        if entry.1.elapsed() >= ATTEMPT_WINDOW {
            *entry = (0, Instant::now());
        }
        if entry.0 >= MAX_ATTEMPTS {
            return Err(Error::TooMany(
                "Too many wrong passwords. Try again in 15 minutes",
            ));
        }
        entry.0 += 1;
        Ok(())
    }

    fn succeeded(&self, name_key: &str) {
        self.0.lock().expect("attempts lock").remove(name_key);
    }
}

/// The own account.
#[derive(Serialize)]
pub struct UserJson {
    id: String,
    name: String,
    runs_server: bool,
}

impl UserJson {
    async fn load(db: &Database, id: ObjectId, name: String) -> Result<Self> {
        Ok(Self {
            id: id.to_hex(),
            name,
            runs_server: recovery::runs_server(db, id).await?,
        })
    }
}

#[derive(Deserialize)]
pub struct Credentials {
    name: String,
    password: String,
    /// The second factor, for those who have one.
    code: Option<String>,
}

#[derive(Deserialize)]
pub struct Registration {
    name: String,
    password: String,
    #[serde(default)]
    invite: String,
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    users(db)
        .create_index(
            IndexModel::builder()
                .keys(doc! { "name_key": 1 })
                .options(IndexOptions::builder().unique(true).build())
                .build(),
        )
        .await?;
    // MongoDB deletes sessions and invites by itself once `expires_at` has passed.
    let expiry = IndexModel::builder()
        .keys(doc! { "expires_at": 1 })
        .options(IndexOptions::builder().expire_after(Duration::ZERO).build())
        .build();
    sessions(db).create_index(expiry.clone()).await?;
    invites(db).create_index(expiry).await?;
    Ok(())
}

pub fn users(db: &Database) -> mongodb::Collection<UserDoc> {
    db.collection("users")
}

pub fn sessions(db: &Database) -> mongodb::Collection<SessionDoc> {
    db.collection("sessions")
}

fn invites(db: &Database) -> mongodb::Collection<InviteDoc> {
    db.collection("invites")
}

pub async fn register(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Registration>,
) -> Result<Response> {
    // Checked first, so that without an invite nobody learns which names exist or
    // makes the server hash passwords.
    let guild_id = check_invite(&app.db, &input.invite).await?;
    let name = valid_name(&input.name)?.to_owned();
    check_new_password(&input.password)?;

    let user = UserDoc {
        _id: ObjectId::new(),
        name_key: name.to_lowercase(),
        name,
        password: hash_password(&app, input.password).await?,
        created_at: DateTime::now(),
        guilds: vec![guild_id],
        recovery_codes: Vec::new(),
        second_factor: None,
        new_second_factor: None,
    };
    let invite = take_invite(&app.db, &input.invite).await?;
    if let Err(e) = users(&app.db).insert_one(&user).await {
        // No account was made, so the invite can be used again.
        return_invite(&app.db, invite).await?;
        return Err(if is_duplicate(&e) {
            Error::Conflict("That name is already taken")
        } else {
            e.into()
        });
    }
    guild::own_if_first(&app.db, user._id, guild_id).await?;
    recovery::run_if_first(&app.db, user._id).await?;
    chat::update_audiences(&app, guild_id).await?;
    start_session(&app, &headers, StatusCode::CREATED, user._id, user.name).await
}

pub async fn login(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Credentials>,
) -> Result<Response> {
    let wrong = || Error::Unauthorized("Wrong name or password");
    let name_key = input.name.trim().to_lowercase();
    // No account can have these, and the limits keep the attempt counter small.
    if input.password.len() > 256 || name_key.len() > 200 {
        return Err(wrong());
    }
    app.attempts.begin(&name_key)?;
    let found = users(&app.db)
        .find_one(doc! { "name_key": &name_key })
        .await?;
    let Some(user) = found else {
        // Spend the same time as a real check, so timing does not reveal which names exist.
        hash_password(&app, input.password).await?;
        return Err(wrong());
    };
    if !verify_password(&app, input.password, user.password.clone()).await? {
        return Err(wrong());
    }
    if user.second_factor.is_some() {
        // Still counts as an attempt, until the code is right too.
        let Some(code) = input.code else {
            return Ok(second_factor::NEEDED.into_response());
        };
        second_factor::check(&app, &user, &code, true).await?;
    }
    app.attempts.succeeded(&name_key);
    start_session(&app, &headers, StatusCode::OK, user._id, user.name).await
}

const BAD_INVITE: Error = Error::Forbidden("This invite is not valid. Ask for a new one");

fn valid_invite(code: &str) -> Document {
    doc! { "_id": digest(code.trim()), "expires_at": { "$gt": DateTime::now() } }
}

/// The guild that an invite leads to. Does not use it up.
pub async fn check_invite(db: &Database, code: &str) -> Result<ObjectId> {
    let invite = invites(db).find_one(valid_invite(code)).await?;
    match invite.ok_or(BAD_INVITE)?.guild_id {
        Some(guild) => Ok(guild),
        None => guild::original(db).await,
    }
}

/// Uses an invite up. This is atomic, so two people cannot both do it.
pub async fn take_invite(db: &Database, code: &str) -> Result<InviteDoc> {
    let invite = invites(db).find_one_and_delete(valid_invite(code)).await?;
    invite.ok_or(BAD_INVITE)
}

/// The open invites to a guild. Those without a guild lead to the original one.
fn invites_to(guild: ObjectId, original: bool) -> Document {
    let mut ids = vec![Bson::ObjectId(guild)];
    if original {
        ids.push(Bson::Null);
    }
    doc! { "guild_id": { "$in": ids }, "expires_at": { "$gt": DateTime::now() } }
}

pub async fn count_invites(db: &Database, guild: ObjectId, original: bool) -> Result<u64> {
    let filter = invites_to(guild, original);
    Ok(invites(db).count_documents(filter).await?)
}

/// Cancels the open invites to a guild, either all or those that one person made.
pub async fn cancel_invites(
    db: &Database,
    guild: ObjectId,
    original: bool,
    made_by: Option<ObjectId>,
) -> Result<()> {
    let mut filter = invites_to(guild, original);
    if let Some(user) = made_by {
        filter.insert("created_by", user);
    }
    invites(db).delete_many(filter).await?;
    Ok(())
}

/// Cancels the open invites that someone made, to all guilds.
pub async fn cancel_invites_by(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    invites(db).delete_many(doc! { "created_by": user }).await?;
    Ok(())
}

/// For a guild that is being deleted.
pub async fn forget_invites(db: &Database, guild: ObjectId) -> mongodb::error::Result<()> {
    invites(db).delete_many(doc! { "guild_id": guild }).await?;
    Ok(())
}

/// Makes an invite usable again, when what it was taken for did not work.
pub async fn return_invite(db: &Database, invite: InviteDoc) -> Result<()> {
    invites(db).insert_one(invite).await?;
    Ok(())
}

/// For the server's administrator, and the only way to the first account: `open-comms invite`.
/// Leads to the original guild.
pub async fn print_invite(db: &Database) -> anyhow::Result<()> {
    println!("{}", new_invite(db, None, None).await?);
    Ok(())
}

pub async fn new_invite(
    db: &Database,
    created_by: Option<ObjectId>,
    guild_id: Option<ObjectId>,
) -> anyhow::Result<String> {
    let code = random_hex::<16>()?;
    let lifetime = Duration::from_secs(INVITE_DAYS * 24 * 60 * 60);
    invites(db)
        .insert_one(InviteDoc {
            _id: digest(&code),
            created_by,
            guild_id,
            expires_at: DateTime::now().saturating_add_duration(lifetime),
        })
        .await?;
    Ok(code)
}

#[derive(Deserialize)]
pub struct PasswordChange {
    current: String,
    new: String,
}

/// Changes the password and signs out every other device.
pub async fn change_password(
    State(app): State<App>,
    user: User,
    Json(input): Json<PasswordChange>,
) -> Result<StatusCode> {
    check_new_password(&input.new)?;
    confirm_password(&app, &user, input.current).await?;
    let hash = hash_password(&app, input.new).await?;
    set_password(&app, user.id, hash, Some(&user)).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn account(db: &Database, id: ObjectId) -> Result<UserDoc> {
    let found = users(db).find_one(doc! { "_id": id }).await?;
    found.ok_or(Error::NotFound("This account no longer exists"))
}

#[derive(Deserialize)]
pub struct Confirmation {
    password: String,
    /// The second factor, for those who have one.
    code: Option<String>,
}

/// Checks that it is really the owner of the account, before something that an open app is
/// not enough for.
pub async fn confirm(app: &App, user: &User, input: Confirmation) -> Result<UserDoc> {
    let account = confirm_password(app, user, input.password).await?;
    if account.second_factor.is_some() {
        app.attempts.begin(&account.name_key)?;
        second_factor::check(app, &account, &input.code.unwrap_or_default(), true).await?;
        app.attempts.succeeded(&account.name_key);
    }
    Ok(account)
}

async fn confirm_password(app: &App, user: &User, password: String) -> Result<UserDoc> {
    let stored = account(&app.db, user.id).await?;
    app.attempts.begin(&stored.name_key)?;
    let hash = stored.password.clone();
    if password.len() > 256 || !verify_password(app, password, hash).await? {
        return Err(Error::Invalid("The current password is wrong"));
    }
    if stored.second_factor.is_none() {
        app.attempts.succeeded(&stored.name_key);
    }
    Ok(stored)
}

/// Replaces the password and signs out all devices, except the one that `keep` is using.
pub async fn set_password(
    app: &App,
    id: ObjectId,
    hash: String,
    keep: Option<&User>,
) -> Result<UserDoc> {
    let user = users(&app.db)
        .find_one_and_update(doc! { "_id": id }, doc! { "$set": { "password": hash } })
        .await?
        .ok_or(Error::NotFound("This account no longer exists"))?;
    recovery::cancel_resets(&app.db, id).await?;
    let mut ended = doc! { "user_id": id };
    if let Some(keep) = keep {
        ended.insert("_id", doc! { "$ne": &keep.session });
    }
    sessions(&app.db).delete_many(ended).await?;
    app.revoke(match keep {
        Some(keep) => Revoked::others(keep),
        None => Revoked::all(id),
    });
    // Whoever tried to guess the old one does not lock out the owner.
    app.attempts.succeeded(&user.name_key);
    Ok(user)
}

/// For the server's administrator: `open-comms reset-password NAME`.
pub async fn reset_password(db: &Database, name: &str) -> anyhow::Result<()> {
    let password = random_hex::<8>()?;
    let user = users(db)
        .find_one_and_update(
            doc! { "name_key": name.trim().to_lowercase() },
            doc! {
                "$set": { "password": hash(&password)? },
                "$unset": { "second_factor": "" },
            },
        )
        .await?;
    let Some(user) = user else {
        anyhow::bail!("there is no account named {name}");
    };
    sessions(db)
        .delete_many(doc! { "user_id": user._id })
        .await?;
    recovery::cancel_resets(db, user._id).await?;
    println!("New password for {}: {password}", user.name);
    if user.second_factor.is_some() {
        println!("Two-factor sign-in is now off for this account.");
    }
    Ok(())
}

pub async fn logout(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    if let Some(token) = session_token(&headers) {
        let ended = sessions(&app.db)
            .find_one_and_delete(doc! { "_id": digest(token) })
            .await?;
        if let Some(session) = ended {
            // For other tabs.
            app.revoke(Revoked::one(session.user_id, session._id));
        }
    }
    Ok(without_cookie())
}

/// Makes the browser forget that it was signed in.
pub fn without_cookie() -> Response {
    let clear = format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    (StatusCode::NO_CONTENT, [(header::SET_COOKIE, clear)]).into_response()
}

pub async fn me(State(app): State<App>, user: User) -> Result<Json<UserJson>> {
    Ok(Json(UserJson::load(&app.db, user.id, user.name).await?))
}

impl FromRequestParts<App> for User {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let signed_out = || Error::Unauthorized("Please sign in");
        let token = session_token(&parts.headers).ok_or_else(signed_out)?;
        let id = digest(token);
        let session = sessions(&app.db)
            .find_one(doc! { "_id": &id, "expires_at": { "$gt": DateTime::now() } })
            .await?
            .ok_or_else(signed_out)?;
        let now = DateTime::now();
        let is_old = |at: DateTime| at.saturating_add_duration(devices::SEEN_EVERY) < now;
        if session.seen_at.is_none_or(is_old) {
            // Browsers change how they describe themselves when they are updated.
            let now = doc! { "browser": browser(&parts.headers), "seen_at": now };
            sessions(&app.db)
                .update_one(doc! { "_id": &id }, doc! { "$set": now })
                .await?;
        }
        Ok(User {
            id: session.user_id,
            name: session.name,
            session: id,
        })
    }
}

pub async fn start_session(
    app: &App,
    headers: &HeaderMap,
    status: StatusCode,
    user_id: ObjectId,
    name: String,
) -> Result<Response> {
    let token = random_hex::<32>().map_err(Error::Internal)?;
    let lifetime = Duration::from_secs(SESSION_DAYS * 24 * 60 * 60);
    sessions(&app.db)
        .insert_one(SessionDoc {
            _id: digest(&token),
            user_id,
            name: name.clone(),
            expires_at: DateTime::now().saturating_add_duration(lifetime),
            browser: browser(headers),
            created_at: Some(DateTime::now()),
            seen_at: Some(DateTime::now()),
            push: None,
        })
        .await?;

    // Behind an HTTPS proxy, keep the cookie off plain HTTP.
    let https = headers
        .get("x-forwarded-proto")
        .is_some_and(|v| v == "https");
    let cookie = format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{}",
        lifetime.as_secs(),
        if https { "; Secure" } else { "" },
    );
    let cookie = HeaderValue::from_str(&cookie).expect("cookie is ASCII");
    let body = Json(UserJson::load(&app.db, user_id, name).await?);
    Ok((status, [(header::SET_COOKIE, cookie)], body).into_response())
}

fn browser(headers: &HeaderMap) -> Option<String> {
    let text = headers.get(header::USER_AGENT)?.to_str().ok()?;
    Some(text.chars().take(300).collect())
}

fn session_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, value)| value)
}

pub fn random_hex<const N: usize>() -> anyhow::Result<String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("random numbers: {e}"))?;
    Ok(hex(&bytes))
}

pub fn digest(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if !(2..=24).contains(&name.chars().count()) {
        return Err(Error::Invalid("Use a name of 2 to 24 characters"));
    }
    if name.to_lowercase() == mention::EVERYONE {
        return Err(Error::Invalid("That name means everyone in a channel"));
    }
    if !name
        .chars()
        .all(|c| c.is_alphanumeric() || "-_.".contains(c))
    {
        return Err(Error::Invalid(
            "Names can use letters, numbers, dots, dashes and underscores",
        ));
    }
    Ok(name)
}

pub fn check_new_password(password: &str) -> Result<()> {
    if password.chars().count() < 8 {
        return Err(Error::Invalid("Use a password of at least 8 characters"));
    }
    if password.len() > 256 {
        return Err(Error::Invalid("That password is too long"));
    }
    Ok(())
}

fn hash(password: &str) -> anyhow::Result<String> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("hash password: {e}"))
}

pub async fn hash_password(app: &App, password: String) -> Result<String> {
    blocking(app, move || hash(&password)).await
}

async fn verify_password(app: &App, password: String, hash: String) -> Result<bool> {
    blocking(app, move || {
        let hash = PasswordHash::new(&hash).map_err(|e| anyhow::anyhow!("stored hash: {e}"))?;
        Ok(Argon2::default()
            .verify_password(password.as_bytes(), &hash)
            .is_ok())
    })
    .await
}

async fn blocking<T: Send + 'static>(
    app: &App,
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> Result<T> {
    let _permit = app
        .hashing
        .acquire()
        .await
        .map_err(|e| Error::Internal(e.into()))?;
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| Error::Internal(e.into()))?
        .map_err(Error::Internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(valid_name("  Toprak ").unwrap(), "Toprak");
        assert!(valid_name("Doğan_1").is_ok());
        for bad in ["", "a", "two words", "<b>x</b>", &"x".repeat(25)] {
            assert!(valid_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn guessing_is_limited_per_name() {
        let attempts = Attempts::default();
        for _ in 0..MAX_ATTEMPTS {
            assert!(attempts.begin("ada").is_ok());
        }
        assert!(attempts.begin("ada").is_err());
        assert!(attempts.begin("bob").is_ok());
        attempts.succeeded("ada");
        assert!(attempts.begin("ada").is_ok());
    }

    #[test]
    fn revoking_ends_the_right_sessions() {
        let id = ObjectId::new();
        let user = |id, session: &str| User {
            id,
            name: "ada".into(),
            session: session.into(),
        };
        let one = Revoked::one(id, "phone".into());
        assert!(one.applies_to(&user(id, "phone")));
        assert!(!one.applies_to(&user(id, "laptop")));
        let others = Revoked::others(&user(id, "laptop"));
        assert!(others.applies_to(&user(id, "phone")));
        assert!(!others.applies_to(&user(id, "laptop")));
        assert!(!others.applies_to(&user(ObjectId::new(), "phone")));
        assert!(Revoked::all(id).applies_to(&user(id, "phone")));
    }

    #[test]
    fn finds_session_among_cookies() {
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "a=1; oc_session=abc; b=2".parse().unwrap());
        assert_eq!(session_token(&headers), Some("abc"));
        headers.insert(header::COOKIE, "xoc_session=abc".parse().unwrap());
        assert_eq!(session_token(&headers), None);
    }
}
