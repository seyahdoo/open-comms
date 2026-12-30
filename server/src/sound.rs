//! The soundboard of a guild: short sounds that people can play to everyone in a call.
//!
//! As with emoji, the guild has the list, and the sounds are stored on their own. A sound does
//! not go through the call. The apps are told to play it, and load it once.

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::{StatusCode, header},
    response::IntoResponse,
};
use bson::{Binary, doc, oid::ObjectId, spec::BinarySubtype};
use mongodb::{Collection, Database};
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::User,
    chat::parse_id,
    error::{Error, Result},
    guild, log,
    preview::rand_id,
    sfu::Command,
};

/// The app turns every sound into WAV with one channel, 32,000 samples per second and 16 bits
/// each. This has room for 10 seconds of it.
pub const MAX_SIZE: usize = 640 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sound {
    pub id: ObjectId,
    pub name: String,
    /// Unique in the guild.
    pub name_key: String,
}

#[derive(Clone, Serialize)]
pub struct SoundJson {
    id: String,
    name: String,
}

impl From<&Sound> for SoundJson {
    fn from(s: &Sound) -> Self {
        Self {
            id: s.id.to_hex(),
            name: s.name.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct SoundDoc {
    _id: ObjectId,
    data: Binary,
}

fn sounds(db: &Database) -> Collection<SoundDoc> {
    db.collection("sounds")
}

fn is_wav(data: &[u8]) -> bool {
    data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WAVE")
}

#[derive(Deserialize)]
pub struct NewSound {
    name: String,
}

/// Adds a sound to a guild. The body is the sound.
pub async fn add(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    Query(input): Query<NewSound>,
    data: Bytes,
) -> Result<(StatusCode, Json<SoundJson>)> {
    let guild = guild::open_for_emoji(&app, &user, &guild).await?;
    let name = input.name.trim();
    if !(1..=32).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a name of 1 to 32 characters"));
    }
    if data.len() > MAX_SIZE {
        return Err(Error::TooLarge("Sounds can be up to 10 seconds long"));
    }
    if !is_wav(&data) {
        return Err(Error::Invalid("Sounds have to be WAV"));
    }
    let id = ObjectId::from_bytes(rand_id());
    sounds(&app.db)
        .insert_one(SoundDoc {
            _id: id,
            data: Binary {
                subtype: BinarySubtype::Generic,
                bytes: data.to_vec(),
            },
        })
        .await?;
    let sound = Sound {
        id,
        name: name.to_owned(),
        name_key: name.to_lowercase(),
    };
    if let Err(e) = guild::add_sound(&app, guild, &sound).await {
        sounds(&app.db).delete_one(doc! { "_id": id }).await?;
        return Err(e);
    }
    let what = format!("added the sound {}", sound.name);
    log::note(&app, guild, &user, what).await;
    Ok((StatusCode::CREATED, Json((&sound).into())))
}

pub async fn remove(
    State(app): State<App>,
    user: User,
    Path((guild, sound)): Path<(String, String)>,
) -> Result<StatusCode> {
    let guild = guild::open_for_emoji(&app, &user, &guild).await?;
    let id = parse_id(&sound)?;
    let name = guild::remove_sound(&app, guild, id).await?;
    log::note(&app, guild, &user, format!("deleted the sound {name}")).await;
    sounds(&app.db).delete_one(doc! { "_id": id }).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// For a guild that is being deleted.
pub async fn forget(db: &Database, gone: &[Sound]) -> mongodb::error::Result<()> {
    let ids: Vec<ObjectId> = gone.iter().map(|sound| sound.id).collect();
    sounds(db)
        .delete_many(doc! { "_id": { "$in": ids } })
        .await?;
    Ok(())
}

/// Only people in the guild get to know the random id of a sound.
pub async fn download(
    State(app): State<App>,
    _: User,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    let sound = sounds(&app.db)
        .find_one(doc! { "_id": parse_id(&id)? })
        .await?
        .ok_or(Error::NotFound("That sound does not exist"))?;
    let headers = [
        (header::CONTENT_TYPE, "audio/wav"),
        (
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        ),
    ];
    Ok((headers, sound.data.bytes))
}

/// Plays a sound to everyone in the call that this client is in.
pub async fn play(app: &App, session: u64, sound_id: String) -> Result<()> {
    let Some(guild_id) = app.sfu.guild_of(session) else {
        return Ok(());
    };
    if guild::has_sound(&app.db, guild_id, parse_id(&sound_id)?).await? {
        app.sfu.send(Command::PlaySound {
            session,
            guild_id,
            sound_id,
        });
    }
    Ok(())
}
