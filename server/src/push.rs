//! Notifications through Web Push, for devices that do not have the app on screen.
//!
//! Every browser maker runs a push service that wakes the browser up. It only gets to
//! see encrypted messages (RFC 8291). The server signs its requests (RFC 8292) with a
//! key that it makes on the first start and keeps in the database.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use aws_lc_rs::{
    aead::{AES_128_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    agreement::{self, ECDH_P256, PrivateKey, UnparsedPublicKey},
    hkdf::{HKDF_SHA256, KeyType, Prk, Salt},
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD as BASE64};
use bson::{DateTime, Document, doc, oid::ObjectId, spec::BinarySubtype};
use futures_util::{StreamExt, TryStreamExt};
use mongodb::Database;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc::UnboundedSender;
use tracing::{debug, warn};

use crate::{
    App,
    auth::{self, User},
    block,
    chat::{self, ChannelDoc},
    error::{Error, Result},
    events::{Participant, ServerMsg},
    guild, status,
};

/// How long a push service keeps trying to reach a device that is off.
pub const KEEP_MESSAGE: Duration = Duration::from_secs(24 * 60 * 60);
/// Google sometimes says that a device is gone when it has only just turned notifications on.
/// So that has to be the answer every time, with these pauses after each.
const ENDED_AGAIN: [Duration; 4] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::ZERO,
];
/// Later than this, the person who joined may well be gone again.
const KEEP_VOICE: Duration = Duration::from_secs(10 * 60);
/// Someone who leaves a voice channel and comes back is not announced again this soon.
const VOICE_PAUSE: Duration = Duration::from_secs(5 * 60);
/// Push services accept signatures for up to a day, and Apple wants them to be reused.
const SIGNATURE_VALID: Duration = Duration::from_secs(20 * 60 * 60);
const SIGNATURE_REUSE: Duration = Duration::from_secs(10 * 60 * 60);
/// An uncompressed P-256 point.
const PUBLIC_KEY_LEN: usize = 65;

/// What the browser hands out when notifications are turned on.
#[derive(Clone, Serialize, Deserialize)]
pub struct Subscription {
    /// Empty for our own app for Windows and Macs. It is always running and has no push service, so it gets
    /// them over its WebSocket.
    endpoint: String,
    p256dh: String,
    auth: String,
    /// The address that the app was open at. Push services want to know who is sending.
    #[serde(default)]
    contact: String,
    /// Whether this device also wants to know when someone joins a voice channel.
    #[serde(default)]
    voice: bool,
    /// Whether this is our own app for phones, which can ring for a call and stop again.
    /// Browsers have to show a notification every time.
    #[serde(default)]
    app: bool,
}

/// What the app for phones does differently from an ordinary notification.
#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Ring {
    /// With the name of who is calling.
    Start(String),
    /// Shows nothing. Only for our own app.
    Stop,
}

#[derive(Clone, Serialize)]
pub struct Notification {
    pub title: String,
    pub body: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ring: Option<Ring>,
    /// A notification replaces an earlier one with the same tag.
    pub tag: String,
    #[serde(skip)]
    pub keep: Duration,
}

#[derive(Clone)]
pub struct Push(Arc<Inner>);

struct Inner {
    key: EcdsaKeyPair,
    client: Client,
    /// Authorization headers by push service and contact.
    signed: Mutex<HashMap<(String, String), (String, Instant)>>,
    /// WebSockets of windows that are on screen, by login session.
    visible: Mutex<HashMap<String, HashSet<u64>>>,
    /// All WebSockets, by login session. The newest is last.
    connected: Mutex<HashMap<String, BTreeMap<u64, UnboundedSender<ServerMsg>>>>,
    /// When a user was last announced in a voice channel.
    announced: Mutex<HashMap<(ObjectId, String), Instant>>,
}

#[derive(Serialize, Deserialize)]
struct KeyDoc {
    _id: String,
    pkcs8: bson::Binary,
}

