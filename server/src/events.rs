//! Messages exchanged over the WebSocket.

use axum::extract::ws::Utf8Bytes;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::chat::{Channel, Message, Reaction};

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// First message on every connection.
    Hello {
        session: u64,
        voice: Vec<VoiceRoom>,
    },
    ChannelCreated {
        channel: Channel,
    },
    /// `root_reply_count` is set when the message is a reply.
    MessageCreated {
        message: Message,
        root_reply_count: Option<i64>,
    },
    /// Edited or deleted. `root_reply_count` is set when a reply was deleted.
    MessageChanged {
        message: Message,
        root_reply_count: Option<i64>,
    },
    ReactionsChanged {
        channel_id: String,
        root_id: Option<String>,
        message_id: String,
        reactions: Vec<Reaction>,
    },
    VoiceState(VoiceRoom),
    VoiceSpeaking {
        session: u64,
        speaking: bool,
    },
    /// Answer to the offer in `VoiceJoin`.
    VoiceAnswer {
        sdp: String,
    },
    /// Offer for the receiving connection. A new `epoch` means a new connection.
    VoiceOffer {
        epoch: u32,
        sdp: String,
        tracks: Vec<TrackInfo>,
    },
    VoiceError {
        message: String,
    },
}

#[derive(Deserialize)]
#[allow(clippy::enum_variant_names)] // These are the names on the wire.
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMsg {
    VoiceJoin {
        channel_id: String,
        sdp: String,
        mids: PublishMids,
        muted: bool,
        /// The client was cut off and comes back by itself, which is no news to others.
        #[serde(default)]
        rejoin: bool,
    },
    VoiceAnswer {
        epoch: u32,
        sdp: String,
    },
    VoiceUpdate {
        muted: bool,
        sharing: bool,
    },
    VoiceLeave,
    /// Whether the app is on screen. If so, this device needs no notifications.
    Visible {
        visible: bool,
    },
}

/// Which media section of the publishing connection carries what.
#[derive(Deserialize)]
pub struct PublishMids {
    pub mic: String,
    pub screen: String,
    pub screen_audio: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Mic,
    Screen,
    ScreenAudio,
}

#[derive(Clone, Serialize)]
pub struct TrackInfo {
    pub mid: String,
    pub session: u64,
    pub source: Source,
}

#[derive(Clone, Serialize)]
pub struct VoiceRoom {
    pub channel_id: String,
    pub participants: Vec<Participant>,
}

#[derive(Clone, Serialize)]
pub struct Participant {
    pub session: u64,
    pub user_id: String,
    pub name: String,
    pub muted: bool,
    pub sharing: bool,
}

/// Fans events out to every connected client.
#[derive(Clone)]
pub struct Bus(broadcast::Sender<Utf8Bytes>);

impl Bus {
    pub fn new() -> Self {
        Self(broadcast::channel(1024).0)
    }

    pub fn send(&self, msg: &ServerMsg) {
        // An error only means that nobody is connected.
        let _ = self.0.send(encode(msg));
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Utf8Bytes> {
        self.0.subscribe()
    }
}

pub fn encode(msg: &ServerMsg) -> Utf8Bytes {
    serde_json::to_string(msg)
        .expect("server messages serialize")
        .into()
}
