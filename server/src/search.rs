//! Finds messages by the words in them, the names of their files, and what else is known of them.

use std::time::Duration;

use axum::{
    Json,
    extract::{Query, State},
};
use bson::{DateTime, Document, doc, oid::ObjectId};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::User,
    chat::{self, Message, parse_id},
    error::{Error, Result},
};

const PAGE: usize = 30;
const MAX_WORDS: usize = 10;
/// A search goes through all messages, so a very long history could keep the database busy.
const MAX_TIME: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
pub struct Search {
    /// May be empty when something else is chosen.
    #[serde(default)]
    text: String,
    /// Only in this guild.
    guild: Option<String>,
    /// Only in this channel or conversation.
    channel: Option<String>,
    /// Only messages older than this one.
    before: Option<String>,
    /// Only by this person.
    author: Option<String>,
    /// Only written at this time or later, in milliseconds.
    since: Option<i64>,
    /// Only written before this time.
    until: Option<i64>,
    /// Only messages with this in them.
    has: Option<Has>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Has {
    File,
    Picture,
    Link,
    Poll,
}

impl Has {
    fn filter(self) -> Document {
        let link = doc! { "$regex": "https?://", "$options": "i" };
        match self {
            Self::File => doc! { "files.0": { "$exists": true } },
            Self::Picture => doc! { "files.kind": { "$regex": "^image/" } },
            Self::Link => doc! { "$or": [{ "body": link.clone() }, { "forwarded.body": link }] },
            Self::Poll => doc! { "poll": { "$ne": null } },
        }
    }
}

#[derive(Serialize)]
pub struct Found {
    /// Newest first.
    messages: Vec<Message>,
    has_more: bool,
}

/// Searches in everything that the user can see. A message has to contain all of the words, but
/// they can be parts of longer ones.
pub async fn search(
    State(app): State<App>,
    user: User,
    Query(input): Query<Search>,
) -> Result<Json<Found>> {
    let words: Vec<String> = input.text.split_whitespace().map(pattern).collect();
    let mut wanted: Vec<Document> = words.iter().map(|word| has_word(word)).collect();
    if let Some(author) = &input.author {
        wanted.push(doc! { "author_id": parse_id(author)? });
    }
    if let Some(since) = input.since {
        wanted.push(doc! { "created_at": { "$gte": DateTime::from_millis(since) } });
    }
    if let Some(until) = input.until {
        wanted.push(doc! { "created_at": { "$lt": DateTime::from_millis(until) } });
    }
    wanted.extend(input.has.map(Has::filter));
    if wanted.is_empty() || words.len() > MAX_WORDS || input.text.chars().count() > 200 {
        return Err(Error::Invalid("Search for 1 to 10 words"));
    }
    let guild = input.guild.as_deref().map(parse_id).transpose()?;
    let channel = input.channel.as_deref().map(parse_id).transpose()?;
    // Asking for a channel that the user cannot see finds nothing.
    let channels: Vec<ObjectId> = chat::visible(&app.db, user.id)
        .await?
        .into_iter()
        .filter(|c| guild.is_none() || c.guild_id == guild)
        .map(|c| c._id)
        .filter(|id| channel.is_none_or(|wanted| *id == wanted))
        .collect();

    let mut filter = doc! {
        "channel_id": { "$in": channels },
        "deleted": { "$ne": true },
        "$and": wanted,
    };
    if let Some(before) = &input.before {
        filter.insert("_id", doc! { "$lt": parse_id(before)? });
    }
    let mut messages: Vec<Message> = chat::messages(&app.db)
        .find(filter)
        .sort(doc! { "_id": -1 })
        .limit(PAGE as i64 + 1)
        .max_time(MAX_TIME)
        .await?
        .map_ok(Message::from)
        .try_collect()
        .await?;
    let has_more = messages.len() > PAGE;
    messages.truncate(PAGE);
    Ok(Json(Found { messages, has_more }))
}

fn has_word(pattern: &str) -> Document {
    let find = doc! { "$regex": pattern, "$options": "i" };
    doc! { "$or": [
        { "body": find.clone() },
        { "title": find.clone() },
        { "forwarded.body": find.clone() },
        { "files.name": find.clone() },
        { "poll.options": find },
    ] }
}

/// Letters that count as the same, so that people find what they or others wrote in a hurry.
/// In Turkish, the big form of `i` is `İ` and that of `ı` is `I`.
const SAME: [&str; 11] = [
    "aàáâãäåāă",
    "cçćč",
    "eèéêëēěę",
    "gğ",
    "iıîíìïİI",
    "nñńň",
    "oöóòôõøő",
    "sşśšș",
    "uüúùûūůű",
    "yýÿ",
    "zžźż",
];

/// A regular expression for one word, in which nothing the user wrote has a special meaning.
fn pattern(word: &str) -> String {
    let mut pattern = String::new();
    for letter in word.chars() {
        // Big letters can become several small ones, such as `İ`, which is in the list itself.
        let small = letter.to_lowercase().next().unwrap_or(letter);
        let same = SAME
            .iter()
            .find(|same| same.contains(letter) || same.contains(small));
        if let Some(same) = same {
            pattern.push('[');
            pattern.push_str(same);
            pattern.extend(same.chars().flat_map(char::to_uppercase));
            pattern.push(']');
        } else {
            if letter.is_ascii_punctuation() {
                pattern.push('\\');
            }
            pattern.push(small);
        }
    }
    pattern
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns() {
        assert_eq!(pattern("b.*(d"), "b\\.\\*\\(d");
        let same = |a: &str, b: &str| assert_eq!(pattern(a), pattern(b), "{a} {b}");
        same("ISPARTA", "ısparta");
        same("İzmir", "izmir");
        same("ŞÇĞÖÜ", "scgou");
        assert_ne!(pattern("bal"), pattern("bel"));
    }
}