impl Push {
    pub async fn new(db: &Database) -> anyhow::Result<Self> {
        let settings = db.collection::<KeyDoc>("settings");
        let id = "push_key";
        let stored = match settings.find_one(doc! { "_id": id }).await? {
            Some(stored) => stored,
            None => {
                let key = EcdsaKeyPair::generate(&ECDSA_P256_SHA256_FIXED_SIGNING)?;
                let new = KeyDoc {
                    _id: id.to_owned(),
                    pkcs8: bson::Binary {
                        subtype: BinarySubtype::Generic,
                        bytes: key.to_pkcs8v1()?.as_ref().to_vec(),
                    },
                };
                settings.insert_one(&new).await?;
                new
            }
        };
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &stored.pkcs8.bytes)
            .map_err(|e| anyhow::anyhow!("stored push key: {e}"))?;
        Ok(Self(Arc::new(Inner {
            key,
            client: Client::builder()
                .timeout(Duration::from_secs(15))
                // The address was checked; where it might redirect to was not.
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            signed: Mutex::default(),
            visible: Mutex::default(),
            connected: Mutex::default(),
            announced: Mutex::default(),
        })))
    }

    pub fn connect(&self, login: &str, socket: u64, out: UnboundedSender<ServerMsg>) {
        let mut all = self.0.connected.lock().expect("connected lock");
        all.entry(login.to_owned()).or_default().insert(socket, out);
    }

    pub fn disconnect(&self, login: &str, socket: u64) {
        self.set_visible(login, socket, false);
        let mut all = self.0.connected.lock().expect("connected lock");
        if let Some(sockets) = all.get_mut(login) {
            sockets.remove(&socket);
            if sockets.is_empty() {
                all.remove(login);
            }
        }
    }

    /// For a device without a push service. Does nothing while it is not connected.
    fn hand_over(&self, login: &str, notification: &Notification) {
        // The page hears of calls anyway, and says when they end.
        if notification.ring.is_some() {
            return;
        }
        let all = self.0.connected.lock().expect("connected lock");
        // Right after a lost connection, the old one can still be there.
        if let Some((_, out)) = all.get(login).and_then(|sockets| sockets.last_key_value()) {
            let _ = out.send(ServerMsg::Notification(notification.clone()));
        }
    }

    pub fn set_visible(&self, login: &str, socket: u64, visible: bool) {
        let mut all = self.0.visible.lock().expect("visible lock");
        if visible {
            all.entry(login.to_owned()).or_default().insert(socket);
        } else if let Some(sockets) = all.get_mut(login) {
            sockets.remove(&socket);
            if sockets.is_empty() {
                all.remove(login);
            }
        }
    }

    fn is_visible(&self, login: &str) -> bool {
        let all = self.0.visible.lock().expect("visible lock");
        all.contains_key(login)
    }

    /// Tells the devices that want to know that someone joined a voice channel.
    /// `present` are the people who were there already. They need no notification.
    pub async fn voice_joined(
        &self,
        db: &Database,
        user: &User,
        channel: &ChannelDoc,
        present: &[Participant],
    ) {
        let own_id = user.id.to_hex();
        let channel_id = channel._id.to_hex();
        // Joining with a second device is no news.
        if present.iter().any(|p| p.user_id == own_id) || !self.announce(user.id, &channel_id) {
            return;
        }
        let (place, mut to) = match chat::reach(db, channel).await {
            Ok(found) => found,
            Err(e) => return warn!("cannot send notifications: {e}"),
        };
        to.remove(&user.id);
        to.retain(|id| !present.iter().any(|p| p.user_id == id.to_hex()));
        let nicknames = match notifiable(db, user.id, channel, &mut to).await {
            Ok(nicknames) => nicknames,
            Err(e) => return warn!("cannot send notifications: {e}"),
        };
        let called = |id: &str, name: &str| {
            let id = ObjectId::parse_str(id).ok();
            let nickname = id.and_then(|id| nicknames.get(&id));
            nickname.map_or(name, String::as_str).to_owned()
        };
        let mut names: Vec<String> = present
            .iter()
            .map(|p| called(&p.user_id, &p.name))
            .collect();
        names.sort_unstable();
        names.dedup();
        let notification = Notification {
            title: format!(
                "{} joined {}{place}",
                called(&own_id, &user.name),
                channel.name
            ),
            body: if names.is_empty() {
                "Nobody else is there yet".to_owned()
            } else {
                shorten(format!("Also there: {}", names.join(", ")))
            },
            tag: channel_id.clone(),
            channel_id,
            ring: None,
            keep: KEEP_VOICE,
        };
        self.send(db, to, doc! { "push.voice": true }, &notification)
            .await;
    }

    /// Returns false when this user was announced in this channel a moment ago.
    fn announce(&self, user: ObjectId, channel_id: &str) -> bool {
        let mut announced = self.0.announced.lock().expect("announced lock");
        announced.retain(|_, at| at.elapsed() < VOICE_PAUSE);
        let id = (user, channel_id.to_owned());
        if announced.contains_key(&id) {
            return false;
        }
        announced.insert(id, Instant::now());
        true
    }

    /// Notifies the devices of these people that asked for it and match `only`, except those
    /// showing the app.
    pub async fn send(
        &self,
        db: &Database,
        to: HashSet<ObjectId>,
        only: Document,
        notification: &Notification,
    ) {
        let mut filter = doc! {
            "user_id": { "$in": Vec::from_iter(to) },
            "push": { "$exists": true },
            "expires_at": { "$gt": DateTime::now() },
        };
        filter.extend(only);
        let devices = auth::sessions(db).find(filter).await;
        let devices: Vec<_> = match devices {
            Ok(found) => match found.try_collect().await {
                Ok(devices) => devices,
                Err(e) => return warn!("cannot load push subscriptions: {e}"),
            },
            Err(e) => return warn!("cannot load push subscriptions: {e}"),
        };
        let payload = serde_json::to_vec(notification).expect("notifications serialize");
        futures_util::stream::iter(devices)
            .for_each_concurrent(16, |device| {
                let payload = &payload;
                async move {
                    let Some(subscription) = device.push else {
                        return;
                    };
                    if self.is_visible(&device._id) {
                        return;
                    }
                    if subscription.endpoint.is_empty() {
                        return self.hand_over(&device._id, notification);
                    }
                    for pause in ENDED_AGAIN {
                        match self.deliver(&subscription, payload, notification).await {
                            Ok(true) => return,
                            Ok(false) => tokio::time::sleep(pause).await,
                            Err(e) => return warn!("notification not sent: {e:#}"),
                        }
                    }
                    debug!("a device no longer wants notifications");
                    forget(db, &subscription.endpoint).await;
                }
            })
            .await;
    }

    /// Returns false when the subscription has ended.
    async fn deliver(
        &self,
        to: &Subscription,
        payload: &[u8],
        notification: &Notification,
    ) -> anyhow::Result<bool> {
        let url =
            push_service(&to.endpoint).ok_or_else(|| anyhow::anyhow!("unknown push service"))?;
        let service = url.origin().ascii_serialization();
        let body = encrypt(
            payload,
            &BASE64.decode(&to.p256dh)?,
            &BASE64.decode(&to.auth)?,
            PrivateKey::generate(&ECDH_P256)?,
            random()?,
        )?;
        let response = self
            .0
            .client
            .post(url)
            .header("Authorization", self.authorization(&service, &to.contact)?)
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .header("TTL", notification.keep.as_secs())
            .header("Urgency", "high")
            // A device that was off gets only the newest notification of each channel.
            .header("Topic", &notification.tag)
            .body(body)
            .send()
            .await
            // The full address would let anyone who reads the log reach the device.
            .map_err(|e| anyhow::Error::from(e.without_url()).context(service.clone()))?;
        let status = response.status();
        if matches!(status.as_u16(), 404 | 410) {
            return Ok(false);
        }
        if !status.is_success() {
            let reason: String = response.text().await?.chars().take(300).collect();
            anyhow::bail!("{service} answered {status}: {reason}");
        }
        Ok(true)
    }

    fn authorization(&self, service: &str, contact: &str) -> anyhow::Result<String> {
        let mut signed = self.0.signed.lock().expect("signed lock");
        signed.retain(|_, (_, since)| since.elapsed() < SIGNATURE_REUSE);
        let id = (service.to_owned(), contact.to_owned());
        if let Some((header, _)) = signed.get(&id) {
            return Ok(header.clone());
        }
        let expires = SystemTime::now().duration_since(UNIX_EPOCH)? + SIGNATURE_VALID;
        let claims = json!({ "aud": service, "exp": expires.as_secs(), "sub": contact });
        let token = format!(
            "{}.{}",
            BASE64.encode(r#"{"typ":"JWT","alg":"ES256"}"#),
            BASE64.encode(claims.to_string())
        );
        let signature = self.0.key.sign(&SystemRandom::new(), token.as_bytes())?;
        let header = format!(
            "vapid t={token}.{}, k={}",
            BASE64.encode(signature),
            self.public_key()
        );
        signed.insert(id, (header.clone(), Instant::now()));
        Ok(header)
    }

    fn public_key(&self) -> String {
        BASE64.encode(self.0.key.public_key())
    }
}

