//! What the pages that messages link to say about themselves.
//!
//! The server loads the pages, so that readers do not reveal themselves to other sites. Anyone
//! with an account can make it do so, hence it only talks to public addresses and never, for
//! example, to other machines in the network that it runs in.

use std::{net::Ipv4Addr, sync::Arc, time::Duration};

use anyhow::{bail, ensure};
use axum::{
    extract::{Path, State},
    http::{HeaderName, header},
};
use bson::{Binary, doc, oid::ObjectId, spec::BinarySubtype};
use html5gum::{DefaultEmitter, Token, Tokenizer};
use mongodb::{Collection, Database, IndexModel};
use reqwest::{
    Client, Response, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect,
};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use tracing::{debug, warn};

use crate::{
    App,
    auth::User,
    chat,
    error::{Error, Result},
};

pub const MAX_LINKS: usize = 3;
const MAX_REDIRECTS: usize = 5;
/// Enough for the start of a page, which is where it describes itself.
const MAX_PAGE: usize = 1024 * 1024;
const MAX_IMAGE: usize = 2 * 1024 * 1024;
const IMAGE_TYPES: [&str; 5] = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
];

#[derive(Clone, Serialize, Deserialize)]
pub struct Preview {
    url: String,
    /// The name of the site.
    site: String,
    title: String,
    description: String,
    /// Where to get the picture from us.
    image: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct ImageDoc {
    /// Random, so that it can stay in the browser's cache for good.
    _id: ObjectId,
    channel_id: ObjectId,
    message_id: ObjectId,
    kind: String,
    data: Binary,
}

struct Image {
    kind: String,
    data: Vec<u8>,
}

#[derive(Clone)]
pub struct Previews {
    client: Client,
    /// Caps how many links are being followed at the same time.
    slots: Arc<Semaphore>,
}

impl Previews {
    pub fn new() -> reqwest::Result<Self> {
        let redirects = redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_REDIRECTS || !is_public(attempt.url()) {
                return attempt.stop();
            }
            attempt.follow()
        });
        let client = Client::builder()
            .user_agent("Mozilla/5.0 (compatible; LinkPreview/1.0)")
            .timeout(Duration::from_secs(10))
            .redirect(redirects)
            // A proxy would look up the addresses itself.
            .no_proxy()
            .dns_resolver(PublicOnly)
            .build()?;
        Ok(Self {
            client,
            slots: Arc::new(Semaphore::new(8)),
        })
    }

    async fn get(&self, url: Url) -> anyhow::Result<Response> {
        ensure!(is_public(&url), "not a public address");
        let response = self
            .client
            .get(url)
            .header(header::ACCEPT, "text/html, image/*;q=0.8")
            .send()
            .await?;
        ensure!(response.status().is_success(), "{}", response.status());
        Ok(response)
    }

    async fn look_up(&self, link: &str) -> anyhow::Result<(Preview, Option<Image>)> {
        let _slot = self.slots.acquire().await?;
        let response = self.get(link.parse()?).await?;
        let url = response.url().clone();
        let kind = content_type(&response);
        let mut preview = Preview {
            url: link.to_owned(),
            site: url.host_str().unwrap_or_default().to_owned(),
            title: String::new(),
            description: String::new(),
            image: None,
        };
        if IMAGE_TYPES.contains(&kind.as_str()) {
            return Ok((preview, Some(read_image(response).await?)));
        }
        ensure!(kind == "text/html", "not a page but {kind}");
        let charset = charset_of(response.headers().get(header::CONTENT_TYPE));
        let page = describe(&decode(&read(response, MAX_PAGE).await?.0, charset));
        let Some(title) = page.title else {
            bail!("the page has no title");
        };
        preview.title = clean(&title, 200);
        preview.description = clean(&page.description.unwrap_or_default(), 300);
        if let Some(site) = page.site {
            preview.site = clean(&site, 80);
        }
        let image = match page.image.and_then(|image| url.join(&image).ok()) {
            None => None,
            Some(image) => match self.image(image).await {
                Ok(image) => Some(image),
                Err(e) => {
                    debug!("no picture for a preview: {e:#}");
                    None
                }
            },
        };
        Ok((preview, image))
    }

    async fn image(&self, url: Url) -> anyhow::Result<Image> {
        read_image(self.get(url).await?).await
    }
}

async fn read_image(response: Response) -> anyhow::Result<Image> {
    let kind = content_type(&response);
    ensure!(IMAGE_TYPES.contains(&kind.as_str()), "{kind} is no picture");
    let (data, complete) = read(response, MAX_IMAGE).await?;
    ensure!(complete, "the picture is too large");
    Ok(Image { kind, data })
}

