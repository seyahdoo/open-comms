//! Finds who a message mentions, as `@name` or with everyone else as `@everyone`.

use bson::oid::ObjectId;
use serde::{Deserialize, Serialize};

use crate::preview::outside_code;

/// Nobody can have this name.
pub const EVERYONE: &str = "everyone";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Mention {
    pub id: ObjectId,
    pub name: String,
}

/// The people who are mentioned, out of those who can see the message, and whether it is for
/// everyone.
pub fn find(body: &str, people: Vec<Mention>) -> (Vec<Mention>, bool) {
    let people: Vec<(String, Mention)> = people
        .into_iter()
        .map(|person| (person.name.to_lowercase(), person))
        .collect();
    let mut found: Vec<Mention> = Vec::new();
    let mut everyone = false;
    for text in outside_code(body) {
        for (at, _) in text.match_indices('@') {
            // Not part of something else, such as a mail address.
            if text[..at].ends_with(|c: char| c.is_alphanumeric()) {
                continue;
            }
            let after = &text[at + 1..];
            let end = after.find(|c: char| !(c.is_alphanumeric() || "-_.".contains(c)));
            let mut name = &after[..end.unwrap_or(after.len())];
            // Signs at the end belong to the name or to the sentence.
            loop {
                let wanted = name.to_lowercase();
                if wanted == EVERYONE {
                    everyone = true;
                    break;
                }
                if let Some((_, person)) = people.iter().find(|(name, _)| *name == wanted) {
                    if !found.contains(person) {
                        found.push(person.clone());
                    }
                    break;
                }
                match name.strip_suffix(['-', '_', '.']) {
                    Some(shorter) => name = shorter,
                    None => break,
                }
            }
        }
    }
    (found, everyone)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_names() {
        let people: Vec<Mention> = ["ada", "Ada.", "Doğan_1", "bob"]
            .map(|name| Mention {
                id: ObjectId::new(),
                name: name.to_owned(),
            })
            .into();
        let names = |body: &str| {
            let (found, everyone) = find(body, people.clone());
            let names: Vec<String> = found.into_iter().map(|m| m.name).collect();
            (names.join(" "), everyone)
        };
        let some = |names: &str| (names.to_owned(), false);
        assert_eq!(
            names("@ADA, (@doğan_1) and @ada again"),
            some("ada Doğan_1")
        );
        assert_eq!(names("ask @bob. Or @ada..."), some("bob Ada."));
        assert_eq!(names("me@bob @bobby `@bob` @ @. @nobody"), some(""));
        assert_eq!(names("**@bob** @Everyone!"), ("bob".to_owned(), true));
    }
}
