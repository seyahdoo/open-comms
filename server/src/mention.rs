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

/// Who a message is for in particular.
#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub people: Vec<Mention>,
    pub groups: Vec<Mention>,
    pub everyone: bool,
}

/// Finds who is mentioned, out of the people who can see the message and the groups of its guild.
pub fn find(body: &str, people: &[Mention], groups: &[Mention]) -> Found {
    let lowercase = |all: &[Mention]| -> Vec<(String, Mention)> {
        let all = all.iter().cloned();
        all.map(|m| (m.name.to_lowercase(), m)).collect()
    };
    let people = lowercase(people);
    let mut groups = lowercase(groups);
    // Longer names first, so that a group can have the start of its name in common with others.
    groups.sort_by_key(|(name, _)| std::cmp::Reverse(name.chars().count()));
    let mut found = Found::default();
    for text in outside_code(body) {
        for (at, _) in text.match_indices('@') {
            // Not part of something else, such as a mail address.
            if text[..at].ends_with(|c: char| c.is_alphanumeric()) {
                continue;
            }
            let after = &text[at + 1..];
            let end = after.find(|c: char| !(c.is_alphanumeric() || "-_.".contains(c)));
            let mut name = &after[..end.unwrap_or(after.len())];
            let group = groups.iter().find(|(name, _)| starts_with(after, name));
            // Signs at the end belong to the name or to the sentence.
            let mut person = None;
            loop {
                let wanted = name.to_lowercase();
                person = people.iter().find(|(name, _)| *name == wanted).or(person);
                if person.is_some() || wanted == EVERYONE {
                    break;
                }
                match name.strip_suffix(['-', '_', '.']) {
                    Some(shorter) => name = shorter,
                    None => break,
                }
            }
            // The longer name counts. If a person is called like a group, the person does.
            let length = name.chars().count();
            let (list, mention) = match (group, person) {
                (Some((group, mention)), _)
                    if name.is_empty() || group.chars().count() > length =>
                {
                    (&mut found.groups, mention)
                }
                (_, Some((_, mention))) => (&mut found.people, mention),
                _ if name.to_lowercase() == EVERYONE => {
                    found.everyone = true;
                    continue;
                }
                (Some((_, mention)), None) => (&mut found.groups, mention),
                (None, None) => continue,
            };
            if !list.contains(mention) {
                list.push(mention.clone());
            }
        }
    }
    found
}

/// Whether a text starts with this lowercase name, and not with a longer word. Names of groups
/// can have spaces and signs in them.
fn starts_with(text: &str, name: &str) -> bool {
    let length = name.chars().count();
    let end = text
        .char_indices()
        .nth(length)
        .map_or(text.len(), |(i, _)| i);
    text[..end].to_lowercase() == name && !text[end..].starts_with(|c: char| c.is_alphanumeric())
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
            let found = find(body, &people, &[]);
            let names: Vec<String> = found.people.into_iter().map(|m| m.name).collect();
            (names.join(" "), found.everyone)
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

    #[test]
    fn finds_groups() {
        let mentions = |names: &[&str]| -> Vec<Mention> {
            let new = |name: &&str| Mention {
                id: ObjectId::new(),
                name: name.to_string(),
            };
            names.iter().map(new).collect()
        };
        let people = mentions(&["night", "mods", "ada"]);
        let groups = mentions(&[
            "Night Shift",
            "Night",
            "Mods",
            "Crew",
            "C++ (old)",
            "Everyone Else",
        ]);
        let names = |body: &str| {
            let found = find(body, &people, &groups);
            let join = |all: Vec<Mention>| {
                let names: Vec<String> = all.into_iter().map(|m| m.name).collect();
                names.join(", ")
            };
            (join(found.people), join(found.groups), found.everyone)
        };
        let expect =
            |people: &str, groups: &str, everyone| (people.to_owned(), groups.to_owned(), everyone);
        assert_eq!(names("@crew. @CREW!"), expect("", "Crew", false));
        assert_eq!(names("@night shift, hi"), expect("", "Night Shift", false));
        assert_eq!(names("@night shifts"), expect("night", "", false));
        assert_eq!(
            names("@mods and @c++ (old)"),
            expect("mods", "C++ (old)", false)
        );
        assert_eq!(names("@crewman a@crew `@crew`"), expect("", "", false));
        assert_eq!(names("@everyone else"), expect("", "Everyone Else", false));
        assert_eq!(names("@everyone @ada"), expect("ada", "", true));
    }
}