/// Reads up to `limit` bytes. Also returns whether that was everything.
async fn read(mut response: Response, limit: usize) -> reqwest::Result<(Vec<u8>, bool)> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        data.extend_from_slice(&chunk);
        if data.len() > limit {
            data.truncate(limit);
            return Ok((data, false));
        }
    }
    Ok((data, true))
}

/// Without parameters such as the character set.
fn content_type(response: &Response) -> String {
    let value = response.headers().get(header::CONTENT_TYPE);
    let value = value.and_then(|v| v.to_str().ok()).unwrap_or_default();
    let kind = value.split(';').next().unwrap_or_default();
    kind.trim().to_ascii_lowercase()
}

fn charset_of(value: Option<&header::HeaderValue>) -> Option<&'static encoding_rs::Encoding> {
    charset_in(value?.as_bytes())
}

/// Finds `charset=…`, which looks the same in a header as in a page.
fn charset_in(text: &[u8]) -> Option<&'static encoding_rs::Encoding> {
    let text = String::from_utf8_lossy(text).to_ascii_lowercase();
    let (_, rest) = text.split_once("charset=")?;
    let rest = rest.trim_start_matches(['"', '\'']);
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || "-_:.".contains(c)));
    encoding_rs::Encoding::for_label(&rest.as_bytes()[..end.unwrap_or(rest.len())])
}

fn decode(page: &[u8], charset: Option<&'static encoding_rs::Encoding>) -> String {
    let encoding = charset
        .or_else(|| charset_in(&page[..page.len().min(1024)]))
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode(page).0.into_owned()
}

#[derive(Debug, Default, PartialEq)]
struct Page {
    title: Option<String>,
    description: Option<String>,
    site: Option<String>,
    image: Option<String>,
}

/// Prefers what pages say for this purpose (https://ogp.me) over what they say for others.
fn describe(html: &str) -> Page {
    let mut emitter = DefaultEmitter::default();
    // Otherwise the contents of scripts would count as HTML.
    emitter.naively_switch_states(true);
    let mut page = Page::default();
    let (mut title, mut description) = (String::new(), None);
    let mut in_title = false;
    let mut titles = 0;
    for token in Tokenizer::new_with_emitter(html, emitter) {
        let Ok(token) = token;
        match token {
            Token::StartTag(tag) if tag.name.as_slice() == b"title" => {
                titles += 1;
                in_title = titles == 1; // Later ones belong to pictures inside the page.
            }
            Token::EndTag(tag) if tag.name.as_slice() == b"title" => in_title = false,
            Token::String(text) if in_title => {
                title.push_str(&String::from_utf8_lossy(&text));
            }
            Token::StartTag(tag) if tag.name.as_slice() == b"meta" => {
                let get = |name: &[u8]| {
                    let (_, value) = tag.attributes.iter().find(|(k, _)| k.as_slice() == name)?;
                    let value = String::from_utf8_lossy(value).trim().to_owned();
                    (!value.is_empty()).then_some(value)
                };
                let Some(name) = get(b"property").or_else(|| get(b"name")) else {
                    continue;
                };
                let field = match name.to_ascii_lowercase().as_str() {
                    "og:title" => &mut page.title,
                    "og:description" => &mut page.description,
                    "og:site_name" => &mut page.site,
                    "og:image" | "og:image:url" => &mut page.image,
                    "description" => &mut description,
                    _ => continue,
                };
                if field.is_none() {
                    *field = get(b"content");
                }
            }
            _ => {}
        }
    }
    let title = title.trim();
    page.title = page
        .title
        .or_else(|| (!title.is_empty()).then(|| title.to_owned()));
    page.description = page.description.or(description);
    page
}

/// Puts everything on one line of limited length.
fn clean(text: &str, limit: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", text[..end].trim_end()),
        None => text,
    }
}

/// Whether the server may ask this address. Names are checked once they are looked up.
fn is_public(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && matches!(url.port_or_known_default(), Some(80 | 443))
        && url.username().is_empty()
        && url.password().is_none()
        && match url.host() {
            Some(url::Host::Domain(_)) => true,
            Some(url::Host::Ipv4(ip)) => is_public_ip(ip),
            _ => false,
        }
}

