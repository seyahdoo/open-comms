//! Files that people attach to messages.
//!
//! They are in the database, cut into pieces, so that a copy of the database is a copy of
//! everything. A file is uploaded on its own and belongs to nobody but the uploader until it is
//! sent with a message. From then on it is there for everyone who can see the message.

use std::{ops::Range, time::Duration};

use axum::{
    Json,
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use bson::{Binary, DateTime, Document, doc, oid::ObjectId, spec::BinarySubtype};
use futures_util::{StreamExt, TryStreamExt, stream};
use mongodb::{Collection, Database, IndexModel, options::IndexOptions};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::{
    App,
    auth::User,
    chat::{check_can_write, open_channel, parse_id},
    error::{Error, Result},
    preview::rand_id,
};

const PIECE: usize = 1024 * 1024;
pub const MAX_PER_MESSAGE: usize = 10;
/// How many files someone can have uploaded without sending them.
const MAX_WAITING: u64 = 30;
/// After this, files that were not sent are deleted.
const KEEP_WAITING: Duration = Duration::from_secs(24 * 60 * 60);
const CLEAN_EVERY: Duration = Duration::from_secs(60 * 60);
/// What browsers may show by themselves. None of these can contain scripts.
const SAFE: [&str; 19] = [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/avif",
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "audio/mpeg",
    "audio/mp4",
    "audio/x-m4a",
    "audio/aac",
    "audio/ogg",
    "audio/webm",
    "audio/wav",
    "audio/x-wav",
    "audio/flac",
    "audio/x-flac",
    "text/plain",
];

/// A file as part of a message.
#[derive(Clone, Serialize, Deserialize)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    /// Such as `image/png`, as the browser of the uploader sees it.
    kind: String,
    size: i64,
    /// Of pictures and videos, so that their place can be kept free.
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    /// Hidden until someone wants to see it. Chosen when it is sent.
    #[serde(default)]
    pub spoiler: bool,
}

#[derive(Serialize, Deserialize)]
struct FileDoc {
    _id: ObjectId,
    owner_id: ObjectId,
    channel_id: ObjectId,
    /// Null until it is sent.
    message_id: Option<ObjectId>,
    /// Null until all of it is there.
    file: Option<Attachment>,
    created_at: DateTime,
}

#[derive(Serialize, Deserialize)]
struct PieceDoc {
    file_id: ObjectId,
    n: i64,
    data: Binary,
}

fn files(db: &Database) -> Collection<FileDoc> {
    db.collection("files")
}

fn pieces(db: &Database) -> Collection<PieceDoc> {
    db.collection("file_pieces")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    for keys in [
        doc! { "message_id": 1, "created_at": 1 },
        doc! { "channel_id": 1 },
    ] {
        files(db)
            .create_index(IndexModel::builder().keys(keys).build())
            .await?;
    }
    pieces(db)
        .create_index(
            IndexModel::builder()
                .keys(doc! { "file_id": 1, "n": 1 })
                .options(IndexOptions::builder().unique(true).build())
                .build(),
        )
        .await?;
    let db = db.clone();
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(CLEAN_EVERY);
        loop {
            timer.tick().await;
            let old = DateTime::from_system_time(std::time::SystemTime::now() - KEEP_WAITING);
            let filter = doc! { "message_id": null, "created_at": { "$lt": old } };
            if let Err(e) = forget(&db, filter).await {
                warn!("cannot delete files that were not sent: {e}");
            }
        }
    });
    Ok(())
}

#[derive(Deserialize)]
pub struct NewFile {
    name: String,
    width: Option<u32>,
    height: Option<u32>,
}

