//! The order of the channels in a guild. Each has a number, its place, which sorts it among the
//! channels of the same section. A channel that moves gets a number between its new neighbors,
//! so that the others can keep theirs.

use bson::{doc, oid::ObjectId};
use futures_util::TryStreamExt;
use mongodb::{Database, options::ReturnDocument};
use tokio::sync::{Mutex, MutexGuard};

use crate::{
    App,
    chat::{ChannelDoc, ChannelKind, channels, show_changed},
    error::{Error, Result},
};

/// Where a channel goes within a section.
pub enum Spot {
    /// Above this channel.
    Above(ObjectId),
    End,
    /// For channels that nobody has given a place: below the others, but text above voice.
    ByKind,
}

/// To be held from finding a place until it is stored, so that no two channels get the same one.
pub async fn turn() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::const_new(());
    TURN.lock().await
}

/// Channels from before they had places get them in the order in which they were shown.
pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    let old = doc! { "guild_id": { "$ne": null }, "place": { "$exists": false } };
    let mut old: Vec<ChannelDoc> = channels(db).find(old).await?.try_collect().await?;
    old.sort_by_key(|c| (c.kind == ChannelKind::Voice, c._id));
    for (i, channel) in old.iter().enumerate() {
        let place = doc! { "$set": { "place": i as f64 } };
        channels(db)
            .update_one(doc! { "_id": channel._id }, place)
            .await?;
    }
    Ok(())
}

/// The channels of a section, or those without one, including archived ones and those that not
/// everyone sees.
async fn list(
    db: &Database,
    guild: ObjectId,
    section: Option<ObjectId>,
) -> mongodb::error::Result<Vec<ChannelDoc>> {
    channels(db)
        .find(doc! { "guild_id": guild, "section_id": section })
        .sort(doc! { "place": 1, "_id": 1 })
        .await?
        .try_collect()
        .await
}

/// A number for the place before the one at `at`, if there is any left.
fn between(places: &[f64], at: usize) -> Option<f64> {
    let above = at.checked_sub(1).map(|i| places[i]);
    match (above, places.get(at).copied()) {
        (None, None) => Some(0.0),
        (Some(above), None) => Some(above + 1.0),
        (None, Some(below)) => Some(below - 1.0),
        (Some(above), Some(below)) => {
            let middle = above + (below - above) / 2.0;
            (above < middle && middle < below).then_some(middle)
        }
    }
}

/// Finds the place for a channel in a section of its guild.
pub async fn find(
    app: &App,
    channel: &ChannelDoc,
    section: Option<ObjectId>,
    spot: Spot,
) -> Result<f64> {
    let Some(guild) = channel.guild_id else {
        return Ok(0.0);
    };
    let mut others = list(&app.db, guild, section).await?;
    others.retain(|c| c._id != channel._id);
    let at = match spot {
        Spot::Above(id) => others
            .iter()
            .position(|c| c._id == id)
            .ok_or(Error::Conflict("The channels have just changed. Try again"))?,
        Spot::ByKind if channel.kind != ChannelKind::Voice => others
            .iter()
            .rposition(|c| c.kind != ChannelKind::Voice)
            .map_or(0, |last| last + 1),
        Spot::End | Spot::ByKind => others.len(),
    };
    let places: Vec<f64> = others.iter().map(|c| c.place).collect();
    if let Some(place) = between(&places, at) {
        return Ok(place);
    }
    // After many moves to the same spot, the numbers there are too close to each other.
    for (i, other) in others.iter().enumerate() {
        store(app, other._id, section, i as f64).await?;
    }
    Ok(at as f64 - 0.5)
}

/// Puts a channel in its place, for everyone who sees it.
pub async fn store(
    app: &App,
    channel: ObjectId,
    section: Option<ObjectId>,
    place: f64,
) -> Result<Option<ChannelDoc>> {
    let after = channels(&app.db)
        .find_one_and_update(
            doc! { "_id": channel },
            doc! { "$set": { "section_id": section, "place": place } },
        )
        .return_document(ReturnDocument::After)
        .await?;
    if let Some(after) = &after {
        show_changed(app, after).await?;
    }
    Ok(after)
}

/// Moves the channels of a section that is gone to those without one.
pub async fn forget_section(app: &App, guild: ObjectId, section: ObjectId) -> Result<()> {
    let _turn = turn().await;
    for channel in list(&app.db, guild, Some(section)).await? {
        let place = find(app, &channel, None, Spot::ByKind).await?;
        store(app, channel._id, None, place).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_are_between_their_neighbors() {
        assert_eq!(between(&[], 0), Some(0.0));
        assert_eq!(between(&[0.0, 1.0], 0), Some(-1.0));
        assert_eq!(between(&[0.0, 1.0], 1), Some(0.5));
        assert_eq!(between(&[0.0, 1.0], 2), Some(2.0));
        assert_eq!(between(&[3.0, 3.0], 1), None);
    }

    #[test]
    fn places_run_out_without_repeating() {
        let mut places = vec![0.0, 1.0];
        while let Some(place) = between(&places, 1) {
            places.insert(1, place);
            assert!(places.is_sorted_by(|a, b| a < b));
        }
        assert!(places.len() > 50);
    }
}
