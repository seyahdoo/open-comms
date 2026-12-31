//! Emoji and stickers that people add to their guild, and its icon.
//!
//! The guild has the list of names, and the pictures are stored on their own. Messages keep the
//! ids of the emoji in them, so that they look the same wherever they are read.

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
    preview::{outside_code, rand_id},
};

/// The largest sticker. Emoji can have half of that. The app makes pictures small before it
/// sends them, except for animations.
pub const MAX_SIZE: usize = 512 * 1024;
pub const MAX_ICON: usize = 256 * 1024;

/// What a picture is for. Emoji are written in messages, and a sticker is a message of its own.
#[derive(Clone, Copy, PartialEq)]
pub enum List {
    Emoji,
    Stickers,
}

impl List {
    /// Where a guild has them.
    pub fn field(self) -> &'static str {
        match self {
            Self::Emoji => "emoji",
            Self::Stickers => "stickers",
        }
    }

    pub fn limit(self) -> usize {
        match self {
            Self::Emoji => 100,
            Self::Stickers => 50,
        }
    }

    pub fn full(self) -> Error {
        Error::Invalid(match self {
            Self::Emoji => "A guild can have up to 100 emoji",
            Self::Stickers => "A guild can have up to 50 stickers",
        })
    }

    pub fn taken(self) -> Error {
        Error::Conflict(match self {
            Self::Emoji => "There is already an emoji with that name",
            Self::Stickers => "There is already a sticker with that name",
        })
    }

    /// What to write to the log of the guild.
    fn done(self, what: &str, picture: &Emoji) -> String {
        match self {
            Self::Emoji => format!("{what} the emoji :{}:", picture.name),
            Self::Stickers => format!("{what} the sticker {}", picture.name),
        }
    }

    pub fn missing(self) -> Error {
        Error::NotFound(match self {
            Self::Emoji => "That emoji does not exist",
            Self::Stickers => "That sticker does not exist",
        })
    }

    fn max_size(self) -> usize {
        match self {
            Self::Emoji => MAX_SIZE / 2,
            Self::Stickers => MAX_SIZE,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Emoji {
    pub id: ObjectId,
    /// Unique in the guild. Lowercase letters, digits, `_` and `-`.
    pub name: String,
}

#[derive(Clone, Serialize)]
pub struct EmojiJson {
    id: String,
    name: String,
}

impl From<&Emoji> for EmojiJson {
    fn from(e: &Emoji) -> Self {
        Self {
            id: e.id.to_hex(),
            name: e.name.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct PictureDoc {
    _id: ObjectId,
    kind: String,
    data: Binary,
}

fn pictures(db: &Database) -> Collection<PictureDoc> {
    db.collection("emoji")
}

fn is_name(name: &str) -> bool {
    (2..=32).contains(&name.len()) && name.bytes().all(is_in_name)
}

fn is_in_name(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
}

/// What the picture is, going by its first bytes.
fn kind_of(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(b"GIF8") {
        Some("image/gif")
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

#[derive(Deserialize)]
pub struct NewEmoji {
    name: String,
}

/// Adds an emoji to a guild. The body is the picture.
pub async fn add(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    Query(input): Query<NewEmoji>,
    data: Bytes,
) -> Result<(StatusCode, Json<EmojiJson>)> {
    add_to(List::Emoji, app, user, guild, input, data).await
}

pub async fn add_sticker(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    Query(input): Query<NewEmoji>,
    data: Bytes,
) -> Result<(StatusCode, Json<EmojiJson>)> {
    add_to(List::Stickers, app, user, guild, input, data).await
}

async fn add_to(
    list: List,
    app: App,
    user: User,
    guild: String,
    input: NewEmoji,
    data: Bytes,
) -> Result<(StatusCode, Json<EmojiJson>)> {
    let guild = guild::open_for_emoji(&app, &user, &guild).await?;
    let name = input.name.to_ascii_lowercase();
    if !is_name(&name) {
        return Err(Error::Invalid(
            "Use a name of 2 to 32 letters from a to z, digits, _ and -",
        ));
    }
    let id = store(&app.db, &data, list.max_size()).await?;
    let emoji = Emoji { id, name };
    if let Err(e) = guild::add_emoji(&app, guild, list, &emoji).await {
        pictures(&app.db).delete_one(doc! { "_id": id }).await?;
        return Err(e);
    }
    log::note(&app, guild, &user, list.done("added", &emoji)).await;
    Ok((StatusCode::CREATED, Json((&emoji).into())))
}

/// Keeps a picture, and returns its new id.
async fn store(db: &Database, data: &[u8], max_size: usize) -> Result<ObjectId> {
    if data.len() > max_size {
        return Err(Error::TooLarge("That picture is too large"));
    }
    let kind = kind_of(data).ok_or(Error::Invalid("The picture has to be a PNG, GIF or WebP"))?;
    let id = ObjectId::from_bytes(rand_id());
    pictures(db)
        .insert_one(PictureDoc {
            _id: id,
            kind: kind.to_owned(),
            data: Binary {
                subtype: BinarySubtype::Generic,
                bytes: data.to_vec(),
            },
        })
        .await?;
    Ok(id)
}

/// Gives a guild an icon, in place of the one it has. The body is the picture.
pub async fn set_icon(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    data: Bytes,
) -> Result<StatusCode> {
    let (guild, old) = guild::open_for_icon(&app, &user, &guild).await?;
    let id = store(&app.db, &data, MAX_ICON).await?;
    if let Err(e) = guild::replace_icon(&app, guild, old, Some(id)).await {
        pictures(&app.db).delete_one(doc! { "_id": id }).await?;
        return Err(e);
    }
    if let Some(old) = old {
        pictures(&app.db).delete_one(doc! { "_id": old }).await?;
    }
    log::note(&app, guild, &user, "changed the icon of the guild").await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_icon(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
) -> Result<StatusCode> {
    let (guild, old) = guild::open_for_icon(&app, &user, &guild).await?;
    if let Some(old) = old {
        guild::replace_icon(&app, guild, Some(old), None).await?;
        pictures(&app.db).delete_one(doc! { "_id": old }).await?;
        log::note(&app, guild, &user, "removed the icon of the guild").await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Deletes an emoji. Where it was used, its name is left.
pub async fn remove(
    State(app): State<App>,
    user: User,
    Path((guild, emoji)): Path<(String, String)>,
) -> Result<StatusCode> {
    remove_from(List::Emoji, app, user, guild, emoji).await
}

pub async fn remove_sticker(
    State(app): State<App>,
    user: User,
    Path((guild, sticker)): Path<(String, String)>,
) -> Result<StatusCode> {
    remove_from(List::Stickers, app, user, guild, sticker).await
}

async fn remove_from(
    list: List,
    app: App,
    user: User,
    guild: String,
    emoji: String,
) -> Result<StatusCode> {
    let guild = guild::open_for_emoji(&app, &user, &guild).await?;
    let id = parse_id(&emoji)?;
    let known = guild::emoji(&app.db, &[guild], list).await?;
    guild::remove_emoji(&app, guild, list, id).await?;
    if let Some(emoji) = known.iter().find(|e| e.id == id) {
        log::note(&app, guild, &user, list.done("deleted", emoji)).await;
    }
    pictures(&app.db).delete_one(doc! { "_id": id }).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Deletes the pictures of a guild that is gone.
pub async fn forget(
    db: &Database,
    ids: impl IntoIterator<Item = ObjectId>,
) -> mongodb::error::Result<()> {
    let ids = Vec::from_iter(ids);
    pictures(db)
        .delete_many(doc! { "_id": { "$in": ids } })
        .await?;
    Ok(())
}

/// Only people who see an emoji somewhere get to know its random id.
pub async fn picture(
    State(app): State<App>,
    _: User,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    let picture = pictures(&app.db)
        .find_one(doc! { "_id": parse_id(&id)? })
        .await?
        .ok_or(Error::NotFound("That emoji does not exist"))?;
    let headers = [
        (header::CONTENT_TYPE, picture.kind),
        (
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable".to_owned(),
        ),
    ];
    Ok((headers, picture.data.bytes))
}

/// The emoji in a message, which are written as `:name:`.
pub fn find(body: &str, known: &[Emoji]) -> Vec<Emoji> {
    let mut found: Vec<Emoji> = Vec::new();
    for text in outside_code(body) {
        for (at, _) in text.match_indices(':') {
            let after = &text[at + 1..];
            let Some((name, _)) = after.split_once(':') else {
                break;
            };
            let name = name.to_ascii_lowercase();
            if let Some(emoji) = known.iter().find(|e| e.name == name)
                && !found.iter().any(|e| e.name == name)
            {
                found.push(emoji.clone());
            }
        }
    }
    found
}

/// What a reaction with such an emoji is stored as.
pub fn reaction(emoji: &Emoji) -> String {
    format!("{}:{}", emoji.name, emoji.id.to_hex())
}

/// Whether a reaction could be stored like this. It becomes a field name, so nothing else may
/// get through.
pub fn is_reaction(text: &str) -> bool {
    text.split_once(':').is_some_and(|(name, id)| {
        is_name(name) && ObjectId::parse_str(id).is_ok_and(|parsed| parsed.to_hex() == id)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_emoji() {
        let known = ["party", "30", "ok-hand"].map(|name| Emoji {
            id: ObjectId::new(),
            name: name.to_owned(),
        });
        let names = |body: &str| {
            let found = find(body, &known).into_iter().map(|e| e.name);
            found.collect::<Vec<_>>().join(" ")
        };
        assert_eq!(names("a:Party::ok-hand: :party:"), "party ok-hand");
        assert_eq!(names("b:x:party: `:30:` :nope:"), "party");
        assert_eq!(names(": party: :party"), "");
    }

    #[test]
    fn reactions_are_safe_as_field_names() {
        let emoji = Emoji {
            id: ObjectId::new(),
            name: "ok_1".to_owned(),
        };
        assert!(is_reaction(&reaction(&emoji)));
        let id = emoji.id.to_hex();
        for bad in [
            "ok_1".to_owned(),
            format!("a.b:{id}"),
            format!("$ab:{id}"),
            format!("ok:{id}.x"),
        ] {
            assert!(!is_reaction(&bad), "{bad}");
        }
    }
}
