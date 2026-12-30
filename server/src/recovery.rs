//! Getting back into an account without its password: with a link from whoever runs the server,
//! or with a recovery code that was saved earlier.
//!
//! One person runs the server. It is not tied to owning a guild, because an account is used in
//! all guilds and in private conversations. As with sessions, only hashes are stored.

use std::time::Duration;

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use mongodb::{Collection, Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::{self, User, digest, random_hex, users},
    error::{Error, Result, is_duplicate},
    guild,
};

const RESET_HOURS: u64 = 24;
const RECOVERY_CODES: usize = 8;
/// Without letters that look like others.
const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";

/// Who runs the server. There is at most one of these.
#[derive(Serialize, Deserialize)]
struct RunnerDoc {
    _id: String,
    user_id: ObjectId,
}

const RUNNER: &str = "runner";

/// Lets one person choose a new password.
#[derive(Serialize, Deserialize)]
struct ResetDoc {
    /// Hash of the code in the link.
    _id: String,
    user_id: ObjectId,
    expires_at: DateTime,
}

fn runner(db: &Database) -> Collection<RunnerDoc> {
    db.collection("server")
}

fn resets(db: &Database) -> Collection<ResetDoc> {
    db.collection("password_resets")
}

/// On a server that has accounts but nobody who runs it, that is the owner of the original
/// guild, or whoever has had an account for the longest time.
pub async fn prepare(db: &Database, original: ObjectId) -> mongodb::error::Result<()> {
    let expiry = IndexModel::builder()
        .keys(doc! { "expires_at": 1 })
        .options(IndexOptions::builder().expire_after(Duration::ZERO).build())
        .build();
    resets(db).create_index(expiry).await?;

    let mut person = guild::owner(db, original).await?;
    if person.is_none() {
        let oldest = users(db).find_one(doc! {}).sort(doc! { "_id": 1 }).await?;
        person = oldest.map(|u| u._id);
    }
    match person {
        Some(id) => run_if_first(db, id).await,
        None => Ok(()),
    }
}

/// On a new server, whoever makes the first account runs it.
pub async fn run_if_first(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    let doc = RunnerDoc {
        _id: RUNNER.to_owned(),
        user_id: user,
    };
    match runner(db).insert_one(doc).await {
        Err(e) if !is_duplicate(&e) => Err(e),
        _ => Ok(()),
    }
}

pub async fn runs_server(db: &Database, user: ObjectId) -> mongodb::error::Result<bool> {
    let found = runner(db)
        .find_one(doc! { "_id": RUNNER, "user_id": user })
        .await?;
    Ok(found.is_some())
}

/// For the server's administrator: `open-comms make-runner NAME`.
pub async fn make_runner(db: &Database, name: &str) -> anyhow::Result<()> {
    let key = name.trim().to_lowercase();
    let Some(user) = users(db).find_one(doc! { "name_key": key }).await? else {
        anyhow::bail!("there is no account named {name}");
    };
    runner(db)
        .update_one(
            doc! { "_id": RUNNER },
            doc! { "$set": { "user_id": user._id } },
        )
        .upsert(true)
        .await?;
    println!(
        "{} now runs this server. Open apps show it after a reload.",
        user.name
    );
    Ok(())
}

#[derive(Deserialize)]
pub struct NewReset {
    /// Whose password it is.
    name: String,
    /// Of the person who asks, so that an open app is not enough to take over accounts.
    password: String,
}

#[derive(Serialize)]
pub struct Code {
    code: String,
}

/// Makes a link to choose a new password with, which replaces an earlier one.
pub async fn create_reset(
    State(app): State<App>,
    user: User,
    Json(input): Json<NewReset>,
) -> Result<(StatusCode, Json<Code>)> {
    if !runs_server(&app.db, user.id).await? {
        return Err(Error::Forbidden(
            "Only whoever runs this server can do that",
        ));
    }
    auth::confirm(&app, &user, input.password).await?;
    let name_key = input.name.trim().to_lowercase();
    let person = users(&app.db)
        .find_one(doc! { "name_key": name_key })
        .await?
        .ok_or(Error::NotFound("There is no account with that name"))?;
    if person._id == user.id {
        return Err(Error::Invalid("This is only for the accounts of others"));
    }
    let code = random_hex::<16>().map_err(Error::Internal)?;
    let lifetime = Duration::from_secs(RESET_HOURS * 60 * 60);
    cancel_resets(&app.db, person._id).await?;
    resets(&app.db)
        .insert_one(ResetDoc {
            _id: digest(&code),
            user_id: person._id,
            expires_at: DateTime::now().saturating_add_duration(lifetime),
        })
        .await?;
    tracing::info!(
        "{} made a password reset link for {}",
        user.name,
        person.name
    );
    Ok((StatusCode::CREATED, Json(Code { code })))
}

/// Links that nobody has used yet stop working.
pub async fn cancel_resets(db: &Database, user: ObjectId) -> mongodb::error::Result<()> {
    resets(db).delete_many(doc! { "user_id": user }).await?;
    Ok(())
}

const BAD_RESET: Error =
    Error::Forbidden("This link was used already or is too old. Ask for a new one");

fn valid_reset(code: &str) -> Document {
    doc! { "_id": digest(code.trim()), "expires_at": { "$gt": DateTime::now() } }
}