/// Leaves only those who want to hear of something that this person did in a channel. Returns
/// what people are called there.
pub async fn notifiable(
    db: &Database,
    person: ObjectId,
    channel: &ChannelDoc,
    to: &mut HashSet<ObjectId>,
) -> mongodb::error::Result<HashMap<ObjectId, String>> {
    status::keep_reachable(db, to).await?;
    block::keep_open_to(db, person, to).await?;
    match channel.guild_id {
        Some(guild) => guild::nicknames(db, guild).await,
        None => Ok(HashMap::new()),
    }
}

#[derive(Serialize)]
pub struct PublicKey {
    key: String,
}

pub async fn public_key(State(app): State<App>, _: User) -> Json<PublicKey> {
    Json(PublicKey {
        key: app.push.public_key(),
    })
}

#[derive(Deserialize)]
pub struct NewSubscription {
    /// Left out by our own app for Windows and Macs, see `Subscription`.
    endpoint: Option<String>,
    keys: Option<Keys>,
    #[serde(default)]
    voice: bool,
    #[serde(default)]
    app: bool,
}

#[derive(Default, Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

pub async fn subscribe(
    State(app): State<App>,
    user: User,
    headers: HeaderMap,
    Json(input): Json<NewSubscription>,
) -> Result<StatusCode> {
    let (endpoint, keys) = match (input.endpoint, input.keys) {
        (Some(endpoint), Some(keys)) => {
            check(&endpoint, &keys)?;
            // An earlier login on this device may still have it, which would notify twice.
            auth::sessions(&app.db)
                .update_many(
                    doc! { "push.endpoint": &endpoint, "_id": { "$ne": user.session() } },
                    doc! { "$unset": { "push": "" } },
                )
                .await?;
            (endpoint, keys)
        }
        (None, None) => Default::default(),
        _ => return Err(Error::Invalid("That is not a push subscription")),
    };
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    let subscription = Subscription {
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        contact: format!("https://{}", host.unwrap_or("localhost")),
        voice: input.voice,
        app: input.app,
    };
    let subscription =
        bson::serialize_to_bson(&subscription).map_err(|e| Error::Internal(e.into()))?;
    auth::sessions(&app.db)
        .update_one(
            doc! { "_id": user.session() },
            doc! { "$set": { "push": subscription } },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn check(endpoint: &str, keys: &Keys) -> Result<()> {
    if endpoint.len() > 2000 || push_service(endpoint).is_none() {
        return Err(Error::Invalid(
            "Notifications from this browser are not supported",
        ));
    }
    let length = |text: &str| BASE64.decode(text).map(|bytes| bytes.len());
    if length(&keys.p256dh) != Ok(PUBLIC_KEY_LEN) || length(&keys.auth) != Ok(16) {
        return Err(Error::Invalid("That is not a push subscription"));
    }
    Ok(())
}

pub async fn unsubscribe(State(app): State<App>, user: User) -> Result<StatusCode> {
    auth::sessions(&app.db)
        .update_one(
            doc! { "_id": user.session() },
            doc! { "$unset": { "push": "" } },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn forget(db: &Database, endpoint: &str) {
    let result = auth::sessions(db)
        .update_many(
            doc! { "push.endpoint": endpoint },
            doc! { "$unset": { "push": "" } },
        )
        .await;
    if let Err(e) = result {
        warn!("cannot remove a push subscription: {e}");
    }
}

/// A push may be at most 4 KB, and nobody reads more than this in a notification.
pub fn shorten(body: String) -> String {
    match body.char_indices().nth(300) {
        Some((end, _)) => format!("{}…", &body[..end]),
        None => body,
    }
}

/// The server sends requests to this address, so it must be one of the browser makers'
/// and not, for example, something inside the server's own network.
/// See https://github.com/pushpad/known-push-services.
fn push_service(endpoint: &str) -> Option<Url> {
    let url = Url::parse(endpoint).ok()?;
    let host = url.host_str()?;
    let known = [
        "fcm.googleapis.com",
        "android.googleapis.com",
        "jmt17.google.com",
    ]
    .contains(&host)
        || [
            ".push.apple.com",
            ".push.services.mozilla.com",
            ".notify.windows.com",
        ]
        .iter()
        .any(|suffix| host.ends_with(suffix));
    let plain = url.username().is_empty() && url.password().is_none() && url.port().is_none();
    (known && plain && url.scheme() == "https").then_some(url)
}

fn random<const N: usize>() -> anyhow::Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("random numbers: {e}"))?;
    Ok(bytes)
}

/// RFC 8291, with the whole message in a single record.
fn encrypt(
    message: &[u8],
    device_key: &[u8],
    device_secret: &[u8],
    own_key: PrivateKey,
    salt: [u8; 16],
) -> anyhow::Result<Vec<u8>> {
    let own_public = own_key.compute_public_key()?;
    let own_public = own_public.as_ref();
    let info: [&[u8]; 3] = [b"WebPush: info\0", device_key, own_public];
    let device = UnparsedPublicKey::new(&ECDH_P256, device_key);
    let secret: [u8; 32] =
        agreement::agree(&own_key, device, aws_lc_rs::error::Unspecified, |shared| {
            derive(
                &Salt::new(HKDF_SHA256, device_secret).extract(shared),
                &info,
            )
        })?;
    let keys = Salt::new(HKDF_SHA256, &salt).extract(&secret);
    let key: [u8; 16] = derive(&keys, &[b"Content-Encoding: aes128gcm\0"])?;
    let nonce: [u8; 12] = derive(&keys, &[b"Content-Encoding: nonce\0"])?;

    let mut sealed = [message, &[2]].concat(); // 2 marks the last record.
    LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &key)?).seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::empty(),
        &mut sealed,
    )?;
    let record_size = 4096u32.to_be_bytes();
    let key_length = [own_public.len() as u8];
    Ok([&salt[..], &record_size, &key_length, own_public, &sealed].concat())
}

