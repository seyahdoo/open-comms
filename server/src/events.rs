//! Messages exchanged over the WebSocket.

use axum::extract::ws::Utf8Bytes;
use bson::oid::ObjectId;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::{
    chat::{Channel, Message, Reaction},
    guild::Guild,
};

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// First message on every connection.
    Hello {
        session: u64,
        voice: Vec<VoiceRoom>,
    },
    /// This user is now in a guild. Carries who is in its voice channels.
    GuildJoined {
        guild: Guild,
        voice: Vec<VoiceRoom>,
    },
    GuildLeft {
        guild_id: String,
    },
    GuildChanged {
        guild: Guild,
    },
    ChannelCreated {
        channel: Channel,
    },
    ChannelChanged {
        channel: Channel,
    },
    ChannelDeleted {
        channel_id: String,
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

#[derive(Clone)]
pub enum Event {
    /// An encoded message for everyone in a guild.
    Message(ObjectId, Utf8Bytes),
    Joined {
        user: ObjectId,
        id: ObjectId,
        guild: Guild,
    },
    Left {
        user: ObjectId,
        id: ObjectId,
    },
}

/// Hands events to every connection, which passes on what its user may see.
#[derive(Clone)]
pub struct Bus(broadcast::Sender<Event>);

impl Bus {
    pub fn new() -> Self {
        Self(broadcast::channel(1024).0)
    }

    pub fn send(&self, guild: ObjectId, msg: &ServerMsg) {
        self.publish(Event::Message(guild, encode(msg)));
    }

    pub fn publish(&self, event: Event) {
        // An error only means that nobody is connected.
        let _ = self.0.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.subscribe()
    }
}

pub fn encode(msg: &ServerMsg) -> Utf8Bytes {
    serde_json::to_string(msg)
        .expect("server messages serialize")
        .into()
}