#[derive(Deserialize)]
pub struct OpenReset {
    code: String,
}

#[derive(Serialize)]
pub struct ResetFor {
    name: String,
}

/// Whose password a link is for. Does not use it up.
pub async fn check_reset(
    State(app): State<App>,
    Json(input): Json<OpenReset>,
) -> Result<Json<ResetFor>> {
    let reset = resets(&app.db).find_one(valid_reset(&input.code)).await?;
    let id = reset.ok_or(BAD_RESET)?.user_id;
    let user = users(&app.db).find_one(doc! { "_id": id }).await?;
    let name = user.ok_or(BAD_RESET)?.name;
    Ok(Json(ResetFor { name }))
}

#[derive(Deserialize)]
pub struct UseReset {
    code: String,
    password: String,
}

/// Sets a new password with a link, and signs in.
pub async fn use_reset(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<UseReset>,
) -> Result<Response> {
    auth::check_new_password(&input.password)?;
    // Before the slow hashing, which not everyone should be able to cause.
    if resets(&app.db)
        .find_one(valid_reset(&input.code))
        .await?
        .is_none()
    {
        return Err(BAD_RESET);
    }
    let hash = auth::hash_password(&app, input.password).await?;
    // This is atomic, so a link cannot be used twice.
    let reset = resets(&app.db)
        .find_one_and_delete(valid_reset(&input.code))
        .await?
        .ok_or(BAD_RESET)?;
    let user = auth::set_password(&app, reset.user_id, hash, None).await?;
    auth::start_session(&app, &headers, StatusCode::OK, user._id, user.name).await
}

#[derive(Deserialize)]
pub struct Confirmation {
    password: String,
}

#[derive(Serialize)]
pub struct Codes {
    codes: Vec<String>,
}

/// Makes new recovery codes, and the old ones stop working. This is the only time that they
/// can be seen.
pub async fn create_codes(
    State(app): State<App>,
    user: User,
    Json(input): Json<Confirmation>,
) -> Result<Json<Codes>> {
    auth::confirm(&app, &user, input.password).await?;
    let codes = (0..RECOVERY_CODES)
        .map(|_| new_code())
        .collect::<anyhow::Result<Vec<_>>>()
        .map_err(Error::Internal)?;
    let hashes: Vec<String> = codes.iter().map(|code| code_hash(code)).collect();
    users(&app.db)
        .update_one(
            doc! { "_id": user.id },
            doc! { "$set": { "recovery_codes": hashes } },
        )
        .await?;
    Ok(Json(Codes { codes }))
}

#[derive(Serialize)]
pub struct Security {
    /// How many recovery codes are left.
    recovery_codes: usize,
}

pub async fn security(State(app): State<App>, user: User) -> Result<Json<Security>> {
    let account = auth::account(&app.db, user.id).await?;
    Ok(Json(Security {
        recovery_codes: account.recovery_codes.len(),
    }))
}

#[derive(Deserialize)]
pub struct Recovery {
    name: String,
    code: String,
    password: String,
}

/// Sets a new password with a recovery code, and signs in. Attempts are not counted, because
/// the codes are too long to guess. So this also works while the name is locked.
pub async fn recover(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Recovery>,
) -> Result<Response> {
    let wrong = || Error::Unauthorized("Wrong name or recovery code");
    auth::check_new_password(&input.password)?;
    let code = code_hash(&input.code);
    let filter = doc! { "name_key": input.name.trim().to_lowercase(), "recovery_codes": &code };
    // Before the slow hashing, which not everyone should be able to cause.
    if users(&app.db).find_one(filter.clone()).await?.is_none() {
        return Err(wrong());
    }
    let hash = auth::hash_password(&app, input.password).await?;
    // This is atomic, so a code cannot be used twice.
    let user = users(&app.db)
        .find_one_and_update(filter, doc! { "$pull": { "recovery_codes": &code } })
        .await?
        .ok_or_else(wrong)?;
    let user = auth::set_password(&app, user._id, hash, None).await?;
    auth::start_session(&app, &headers, StatusCode::OK, user._id, user.name).await
}

/// 80 random bits, such as `7k2m-x0qd-93hv-tb5e`. Too many to try, so a fast hash is enough.
fn new_code() -> anyhow::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("random numbers: {e}"))?;
    let letters: Vec<u8> = bytes
        .iter()
        .map(|b| ALPHABET[usize::from(b % 32)])
        .collect();
    let groups: Vec<_> = letters.chunks(4).map(String::from_utf8_lossy).collect();
    Ok(groups.join("-"))
}

/// Forgives how people write a code down.
fn code_hash(code: &str) -> String {
    let plain: String = code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(100)
        .map(|c| match c.to_ascii_lowercase() {
            'o' => '0',
            'i' | 'l' => '1',
            c => c,
        })
        .collect();
    digest(&plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_codes() {
        let code = new_code().unwrap();
        assert_eq!(code.len(), 19);
        assert_ne!(code, new_code().unwrap());
        assert_eq!(
            code_hash(&code),
            code_hash(&code.replace('-', " ").to_uppercase())
        );
        assert_eq!(code_hash("10ab"), code_hash("lOaB"));
        assert_ne!(code_hash("10ab"), code_hash("10ac"));
    }
}
