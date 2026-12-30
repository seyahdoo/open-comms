//! Sections: headings that a guild sorts its channels under. Their names are visible to everyone
//! in the guild, like those of groups.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bson::oid::ObjectId;
use serde::{Deserialize, Serialize};

use crate::{
    App,
    auth::User,
    chat,
    error::{Error, Result},
    guild, log,
};

const MAX_SECTIONS: usize = 50;
const MISSING: Error = Error::NotFound("That section does not exist");

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Section {
    pub id: ObjectId,
    pub name: String,
}

#[derive(Clone, Serialize)]
pub struct SectionJson {
    id: String,
    name: String,
}

impl From<&Section> for SectionJson {
    fn from(section: &Section) -> Self {
        Self {
            id: section.id.to_hex(),
            name: section.name.clone(),
        }
    }
}

/// A name that no other section has.
fn valid_name(name: &str, others: &[Section], own: Option<ObjectId>) -> Result<String> {
    let name = name.trim();
    if !(1..=40).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::Invalid("Use a section name of 1 to 40 characters"));
    }
    let same = |s: &Section| Some(s.id) != own && s.name.to_lowercase() == name.to_lowercase();
    if others.iter().any(same) {
        return Err(Error::Conflict("There is already a section with that name"));
    }
    Ok(name.to_owned())
}

fn place_of(sections: &[Section], id: &str) -> Result<usize> {
    let found = sections.iter().position(|s| s.id.to_hex() == id);
    found.ok_or(MISSING)
}

/// The id of a section of this guild.
pub fn find(sections: &[Section], id: &str) -> Result<ObjectId> {
    Ok(sections[place_of(sections, id)?].id)
}

#[derive(Deserialize)]
pub struct NewSection {
    name: String,
}

/// Adds a section below the others.
pub async fn add(
    State(app): State<App>,
    user: User,
    Path(guild): Path<String>,
    Json(input): Json<NewSection>,
) -> Result<(StatusCode, Json<SectionJson>)> {
    let guild = guild::open_for_channels(&app, &user, &guild).await?;
    let added = guild::change_sections(&app, guild, |sections| {
        if sections.len() >= MAX_SECTIONS {
            return Err(Error::Invalid("A guild can have up to 50 sections"));
        }
        let section = Section {
            id: ObjectId::new(),
            name: valid_name(&input.name, sections, None)?,
        };
        sections.push(section.clone());
        Ok(section)
    });
    let added = added.await?;
    log::note(
        &app,
        guild,
        &user,
        format!("added the section {}", added.name),
    )
    .await;
    Ok((StatusCode::CREATED, Json((&added).into())))
}

#[derive(Deserialize)]
pub struct SectionChange {
    name: Option<String>,
    /// How many sections come before it.
    place: Option<usize>,
}

pub async fn update(
    State(app): State<App>,
    user: User,
    Path((guild, id)): Path<(String, String)>,
    Json(input): Json<SectionChange>,
) -> Result<StatusCode> {
    let guild = guild::open_for_channels(&app, &user, &guild).await?;
    let what = guild::change_sections(&app, guild, |sections| {
        let at = place_of(sections, &id)?;
        let before = sections[at].name.clone();
        if let Some(name) = &input.name {
            sections[at].name = valid_name(name, sections, Some(sections[at].id))?;
        }
        if let Some(place) = input.place {
            let section = sections.remove(at);
            sections.insert(place.min(sections.len()), section);
            return Ok(format!("moved the section {before}"));
        }
        let name = input.name.as_deref().unwrap_or_default().trim();
        Ok(format!("renamed the section {before} to {name}"))
    })
    .await?;
    log::note(&app, guild, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

/// Deletes a section. Its channels stay, without one.
pub async fn remove(
    State(app): State<App>,
    user: User,
    Path((guild, id)): Path<(String, String)>,
) -> Result<StatusCode> {
    let guild = guild::open_for_channels(&app, &user, &guild).await?;
    let gone = guild::change_sections(&app, guild, |sections| {
        let at = place_of(sections, &id)?;
        Ok(sections.remove(at))
    })
    .await?;
    chat::forget_section(&app.db, guild, gone.id).await?;
    let what = format!("deleted the section {}", gone.name);
    log::note(&app, guild, &user, what).await;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_unique_whatever_their_case() {
        let work = Section {
            id: ObjectId::new(),
            name: "Work".to_owned(),
        };
        let all = [work.clone()];
        assert_eq!(valid_name("  Play ", &all, None).unwrap(), "Play");
        assert_eq!(valid_name("WORK", &all, Some(work.id)).unwrap(), "WORK");
        for bad in ["work", " ", "a\nb", &"x".repeat(41)] {
            assert!(valid_name(bad, &all, None).is_err(), "{bad:?}");
        }
    }
}
