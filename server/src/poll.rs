//! Polls: messages whose text is a question, with answers to choose from.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::{Bson, DateTime, doc, oid::ObjectId};
use mongodb::options::ReturnDocument;
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::User,
    chat::{self, parse_id},
    error::{Error, Result},
    later,
};

const MAX_OPTIONS: usize = 10;
const MAX_OPTION: usize = 100;
pub const MAX_QUESTION: usize = 300;

#[derive(Clone, Serialize, Deserialize)]
pub struct Poll {
    pub options: Vec<String>,
    /// Whether people can choose more than one.
    multiple: bool,
    /// Null when it goes on until someone ends it.
    closes_at: Option<DateTime>,
    /// At most one for each person.
    votes: Vec<Vote>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Vote {
    user_id: ObjectId,
    /// Places in the list of options.
    choices: Vec<u32>,
}

#[derive(Clone, Serialize)]
pub struct PollJson {
    options: Vec<OptionJson>,
    multiple: bool,
    closes_at: Option<i64>,
}

#[derive(Clone, Serialize)]
struct OptionJson {
    text: String,
    /// Who chose it.
    user_ids: Vec<String>,
}

impl From<Poll> for PollJson {
    fn from(poll: Poll) -> Self {
        let voters = |n: usize| {
            let votes = poll.votes.iter();
            let chose = votes.filter(|v| v.choices.iter().any(|c| *c as usize == n));
            chose.map(|v| v.user_id.to_hex()).collect()
        };
        Self {
            options: poll
                .options
                .iter()
                .enumerate()
                .map(|(n, text)| OptionJson {
                    text: text.clone(),
                    user_ids: voters(n),
                })
                .collect(),
            multiple: poll.multiple,
            closes_at: poll.closes_at.map(DateTime::timestamp_millis),
        }
    }
}

#[derive(Deserialize)]
pub struct NewPoll {
    options: Vec<String>,
    #[serde(default)]
    multiple: bool,
    closes_at: Option<i64>,
}

impl NewPoll {
    pub fn check(self) -> Result<Poll> {
        let mut options: Vec<String> = Vec::new();
        for option in &self.options {
            let option = option.trim();
            if !(1..=MAX_OPTION).contains(&option.chars().count())
                || option.chars().any(char::is_control)
            {
                return Err(Error::Invalid(
                    "An answer is one line of 1 to 100 characters",
                ));
            }
            let same = |other: &String| other.to_lowercase() == option.to_lowercase();
            if options.iter().any(same) {
                return Err(Error::Invalid("Two answers are the same"));
            }
            options.push(option.to_owned());
        }
        if !(2..=MAX_OPTIONS).contains(&options.len()) {
            return Err(Error::Invalid("A poll needs 2 to 10 answers"));
        }
        let closes_at = self.closes_at.map(later::time).transpose()?;
        if closes_at.is_some_and(|at| at <= DateTime::now()) {
            return Err(Error::Invalid("Choose an end that is in the future"));
        }
        Ok(Poll {
            options,
            multiple: self.multiple,
            closes_at,
            votes: Vec::new(),
        })
    }
}

#[derive(Deserialize)]
pub struct Choices {
    /// Places in the list of options. Empty to take the vote back.
    choices: Vec<u32>,
}

/// Votes, in place of what this person voted before.
pub async fn vote(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
    Json(input): Json<Choices>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = chat::channel_to_react(&app, &user, id).await?;
    let poll = poll_of(&app, id).await?;
    let mut choices = input.choices;
    choices.sort_unstable();
    choices.dedup();
    if choices.iter().any(|c| *c as usize >= poll.options.len()) {
        return Err(Error::NotFound("That answer does not exist"));
    }
    if choices.len() > 1 && !poll.multiple {
        return Err(Error::Invalid("Choose one answer"));
    }
    let own: Vec<Bson> = if choices.is_empty() {
        Vec::new()
    } else {
        let choices: Vec<i64> = choices.into_iter().map(i64::from).collect();
        vec![doc! { "user_id": user.id, "choices": choices }.into()]
    };
    // In one step, so that votes at the same moment do not replace each other.
    let others = doc! { "$filter": {
        "input": "$poll.votes",
        "cond": { "$ne": ["$$this.user_id", user.id] },
    } };
    let _turn = chat::turn(id).await;
    let changed = chat::messages(&app.db)
        .find_one_and_update(
            doc! {
                "_id": id,
                "$or": [
                    { "poll.closes_at": null },
                    { "poll.closes_at": { "$gt": DateTime::now() } },
                ],
                "deleted": { "$ne": true },
            },
            vec![doc! { "$set": { "poll.votes": { "$concatArrays": [others, own] } } }],
        )
        .return_document(ReturnDocument::After)
        .await?
        .ok_or(Error::Forbidden("This poll has ended"))?;
    chat::show_message(&app, channel.audience(), changed);
    Ok(StatusCode::NO_CONTENT)
}

/// Ends a poll right away, by whoever started it.
pub async fn close(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let id = parse_id(&id)?;
    let channel = chat::channel_of(&app, &user, id).await?;
    let poll = poll_of(&app, id).await?;
    if poll.closes_at.is_some_and(|at| at <= DateTime::now()) {
        return Ok(StatusCode::NO_CONTENT);
    }
    let end = doc! { "$set": { "poll.closes_at": DateTime::now() } };
    let _turn = chat::turn(id).await;
    let message = chat::change_message(&app, id, Some(user.id), end).await?;
    chat::show_message(&app, channel.audience(), message);
    Ok(StatusCode::NO_CONTENT)
}

async fn poll_of(app: &App, message: ObjectId) -> Result<Poll> {
    let message = chat::messages(&app.db)
        .find_one(doc! { "_id": message })
        .await?;
    let poll = message.and_then(|m| m.poll);
    poll.ok_or(Error::NotFound("That message is not a poll"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_are_checked() {
        let check = |options: &[&str], closes_at| {
            let options = options.iter().map(|o| o.to_string()).collect();
            let poll = NewPoll {
                options,
                multiple: false,
                closes_at,
            };
            poll.check()
        };
        assert_eq!(
            check(&[" Yes ", "No"], None).unwrap().options,
            ["Yes", "No"]
        );
        for bad in [&["Yes"][..], &["Yes", "yes"], &["Yes", " "], &["x"; 11]] {
            assert!(check(bad, None).is_err(), "{bad:?}");
        }
        assert!(check(&["Yes", "No"], Some(1)).is_err());
    }
}
