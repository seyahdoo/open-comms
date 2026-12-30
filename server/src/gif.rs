//! GIFs from KLIPY (https://klipy.com), once whoever runs the server has set a key.
//!
//! KLIPY wants apps to search and to load the pictures by themselves, not through a server, so
//! all that is kept here is where a picture is.

use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::error::{Error, Result};

/// Where the pictures are, see https://docs.klipy.com/network-requirements.
pub const HOSTS: [&str; 3] = ["static.klipy.com", "static1.klipy.com", "static2.klipy.com"];
/// Where to search.
pub const SEARCH: &str = "https://api.klipy.com";

#[derive(Clone, Serialize, Deserialize)]
pub struct Gif {
    url: String,
    pub title: String,
    width: u32,
    height: u32,
}

impl Gif {
    /// The address comes from the app of whoever sends it, and the apps of all others load it.
    pub fn check(mut self) -> Result<Self> {
        let bad = || Error::Invalid("That GIF cannot be sent");
        let url: Url = self.url.parse().map_err(|_| bad())?;
        let known = matches!(url.host(), Some(Host::Domain(host)) if HOSTS.contains(&host));
        let plain = url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none();
        let fits = |side| (1..=5000).contains(&side);
        if !known || !plain || url.as_str().len() > 500 || !fits(self.width) || !fits(self.height) {
            return Err(bad());
        }
        self.url = url.into();
        let title = self.title.split_whitespace().collect::<Vec<_>>().join(" ");
        self.title = title.chars().take(150).collect();
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pictures_of_the_service() {
        let check = |url: &str| {
            let gif = Gif {
                url: url.to_owned(),
                title: " Hi\nthere ".to_owned(),
                width: 200,
                height: 100,
            };
            gif.check()
        };
        assert_eq!(
            check("https://static.klipy.com/a/b.webp").unwrap().title,
            "Hi there"
        );
        for bad in [
            "http://static.klipy.com/a.webp",
            "https://static.klipy.com:8443/a.webp",
            "https://x@static.klipy.com/a.webp",
            "https://static.klipy.com.evil.example/a.webp",
            "https://evil.example/static.klipy.com",
            "javascript:alert(1)",
        ] {
            assert!(check(bad).is_err(), "{bad}");
        }
    }
}