struct Length(usize);

impl KeyType for Length {
    fn len(&self) -> usize {
        self.0
    }
}

fn derive<const N: usize>(
    from: &Prk,
    info: &[&[u8]],
) -> std::result::Result<[u8; N], aws_lc_rs::error::Unspecified> {
    let mut out = [0; N];
    from.expand(info, Length(N))?.fill(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The example in RFC 8291, section 5 and appendix A.
    #[test]
    fn encrypts_like_the_standard() {
        let decode = |text: &str| BASE64.decode(text).unwrap();
        let sealed = encrypt(
            b"When I grow up, I want to be a watermelon",
            &decode(
                "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
            ),
            &decode("BTBZMqHH6r4Tts7J_aSIgg"),
            PrivateKey::from_private_key(
                &ECDH_P256,
                &decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
            )
            .unwrap(),
            decode("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(
            BASE64.encode(sealed),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_\
             yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn only_sends_to_known_push_services() {
        for good in [
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://web.push.apple.com/QGuQyavXutnMH",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
            "https://wns2-am3p.notify.windows.com/w/?token=abc",
        ] {
            assert!(push_service(good).is_some(), "{good}");
        }
        for bad in [
            "",
            "http://fcm.googleapis.com/x",
            "https://fcm.googleapis.com:8443/x",
            "https://fcm.googleapis.com@localhost/x",
            "https://me@fcm.googleapis.com/x",
            "https://localhost/?.push.apple.com",
            "https://localhost#.push.apple.com",
            "https://evilpush.apple.com/x",
            "https://fcm.googleapis.com.evil.example/x",
            "https://192.168.1.1/x",
        ] {
            assert!(push_service(bad).is_none(), "{bad}");
        }
    }
}
