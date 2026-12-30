//! Two-factor sign-in: after the password, a code from an authenticator app (TOTP, RFC 6238),
//! or one of the recovery codes.
//!
//! With it on, everything that opens an account takes two different things. So a recovery code
//! can stand in for the app or for the password, but not for both at once.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_lc_rs::hmac;
use axum::{Json, extract::State, http::StatusCode};
use bson::doc;
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::{self, User, UserDoc, users},
    error::{Error, Result},
    recovery,
};

const STEP: Duration = Duration::from_secs(30);
const BASE32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

#[derive(Serialize, Deserialize)]
pub struct SecondFactor {
    /// Shared with the app, in Base32. It cannot be hashed, because every check needs it.
    secret: String,
    /// The time step of the last code that was used, so that none works twice.
    last_step: i64,
}

/// Asks for the code, in place of the signed-in user.
#[derive(Serialize)]
pub struct Needed {
    second_factor: bool,
}

pub const NEEDED: Json<Needed> = Json(Needed {
    second_factor: true,
});

/// Checks a code of someone who has this turned on, and uses it up. The caller counts attempts.
pub async fn check(app: &App, user: &UserDoc, code: &str, or_recovery_code: bool) -> Result<()> {
    let Some(second) = &user.second_factor else {
        return Ok(());
    };
    if or_recovery_code && recovery::use_code(&app.db, user._id, code).await? {
        return Ok(());
    }
    let step = matching_step(&second.secret, code, now()).ok_or(WRONG)?;
    let used = users(&app.db)
        .update_one(
            doc! {
                "_id": user._id,
                "second_factor.secret": &second.secret,
                "second_factor.last_step": { "$lt": step },
            },
            doc! { "$set": { "second_factor.last_step": step } },
        )
        .await?;
    if used.matched_count == 0 {
        return Err(Error::Invalid(
            "That code was used already. Wait for the next one",
        ));
    }
    Ok(())
}

const WRONG: Error = Error::Invalid("That code is wrong");

#[derive(Serialize)]
pub struct Setup {
    /// For typing it into the app.
    secret: String,
    /// For the QR code.
    uri: String,
}

/// Makes a secret for the app. Nothing changes until a code proves that the app has it.
pub async fn set_up(
    State(app): State<App>,
    user: User,
    Json(input): Json<auth::Confirmation>,
) -> Result<Json<Setup>> {
    let account = auth::confirm(&app, &user, input).await?;
    if account.second_factor.is_some() {
        return Err(ALREADY_ON);
    }
    let secret = new_secret().map_err(Error::Internal)?;
    users(&app.db)
        .update_one(
            doc! { "_id": user.id },
            doc! { "$set": { "new_second_factor": &secret } },
        )
        .await?;
    let mut uri = url::Url::parse("otpauth://totp/").expect("valid address");
    uri.set_path(&format!("/Open Comms:{}", user.name));
    uri.set_query(Some(&format!("secret={secret}&issuer=Open%20Comms")));
    Ok(Json(Setup {
        secret,
        uri: uri.into(),
    }))
}

const ALREADY_ON: Error = Error::Conflict("Two-factor sign-in is already on");

#[derive(Deserialize)]
pub struct TurnOn {
    code: String,
}

/// Returns recovery codes for people who have none, so that losing the phone is not the end.
pub async fn turn_on(
    State(app): State<App>,
    user: User,
    Json(input): Json<TurnOn>,
) -> Result<Json<recovery::Codes>> {
    let account = auth::account(&app.db, user.id).await?;
    if account.second_factor.is_some() {
        return Err(ALREADY_ON);
    }
    let secret = account
        .new_second_factor
        .ok_or(Error::Invalid("Start again, to get a new QR code"))?;
    let step = matching_step(&secret, &input.code, now()).ok_or(WRONG)?;
    let changed = users(&app.db)
        .update_one(
            doc! { "_id": user.id, "new_second_factor": &secret },
            doc! {
                "$set": { "second_factor": { "secret": &secret, "last_step": step } },
                "$unset": { "new_second_factor": "" },
            },
        )
        .await?;
    if changed.matched_count == 0 {
        return Err(ALREADY_ON);
    }
    if !account.recovery_codes.is_empty() {
        return Ok(Json(recovery::Codes::default()));
    }
    Ok(Json(recovery::replace_codes(&app.db, user.id).await?))
}

pub async fn turn_off(
    State(app): State<App>,
    user: User,
    Json(input): Json<auth::Confirmation>,
) -> Result<StatusCode> {
    auth::confirm(&app, &user, input).await?;
    users(&app.db)
        .update_one(
            doc! { "_id": user.id },
            doc! { "$unset": { "second_factor": "" } },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn now() -> i64 {
    let time = SystemTime::now().duration_since(UNIX_EPOCH);
    let seconds = time.unwrap_or_default().as_secs();
    (seconds / STEP.as_secs()).cast_signed()
}

/// The time step that a code belongs to. Accepts the ones before and after the current one,
/// because clocks differ and typing takes time.
fn matching_step(secret: &str, code: &str, now: i64) -> Option<i64> {
    let code: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    let key = decode(secret)?;
    (now - 1..=now + 1).find(|step| totp(&key, *step) == code)
}

fn totp(key: &[u8], step: i64) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key);
    let tag = hmac::sign(&key, &step.to_be_bytes());
    let hash = tag.as_ref();
    let at = usize::from(hash[19] & 0xf);
    let number = u32::from_be_bytes([hash[at], hash[at + 1], hash[at + 2], hash[at + 3]]);
    format!("{:06}", (number & 0x7fff_ffff) % 1_000_000)
}

/// 160 random bits, as long as the hash, in Base32.
fn new_secret() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("random numbers: {e}"))?;
    let letters = bytes
        .iter()
        .map(|b| char::from(BASE32[usize::from(b % 32)]));
    Ok(letters.collect())
}

fn decode(base32: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let (mut bits, mut count) = (0u32, 0);
    for letter in base32.bytes() {
        let value = BASE32.iter().position(|b| *b == letter)?;
        bits = (bits << 5 | u32::try_from(value).ok()?) & 0xfff;
        count += 5;
        if count >= 8 {
            count -= 8;
            bytes.push((bits >> count & 0xff) as u8);
        }
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The secret and times are those of RFC 6238, which has two more digits.
    #[test]
    fn codes_are_those_of_the_standard() {
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        assert_eq!(decode(secret).unwrap(), b"12345678901234567890");
        for (time, code) in [
            (59, "287082"),
            (1_111_111_109, "081804"),
            (1_111_111_111, "050471"),
            (1_234_567_890, "005924"),
            (2_000_000_000, "279037"),
            (20_000_000_000, "353130"),
        ] {
            let step = time / 30;
            assert_eq!(matching_step(secret, code, step), Some(step));
        }
    }

    #[test]
    fn codes_work_for_a_short_time() {
        let secret = new_secret().unwrap();
        let key = decode(&secret).unwrap();
        assert_eq!(key.len(), 20);
        let code = totp(&key, 1000);
        let typed = format!(" {} {}", &code[..3], &code[3..]);
        assert_eq!(matching_step(&secret, &typed, 1001), Some(1000));
        assert_eq!(matching_step(&secret, &code, 999), Some(1000));
        assert_ne!(matching_step(&secret, &code, 1002), Some(1000));
        assert_eq!(matching_step(&secret, "", 1000), None);
    }
}