/// Everything that https://www.iana.org/assignments/iana-ipv4-special-registry does not list.
fn is_public_ip(ip: Ipv4Addr) -> bool {
    !matches!(
        ip.octets(),
        [0 | 10 | 127 | 224.., ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

/// Looks up names, and leaves out all addresses that are not public. That includes IPv6, where
/// machines at home have addresses that look like any other.
struct PublicOnly;

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let public: Vec<_> = found
                .filter(|addr| match addr.ip() {
                    std::net::IpAddr::V4(ip) => is_public_ip(ip),
                    std::net::IpAddr::V6(_) => false,
                })
                .collect();
            if public.is_empty() {
                return Err("no public address".into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

/// The addresses in a message that get a preview, without those inside code and spoilers.
pub fn links(body: &str) -> Vec<String> {
    let mut found = Vec::new();
    for mut rest in outside_code(&hide_spoilers(body)) {
        while let Some(start) = [rest.find("https://"), rest.find("http://")]
            .into_iter()
            .flatten()
            .min()
        {
            rest = &rest[start..];
            let end = rest.find(|c: char| c.is_whitespace() || "<>\"".contains(c));
            let (link, after) = rest.split_at(end.unwrap_or(rest.len()));
            rest = after;
            let link = link.trim_end_matches(|c| ".,:;!?)]}'*~".contains(c));
            // Links to messages lead back into this app, where only people can follow them.
            let to_message = |url: &Url| url.fragment().is_some_and(|f| f.starts_with("message="));
            if (link.parse::<Url>()).is_ok_and(|url| is_public(&url) && !to_message(&url)) {
                let link = link.to_owned();
                if !found.contains(&link) {
                    found.push(link);
                }
            }
        }
    }
    found.truncate(MAX_LINKS);
    found
}

/// The parts of a message that are not code.
pub fn outside_code(body: &str) -> impl Iterator<Item = &str> {
    // Code is between the marks, which is every second part.
    body.split("```")
        .step_by(2)
        .flat_map(|text| text.lines())
        .flat_map(|line| line.split('`').step_by(2))
}

/// A message with something else in place of what is written as `||spoiler||`. In code, the marks
/// mean nothing.
pub fn hide_spoilers(body: &str) -> String {
    let mut shown = String::new();
    let mut rest = body;
    while let Some(at) = rest.find(['`', '|']) {
        shown.push_str(&rest[..at]);
        rest = &rest[at..];
        let ticks = rest.len() - rest.trim_start_matches('`').len();
        let length = match ticks {
            0 => {
                if let Some(length) = spoiler_at(rest) {
                    shown.push_str("[spoiler]");
                    rest = &rest[length..];
                    continue;
                }
                1
            }
            1..=3 => match rest[ticks..].find(&rest[..ticks]) {
                Some(end) => end + 2 * ticks,
                None => ticks,
            },
            _ => ticks,
        };
        shown.push_str(&rest[..length]);
        rest = &rest[length..];
    }
    shown.push_str(rest);
    shown
}

/// How long the spoiler is that a text starts with, with its marks.
fn spoiler_at(text: &str) -> Option<usize> {
    let inside = text.strip_prefix("||")?;
    if inside.starts_with(char::is_whitespace) {
        return None;
    }
    let mut ends = inside.match_indices("||").map(|(end, _)| end);
    let end = ends.find(|end| *end > 0 && !inside[..*end].ends_with(char::is_whitespace))?;
    Some(end + 4)
}

fn images(db: &Database) -> Collection<ImageDoc> {
    db.collection("preview_images")
}

pub async fn prepare(db: &Database) -> mongodb::error::Result<()> {
    for keys in [doc! { "message_id": 1 }, doc! { "channel_id": 1 }] {
        images(db)
            .create_index(IndexModel::builder().keys(keys).build())
            .await?;
    }
    Ok(())
}

/// Looks up the links of a message and stores the pictures. Links that lead nowhere are left out.
pub async fn make(
    app: &App,
    channel: ObjectId,
    message: ObjectId,
    links: &[String],
) -> Vec<Preview> {
    let lookups = links.iter().map(|link| app.previews.look_up(link));
    let mut previews = Vec::new();
    for found in futures_util::future::join_all(lookups).await {
        let (mut preview, image) = match found {
            Ok(found) => found,
            Err(e) => {
                debug!("no preview: {e:#}");
                continue;
            }
        };
        if let Some(image) = image {
            let id = ObjectId::from_bytes(rand_id());
            let stored = images(&app.db)
                .insert_one(ImageDoc {
                    _id: id,
                    channel_id: channel,
                    message_id: message,
                    kind: image.kind,
                    data: Binary {
                        subtype: BinarySubtype::Generic,
                        bytes: image.data,
                    },
                })
                .await;
            match stored {
                Ok(_) => preview.image = Some(id.to_hex()),
                Err(e) => warn!("cannot store the picture of a preview: {e}"),
            }
        }
        if !preview.title.is_empty() || preview.image.is_some() {
            previews.push(preview);
        }
    }
    previews
}

pub fn rand_id() -> [u8; 12] {
    let mut id = [0; 12];
    getrandom::fill(&mut id).expect("random numbers");
    id
}

/// Deletes the pictures of one message.
pub async fn forget_message(db: &Database, message: ObjectId) -> mongodb::error::Result<()> {
    images(db)
        .delete_many(doc! { "message_id": message })
        .await?;
    Ok(())
}

/// Deletes the pictures of all messages in a channel.
pub async fn forget_channel(db: &Database, channel: ObjectId) -> mongodb::error::Result<()> {
    images(db)
        .delete_many(doc! { "channel_id": channel })
        .await?;
    Ok(())
}

/// The picture of a preview, for people who can see the message.
pub async fn image(
    State(app): State<App>,
    user: User,
    Path(id): Path<String>,
) -> Result<([(HeaderName, String); 2], Vec<u8>)> {
    let image = images(&app.db)
        .find_one(doc! { "_id": chat::parse_id(&id)? })
        .await?
        .ok_or(Error::NotFound("That picture does not exist"))?;
    chat::open_channel(&app, &user, image.channel_id).await?;
    let headers = [
        (header::CONTENT_TYPE, image.kind),
        (
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable".to_owned(),
        ),
    ];
    Ok((headers, image.data.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_addresses() {
        for good in [
            "https://example.com/x?y#z",
            "http://example.com:80",
            "https://93.184.216.34/",
        ] {
            assert!(is_public(&good.parse().unwrap()), "{good}");
        }
        for bad in [
            "ftp://example.com",
            "https://example.com:8443",
            "http://example.com:22",
            "https://me@example.com",
            "http://127.0.0.1",
            "http://2130706433", // 127.0.0.1 as one number.
            "http://0x7f.1",
            "http://0",
            "http://10.0.0.1",
            "http://100.64.0.1",
            "http://169.254.169.254/latest/meta-data",
            "http://172.31.0.1",
            "http://192.168.1.1",
            "http://255.255.255.255",
            "http://[::1]",
            "http://[::ffff:127.0.0.1]",
            "http://[2606:2800:220:1::1]",
        ] {
            assert!(!is_public(&bad.parse().unwrap()), "{bad}");
        }
    }

    #[tokio::test]
    async fn names_of_private_addresses_lead_nowhere() {
        let name = "localhost".parse().unwrap();
        assert!(PublicOnly.resolve(name).await.is_err());
    }

    #[test]
    fn finds_links_outside_of_code() {
        let body = "See https://a.example/x_(y), **https://b.example/?q=1**.\n\
                    `https://code.example` http://a.example/x_(y http://localhost:3000\n\
                    ```\nhttps://code.example\n``` https://a.example/x_(y) https://c.example";
        assert_eq!(
            links(body),
            [
                "https://a.example/x_(y",
                "https://b.example/?q=1",
                "http://a.example/x_(y"
            ]
        );
    }

    #[test]
    fn spoilers_are_hidden() {
        for (body, shown) in [
            (
                "the ||butler|| did it||!||",
                "the [spoiler] did it[spoiler]",
            ),
            ("||two\nlines|| | ||", "[spoiler] | ||"),
            ("`||code||` ||`x` y||", "`||code||` [spoiler]"),
            (
                "```\na||b||c\n``` a || b || c",
                "```\na||b||c\n``` a || b || c",
            ),
            ("one ` ||ışık|| ||", "one ` [spoiler] ||"),
        ] {
            assert_eq!(hide_spoilers(body), shown);
        }
        assert!(links("||https://a.example||").is_empty());
    }

    #[test]
    fn reads_what_a_page_says() {
        let page = describe(
            r#"<title>Plain &amp; simple</title><script>"<meta property='og:title' content='no'>"</script>
               <meta name="description" content="For search"><meta property="og:image" content="/a.png">
               <meta property="og:description" content=" "><svg><title>Icon</title></svg>"#,
        );
        assert_eq!(
            page,
            Page {
                title: Some("Plain & simple".into()),
                description: Some("For search".into()),
                site: None,
                image: Some("/a.png".into()),
            }
        );
        let turkish = b"<meta charset=\"windows-1254\"><title>\xdeeker</title>";
        assert_eq!(describe(&decode(turkish, None)).title.unwrap(), "Şeker");
    }
}
