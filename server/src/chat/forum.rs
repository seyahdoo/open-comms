//! Forums: the list of posts, and the tags that they are sorted by.

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use bson::{doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::Database;
use serde::{Deserialize, Serialize};

use super::{
    ChannelDoc, ChannelKind, Message, MessageDoc, PAGE, Page, change_message, channel_of,
    check_allowed, check_not_archived, messages, open_channel, parse_id, show_message, turn,
};
use crate::{
    App,
    auth::User,
    error::{Error, Result},
    guild::Permission,
};

/// How many a forum can have.
const MAX_TAGS: usize = 20;
/// How many a post can have.
const MAX_CHOSEN: usize = 5;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Tag {
    id: ObjectId,
    name: String,
}

#[derive(Clone, Serialize)]
pub struct TagJson {
    id: String,
    name: String,
}

impl From<&Tag> for TagJson {
    fn from(tag: &Tag) -> Self {
        Self {
            id: tag.id.to_hex(),
            name: tag.name.clone(),
        }
    }
}

#[derive(Deserialize)]
pub struct NewTag {
    /// Missing for one that is new.
    id: Option<String>,
    name: String,
}

/// The tags that a forum should have, which may keep some that it has.
pub fn valid_tags(wanted: Vec<NewTag>, there: &[Tag]) -> Result<Vec<Tag>> {
    if wanted.len() > MAX_TAGS {
        return Err(Error::Invalid("A forum can have up to 20 tags"));
    }
    let mut tags: Vec<Tag> = Vec::new();
    for new in wanted {
        let name = new.name.trim();
        if !(1..=30).contains(&name.chars().count()) || name.chars().any(char::is_control) {
            return Err(Error::Invalid("Use a tag of 1 to 30 characters"));
        }
        let id = match new.id {
            None => ObjectId::new(),
            Some(id) => {
                let known = there.iter().find(|t| t.id.to_hex() == id);
                let known = known.ok_or(Error::Conflict(
                    "Someone else just deleted that tag. Try again",
                ))?;
                known.id
            }
        };
        let same = |t: &Tag| t.id == id || t.name.to_lowercase() == name.to_lowercase();
        if tags.iter().any(same) {
            return Err(Error::Conflict("There is already a tag with that name"));
        }
        tags.push(Tag {
            id,
            name: name.to_owned(),
        });
    }
    Ok(tags)
}

/// Checks the tags that someone chose for a post.
pub fn tags_in(channel: &ChannelDoc, chosen: &[String]) -> Result<Vec<ObjectId>> {
    let mut tags = Vec::new();
    for id in chosen {
        let found = channel.tags.iter().find(|t| t.id.to_hex() == *id);
        let tag = found.ok_or(Error::NotFound("That tag does not exist"))?.id;
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    if tags.len() > MAX_CHOSEN {
        return Err(Error::Invalid("A post can have up to 5 tags"));
    }
    Ok(tags)
}

/// Takes tags that are gone from all posts. The app already shows them without.
pub async fn forget_tags(
    db: &Database,
    before: &ChannelDoc,
    after: &ChannelDoc,
) -> mongodb::error::Result<()> {
    let stays = |tag: &&Tag| !after.tags.iter().any(|t| t.id == tag.id);
    let gone: Vec<ObjectId> = before.tags.iter().filter(stays).map(|t| t.id).collect();
    if gone.is_empty() {
        return Ok(());
    }
    messages(db)
        .update_many(
            doc! { "channel_id": after._id, "tags": { "$in": &gone } },
            doc! { "$pull": { "tags": { "$in": &gone } } },
        )
        .await?;
    Ok(())
}

#[derive(Deserialize)]
pub struct Chosen {
    tags: Vec<String>,
}

/// Changes the tags of a post: its author can, and those who manage channels.
pub async fn set_tags(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Chosen>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = channel_of(&app, &user, id).await?;
    check_not_archived(&channel)?;
    let post = messages(&app.db).find_one(doc! { "_id": id }).await?;
    let post = post.filter(|m| m.title.is_some());
    let post = post.ok_or(Error::Invalid("Only posts in forums have tags"))?;
    let what = if post.author_id == user.id {
        Permission::Write
    } else {
        Permission::ManageChannels
    };
    check_allowed(&app, &channel, user.id, what).await?;
    let tags = tags_in(&channel, &input.tags)?;
    let set = doc! { "$set": { "tags": tags } };
    let _turn = turn(id).await;
    let post = change_message(&app, id, None, set).await?;
    show_message(&app, channel.audience(), post);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Sort {
    /// Those with the newest messages first.
    #[default]
    Active,
    /// The newest posts first.
    New,
    /// Those with the most replies first.
    Replies,
}

#[derive(Deserialize)]
pub struct Wanted {
    #[serde(default)]
    sort: Sort,
    /// Only posts with this tag.
    tag: Option<String>,
    /// Where the last page ended. When sorted by activity, this is the newest message in the
    /// last post, and otherwise the last post itself.
    before: Option<String>,
    /// How many replies that post had, when sorted by them.
    replies: Option<i64>,
}

pub async fn list_posts(
    State(app): State<App>,
    user: User,
    Path(channel): Path<String>,
    Query(wanted): Query<Wanted>,
) -> Result<Json<Page>> {
    let channel = open_channel(&app, &user, parse_id(&channel)?).await?;
    if channel.kind != ChannelKind::Forum {
        return Err(Error::Invalid("This is not a forum"));
    }
    let mut filter = doc! {
        "channel_id": channel._id,
        "root_id": null,
        "active": { "$ne": null },
        "$nor": [{ "deleted": true, "reply_count": 0 }],
    };
    if let Some(tag) = &wanted.tag {
        filter.insert("tags", parse_id(tag)?);
    }
    if let Some(before) = &wanted.before {
        let before = parse_id(before)?;
        match wanted.sort {
            Sort::Active => filter.insert("active", doc! { "$ne": null, "$lt": before }),
            Sort::New => filter.insert("_id", doc! { "$lt": before }),
            Sort::Replies => {
                let count = wanted.replies.unwrap_or_default();
                let fewer = doc! { "reply_count": { "$lt": count } };
                let older = doc! { "reply_count": count, "_id": { "$lt": before } };
                filter.insert("$or", vec![fewer, older])
            }
        };
    }
    let order = match wanted.sort {
        Sort::Active => doc! { "active": -1 },
        Sort::New => doc! { "_id": -1 },
        Sort::Replies => doc! { "reply_count": -1, "_id": -1 },
    };
    let mut found: Vec<MessageDoc> = messages(&app.db)
        .find(filter)
        .sort(order)
        .limit(PAGE as i64 + 1)
        .await?
        .try_collect()
        .await?;
    let has_more = found.len() > PAGE;
    found.truncate(PAGE);
    Ok(Json(Page {
        messages: found.into_iter().map(Message::from).collect(),
        has_more,
        has_newer: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_keep_their_ids_and_are_unique() {
        let new = |id: Option<String>, name: &str| NewTag {
            id,
            name: name.to_owned(),
        };
        let there = valid_tags(vec![new(None, " Bug "), new(None, "Idea")], &[]).unwrap();
        assert_eq!(there[0].name, "Bug");
        let id = there[0].id;
        let after = valid_tags(vec![new(Some(id.to_hex()), "Problem")], &there).unwrap();
        assert_eq!((after.len(), after[0].id), (1, id));
        for bad in [
            vec![new(None, "Bug"), new(None, "bug")],
            vec![new(None, " ")],
            vec![new(Some(ObjectId::new().to_hex()), "Gone")],
            vec![new(Some(id.to_hex()), "a"), new(Some(id.to_hex()), "b")],
        ] {
            assert!(valid_tags(bad, &there).is_err());
        }
    }
}