/// Stores a file that is about to be sent to a channel. The body is the file itself.
pub async fn upload(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Query(input): Query<NewFile>,
    headers: HeaderMap,
    body: Body,
) -> Result<(StatusCode, Json<Attachment>)> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?;
    check_can_write(&app, &channel, user.id).await?;
    let too_large = Error::TooLarge("That file is too large");
    let announced = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    if announced.is_some_and(|size| size > app.max_upload) {
        return Err(too_large);
    }
    let waiting = doc! { "owner_id": user.id, "message_id": null };
    if files(&app.db).count_documents(waiting).await? >= MAX_WAITING {
        return Err(Error::TooMany(
            "You have uploaded many files without sending them. Send some first or try again tomorrow",
        ));
    }

    let id = ObjectId::from_bytes(rand_id());
    // From here on, the file is found and deleted when it does not arrive as a whole.
    files(&app.db)
        .insert_one(FileDoc {
            _id: id,
            owner_id: user.id,
            channel_id: channel._id,
            message_id: None,
            file: None,
            created_at: DateTime::now(),
        })
        .await?;
    let size = match store(&app, id, body).await {
        Ok(Some(size)) if size > 0 => size,
        outcome => {
            forget(&app.db, doc! { "_id": id }).await?;
            return Err(match outcome {
                Ok(Some(_)) => Error::Invalid("That file is empty"),
                Ok(None) => too_large,
                Err(e) => e,
            });
        }
    };
    let kind = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| (3..=100).contains(&v.len()))
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let side = |length: Option<u32>| length.filter(|l| (1..=50_000).contains(l));
    let file = Attachment {
        id: id.to_hex(),
        name: file_name(&input.name),
        kind,
        size,
        width: side(input.width),
        height: side(input.height),
        spoiler: false,
    };
    let stored = bson::serialize_to_bson(&file).map_err(|e| Error::Internal(e.into()))?;
    files(&app.db)
        .update_one(doc! { "_id": id }, doc! { "$set": { "file": stored } })
        .await?;
    Ok((StatusCode::CREATED, Json(file)))
}

/// Returns how large it was, or nothing when that is too much.
async fn store(app: &App, id: ObjectId, body: Body) -> Result<Option<i64>> {
    let mut stream = body.into_data_stream();
    let mut piece: Vec<u8> = Vec::new();
    let (mut size, mut n) = (0u64, 0);
    loop {
        let chunk = stream.next().await.transpose();
        let chunk = chunk.map_err(|_| Error::Invalid("The upload was cut off"))?;
        if let Some(chunk) = &chunk {
            size += chunk.len() as u64;
            if size > app.max_upload {
                return Ok(None);
            }
            piece.extend_from_slice(chunk);
        }
        // All pieces but the last have the same size, so that any position can be found.
        while piece.len() >= PIECE || (chunk.is_none() && !piece.is_empty()) {
            let rest = piece.split_off(piece.len().min(PIECE));
            let bytes = std::mem::replace(&mut piece, rest);
            let data = Binary {
                subtype: BinarySubtype::Generic,
                bytes,
            };
            pieces(&app.db)
                .insert_one(PieceDoc {
                    file_id: id,
                    n,
                    data,
                })
                .await?;
            n += 1;
        }
        if chunk.is_none() {
            return Ok(Some(size as i64));
        }
    }
}

/// Without folders and characters that would confuse people or systems.
fn file_name(name: &str) -> String {
    let name = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let name: String = name
        .chars()
        // These can make a name look like it has another ending.
        .filter(|c| !c.is_control() && !('\u{202a}'..='\u{202e}').contains(c))
        .filter(|c| !('\u{2066}'..='\u{2069}').contains(c))
        .collect();
    let name = name.trim();
    if name.is_empty() {
        return "file".to_owned();
    }
    let length = name.chars().count();
    if length <= 150 {
        return name.to_owned();
    }
    // The end says what kind of file it is.
    let start: String = name.chars().take(100).collect();
    let end: String = name.chars().skip(length - 49).collect();
    format!("{start}…{end}")
}

/// Makes uploaded files part of a message. They have to be from the same person, for the same
/// channel, and not part of another message.
pub async fn attach(
    db: &Database,
    user: ObjectId,
    channel: ObjectId,
    message: ObjectId,
    ids: &[String],
) -> Result<Vec<Attachment>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    if ids.len() > MAX_PER_MESSAGE {
        return Err(Error::Invalid("A message can have up to 10 files"));
    }
    let missing = || Error::NotFound("A file is no longer there. Add it again");
    let wanted: Vec<ObjectId> = ids.iter().map(|id| parse_id(id)).collect::<Result<_>>()?;
    let changed = files(db)
        .update_many(
            doc! {
                "_id": { "$in": &wanted },
                "owner_id": user,
                "channel_id": channel,
                "message_id": null,
                "file": { "$ne": null },
            },
            doc! { "$set": { "message_id": message } },
        )
        .await?;
    let found: Vec<FileDoc> = files(db)
        .find(doc! { "message_id": message })
        .await?
        .try_collect()
        .await?;
    let mut all: Vec<Attachment> = found.into_iter().filter_map(|f| f.file).collect();
    if changed.modified_count != ids.len() as u64 || all.len() != ids.len() {
        detach(db, message).await?;
        return Err(missing());
    }
    all.sort_by_key(|file| ids.iter().position(|id| *id == file.id));
    Ok(all)
}

