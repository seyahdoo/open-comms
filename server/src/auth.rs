//! Accounts and login sessions.
//!
//! The browser holds a random token in an HttpOnly cookie. The database only
//! holds its hash, so a leaked database does not contain usable sessions.

use std::time::Duration;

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
use bson::{DateTime, doc, oid::ObjectId};
use mongodb::{Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    App,
    error::{Error, Result, is_duplicate},
};

const COOKIE: &str = "oc_session";
const SESSION_DAYS: u64 = 30;

#[derive(Serialize, Deserialize)]
struct UserDoc {
    _id: ObjectId,
    name: String,
    /// Lowercased name, unique, so "Ada" and "ada" cannot both exist.
    name_key: String,
    password: String,
    created_at: DateTime,
}

#[derive(Serialize, Deserialize)]
struct SessionDoc {
    _id: String,
    user_id: ObjectId,
    name: String,
    expires_at: DateTime,
}

/// The signed-in user. Taking this as a handler argument requires a session.
#[derive(Clone, Debug)]
pub struct User {
    pub id: ObjectId,
    pub name: String,
}

#[derive(Serialize)]
pub struct UserJson {
    id: String,
    name: String,
}

impl From<User> for UserJson {
    fn from(u: User) -> Self {
        Self {
            id: u.id.to_hex(),
            name: u.name,
        }
    }
}

#[derive(Deserialize)]
pub struct Credentials {
    name: String,
    password: String,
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
    // MongoDB deletes sessions by itself once `expires_at` has passed.
    sessions(db)
        .create_index(
            IndexModel::builder()
                .keys(doc! { "expires_at": 1 })
                .options(IndexOptions::builder().expire_after(Duration::ZERO).build())
                .build(),
        )
        .await?;
    Ok(())
}

fn users(db: &Database) -> mongodb::Collection<UserDoc> {
    db.collection("users")
}

fn sessions(db: &Database) -> mongodb::Collection<SessionDoc> {
    db.collection("sessions")
}

pub async fn register(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Credentials>,
) -> Result<Response> {
    let name = valid_name(&input.name)?.to_owned();
    if input.password.chars().count() < 8 {
        return Err(Error::Invalid("Use a password of at least 8 characters"));
    }
    if input.password.len() > 256 {
        return Err(Error::Invalid("That password is too long"));
    }

    let user = UserDoc {
        _id: ObjectId::new(),
        name_key: name.to_lowercase(),
        name,
        password: hash_password(&app, input.password).await?,
        created_at: DateTime::now(),
    };
    match users(&app.db).insert_one(&user).await {
        Ok(_) => {}
        Err(e) if is_duplicate(&e) => return Err(Error::Conflict("That name is already taken")),
        Err(e) => return Err(e.into()),
    }
    let user = User {
        id: user._id,
        name: user.name,
    };
    start_session(&app, &headers, StatusCode::CREATED, user).await
}

pub async fn login(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Credentials>,
) -> Result<Response> {
    let wrong = || Error::Unauthorized("Wrong name or password");
    if input.password.len() > 256 {
        return Err(wrong());
    }
    let found = users(&app.db)
        .find_one(doc! { "name_key": input.name.trim().to_lowercase() })
        .await?;
    let Some(user) = found else {
        // Spend the same time as a real check, so timing does not reveal which names exist.
        hash_password(&app, input.password).await?;
        return Err(wrong());
    };
    if !verify_password(&app, input.password, user.password).await? {
        return Err(wrong());
    }
    let user = User {
        id: user._id,
        name: user.name,
    };
    start_session(&app, &headers, StatusCode::OK, user).await
}

pub async fn logout(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    if let Some(token) = session_token(&headers) {
        sessions(&app.db)
            .delete_one(doc! { "_id": digest(token) })
            .await?;
    }
    let clear = format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    Ok((StatusCode::NO_CONTENT, [(header::SET_COOKIE, clear)]).into_response())
}

pub async fn me(user: User) -> Json<UserJson> {
    Json(user.into())
}

impl FromRequestParts<App> for User {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let signed_out = || Error::Unauthorized("Please sign in");
        let token = session_token(&parts.headers).ok_or_else(signed_out)?;
        let session = sessions(&app.db)
            .find_one(doc! { "_id": digest(token), "expires_at": { "$gt": DateTime::now() } })
            .await?
            .ok_or_else(signed_out)?;
        Ok(User {
            id: session.user_id,
            name: session.name,
        })
    }
}

async fn start_session(
    app: &App,
    headers: &HeaderMap,
    status: StatusCode,
    user: User,
) -> Result<Response> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| Error::Internal(anyhow::anyhow!("{e}")))?;
    let token = hex(&bytes);
    let lifetime = Duration::from_secs(SESSION_DAYS * 24 * 60 * 60);
    sessions(&app.db)
        .insert_one(SessionDoc {
            _id: digest(&token),
            user_id: user.id,
            name: user.name.clone(),
            expires_at: DateTime::now().saturating_add_duration(lifetime),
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
    let body = Json(UserJson::from(user));
    Ok((status, [(header::SET_COOKIE, cookie)], body).into_response())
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

fn digest(token: &str) -> String {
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

async fn hash_password(app: &App, password: String) -> Result<String> {
    blocking(app, move || {
        Argon2::default()
            .hash_password(password.as_bytes())
            .map(|h| h.to_string())
            .map_err(|e| anyhow::anyhow!("hash password: {e}"))
    })
    .await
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
    fn finds_session_among_cookies() {
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "a=1; oc_session=abc; b=2".parse().unwrap());
        assert_eq!(session_token(&headers), Some("abc"));
        headers.insert(header::COOKIE, "xoc_session=abc".parse().unwrap());
        assert_eq!(session_token(&headers), None);
    }
}