/// Copies the files of a message for another one, which may be in another channel. Each message
/// has its own, so that deleting one does not take them from the other.
pub async fn copy(
    db: &Database,
    user: ObjectId,
    channel: ObjectId,
    message: ObjectId,
    originals: &[Attachment],
) -> Result<Vec<Attachment>> {
    let mut copies = Vec::new();
    for original in originals {
        let id = ObjectId::from_bytes(rand_id());
        let copy = Attachment {
            id: id.to_hex(),
            ..original.clone()
        };
        // Stays without a message until everything is there, so that it is deleted if not.
        let mut doc = FileDoc {
            _id: id,
            owner_id: user,
            channel_id: channel,
            message_id: None,
            file: None,
            created_at: DateTime::now(),
        };
        files(db).insert_one(&doc).await?;
        doc.file = Some(copy.clone());
        // Inside the database, because the pieces can be large.
        pieces(db)
            .aggregate([
                doc! { "$match": { "file_id": parse_id(&original.id)? } },
                doc! { "$project": { "_id": 0, "file_id": { "$literal": id }, "n": 1, "data": 1 } },
                doc! { "$merge": { "into": "file_pieces" } },
            ])
            .await?;
        files(db).replace_one(doc! { "_id": id }, &doc).await?;
        copies.push(copy);
    }
    let ids: Vec<ObjectId> = copies
        .iter()
        .map(|file| parse_id(&file.id))
        .collect::<Result<_>>()?;
    files(db)
        .update_many(
            doc! { "_id": { "$in": ids } },
            doc! { "$set": { "message_id": message } },
        )
        .await?;
    Ok(copies)
}

/// Gives the files back to the uploader when the message could not be sent.
pub async fn detach(db: &Database, message: ObjectId) -> mongodb::error::Result<()> {
    files(db)
        .update_many(
            doc! { "message_id": message },
            doc! { "$set": { "message_id": null } },
        )
        .await?;
    Ok(())
}

/// Deletes a file that was not sent.
pub async fn discard(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let own = doc! { "_id": parse_id(&id)?, "owner_id": user.id, "message_id": null };
    forget(&app.db, own).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn forget_message(db: &Database, message: ObjectId) -> mongodb::error::Result<()> {
    forget(db, doc! { "message_id": message }).await
}

/// Files that someone uploaded and did not send.
pub async fn forget_waiting(db: &Database, owner: ObjectId) -> mongodb::error::Result<()> {
    forget(db, doc! { "owner_id": owner, "message_id": null }).await
}

pub async fn forget_channel(db: &Database, channel: ObjectId) -> mongodb::error::Result<()> {
    forget(db, doc! { "channel_id": channel }).await
}

async fn forget(db: &Database, filter: Document) -> mongodb::error::Result<()> {
    let ids: Vec<ObjectId> = files(db)
        .find(filter)
        .await?
        .map_ok(|file| file._id)
        .try_collect()
        .await?;
    if ids.is_empty() {
        return Ok(());
    }
    pieces(db)
        .delete_many(doc! { "file_id": { "$in": &ids } })
        .await?;
    files(db)
        .delete_many(doc! { "_id": { "$in": ids } })
        .await?;
    Ok(())
}

#[derive(Deserialize)]
pub struct Download {
    /// Whether to save it instead of showing it.
    #[serde(default)]
    save: bool,
}

pub async fn download(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Query(input): Query<Download>,
    headers: HeaderMap,
) -> Result<Response> {
    let missing = || Error::NotFound("That file does not exist");
    let doc = files(&app.db)
        .find_one(doc! { "_id": parse_id(&id)? })
        .await?
        .ok_or_else(missing)?;
    if doc.message_id.is_none() && doc.owner_id != user.id {
        return Err(missing());
    }
    match open_channel(&app, &user, doc.channel_id).await {
        Err(Error::NotFound(_)) => return Err(missing()),
        found => found?,
    };
    let file = doc.file.ok_or_else(missing)?;

    let size = file.size as u64;
    let wanted = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let range = match wanted.map(|text| parse_range(text, size)) {
        None | Some(Wanted::All) => None,
        Some(Wanted::Part(range)) => Some(range),
        Some(Wanted::Nothing) => {
            return response(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .map_err(|e| Error::Internal(e.into()));
        }
    };
    let safe = SAFE.contains(&file.kind.as_str());
    // Browsers only guess the character set of text otherwise.
    let kind = match file.kind.as_str() {
        "text/plain" => "text/plain; charset=utf-8",
        kind if safe => kind,
        _ => "application/octet-stream",
    };
    let shown = if safe && !input.save {
        "inline"
    } else {
        "attachment"
    };
    let mut answer = response(if range.is_some() {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    })
    .header(header::CONTENT_TYPE, kind)
    .header(
        header::CONTENT_DISPOSITION,
        format!("{shown}; filename*=UTF-8''{}", percent_encode(&file.name)),
    );
    if let Some(range) = &range {
        let part = format!("bytes {}-{}/{size}", range.start, range.end - 1);
        answer = answer.header(header::CONTENT_RANGE, part);
    }
    let range = range.unwrap_or(0..size);
    answer
        .header(header::CONTENT_LENGTH, range.end - range.start)
        .body(Body::from_stream(read(app.db.clone(), doc._id, range)))
        .map_err(|e| Error::Internal(e.into()))
}

fn response(status: StatusCode) -> axum::http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        // What a file contains never changes.
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        // If a browser does show something it should not, it cannot act as this app.
        .header(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
            ),
        )
}

fn read(
    db: Database,
    file: ObjectId,
    range: Range<u64>,
) -> impl stream::Stream<Item = std::io::Result<Vec<u8>>> {
    stream::try_unfold(range, move |range| {
        let db = db.clone();
        async move {
            if range.is_empty() {
                return Ok(None);
            }
            let n = range.start / PIECE as u64;
            let piece = pieces(&db)
                .find_one(doc! { "file_id": file, "n": n as i64 })
                .await
                .map_err(std::io::Error::other)?
                .ok_or_else(|| std::io::Error::other("a piece of the file is missing"))?;
            let first = n * PIECE as u64;
            let mut data = piece.data.bytes;
            data.truncate((range.end - first).min(PIECE as u64) as usize);
            data.drain(..data.len().min((range.start - first) as usize));
            if data.is_empty() {
                return Err(std::io::Error::other("a piece of the file is too short"));
            }
            let next = range.start + data.len() as u64..range.end;
            Ok(Some((data, next)))
        }
    })
}

#[derive(Debug, PartialEq)]
enum Wanted {
    All,
    Part(Range<u64>),
    Nothing,
}

/// Videos are loaded in parts. Asking for several at once is allowed, but so is answering with
/// everything.
fn parse_range(text: &str, size: u64) -> Wanted {
    let Some((first, last)) = text
        .strip_prefix("bytes=")
        .and_then(|range| range.split_once('-'))
    else {
        return Wanted::All;
    };
    let (start, end) = match (first.trim().parse::<u64>(), last.trim().parse::<u64>()) {
        (Ok(first), Ok(last)) if first <= last => (first, last.saturating_add(1).min(size)),
        (Ok(first), Err(_)) if last.trim().is_empty() => (first, size),
        (Err(_), Ok(length)) if first.trim().is_empty() => (size.saturating_sub(length), size),
        _ => return Wanted::All,
    };
    if start >= end {
        return Wanted::Nothing;
    }
    Wanted::Part(start..end)
}

/// For a header, see RFC 8187.
fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b if b.is_ascii_alphanumeric() || b"-._~".contains(&b) => (b as char).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        let check = |text| parse_range(text, 100);
        assert_eq!(check("bytes=0-9"), Wanted::Part(0..10));
        assert_eq!(check("bytes=90-200"), Wanted::Part(90..100));
        assert_eq!(check("bytes=90-"), Wanted::Part(90..100));
        assert_eq!(check("bytes=-10"), Wanted::Part(90..100));
        assert_eq!(check("bytes=-500"), Wanted::Part(0..100));
        assert_eq!(check("bytes=100-"), Wanted::Nothing);
        assert_eq!(check("bytes=-0"), Wanted::Nothing);
        for all in ["bytes=9-0", "bytes=0-1,5-6", "lines=1-2", "bytes=x-y", ""] {
            assert_eq!(check(all), Wanted::All, "{all}");
        }
    }

    #[test]
    fn names() {
        assert_eq!(file_name("C:\\photos\\Ö 1.png"), "Ö 1.png");
        assert_eq!(file_name("../../etc/passwd"), "passwd");
        assert_eq!(file_name("a\u{202e}gnp.exe\n"), "agnp.exe");
        assert_eq!(file_name(" / "), "file");
        assert!(file_name(&format!("{}.pdf", "x".repeat(999))).ends_with("x.pdf"));
        assert_eq!(percent_encode("Ö 1.png"), "%C3%96%201.png");
    }
}
