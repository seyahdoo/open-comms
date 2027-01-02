//! Messages exchanged over the WebSocket.

use std::sync::Arc;

use axum::extract::ws::Utf8Bytes;
use bson::oid::ObjectId;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::{
    chat::{Channel, Level, Message, Reaction},
    guild::Guild,
    profile::Person,
    push::Notification,
};

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// First message on every connection.
    Hello {
        session: u64,
        voice: Vec<VoiceRoom>,
        /// Calls that this user has not answered yet.
        ringing: Vec<Ringing>,
        /// Largest file that can be sent, in bytes.
        max_upload: u64,
        /// For searching GIFs, if that is set up.
        gif_key: Option<String>,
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
    /// The channel may be new to this user, who has then just been added to it.
    ChannelChanged {
        channel: Channel,
    },
    /// The channel is gone, or this user is no longer in it.
    ChannelDeleted {
        channel_id: String,
    },
    /// This user has seen everything up to this message, perhaps on another device.
    ChannelRead {
        channel_id: String,
        message_id: String,
    },
    /// This user marked everything after this message as unread, perhaps on another device.
    ChannelUnread {
        channel_id: String,
        message_id: String,
        /// How many messages that are.
        news: u64,
        /// How much of it is meant for them.
        pings: usize,
    },
    /// This user closed a conversation that had nothing newer than this message, perhaps on
    /// another device.
    ConversationClosed {
        channel_id: String,
        message_id: String,
    },
    /// This user has a closed conversation back in the list.
    ConversationReopened {
        channel_id: String,
    },
    /// This user chose what to be notified of, perhaps on another device.
    ChannelLevel {
        channel_id: String,
        level: Level,
    },
    /// The user saved something for later or dealt with it. `reminder` is to be shown now.
    LaterChanged {
        reminder: Option<String>,
    },
    /// Events in a guild are new, different or gone.
    EventsChanged {
        guild_id: String,
    },
    /// This user blocked or unblocked someone, perhaps on another device.
    BlocksChanged,
    /// Someone changed their picture, came or went, or is new to this user.
    PersonChanged {
        person: Person,
    },
    /// Sent again every few seconds, for as long as someone is writing.
    Typing {
        channel_id: String,
        user_id: String,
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
    /// A moderator took this client out of its call.
    VoiceEnded {
        message: String,
    },
    /// A moderator, or the same person, moved this client to another voice channel, which it now has to join.
    VoiceMoved {
        channel_id: String,
        /// Whether they did it themselves, maybe on another device.
        by_self: bool,
    },
    /// Someone in the same call played a sound of the guild.
    SoundPlayed {
        session: u64,
        sound_id: String,
    },
    /// For a device without a push service that has the app in the background.
    Notification(Notification),
    /// Someone calls this user in a conversation.
    Ringing(Ringing),
    /// This user answered or declined on some device, or the caller gave up.
    RingingEnded {
        channel_id: String,
    },
    /// Only for the other people in the conversation.
    CallDeclined {
        channel_id: String,
        name: String,
    },
}

#[derive(Clone, Serialize)]
pub struct Ringing {
    pub channel_id: String,
    /// Who is calling.
    pub name: String,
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
        #[serde(default)]
        camera: bool,
        #[serde(default)]
        deafened: bool,
    },
    VoiceLeave,
    /// Plays a sound of the guild to everyone in the call.
    PlaySound {
        sound_id: String,
    },
    /// Stops the ringing on all devices of this user.
    DeclineCall {
        channel_id: String,
    },
    /// The user is writing something in this channel.
    Typing {
        channel_id: String,
    },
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
    /// Missing in apps from before there was video, which are still open somewhere.
    pub camera: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Mic,
    Screen,
    ScreenAudio,
    Camera,
}

impl Source {
    pub fn is_video(self) -> bool {
        matches!(self, Source::Screen | Source::Camera)
    }
}

#[derive(Clone, Serialize)]
pub struct TrackInfo {
    pub mid: String,
    pub session: u64,
    pub user_id: String,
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
    pub camera: bool,
    /// Hears nothing at the moment.
    pub deafened: bool,
    /// A moderator muted them, so nobody hears them.
    pub silenced: bool,
}

/// Who a message is for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum To {
    /// Everyone in a guild.
    Guild(ObjectId),
    People(Arc<[ObjectId]>),
}

impl To {
    pub fn person(id: ObjectId) -> Self {
        Self::People([id].into())
    }

    pub fn includes(&self, user: ObjectId, guilds: &[ObjectId]) -> bool {
        match self {
            Self::Guild(id) => guilds.contains(id),
            Self::People(people) => people.contains(&user),
        }
    }
}

#[derive(Clone)]
pub enum Event {
    /// An encoded message.
    Message(To, Utf8Bytes),
    Joined {
        user: ObjectId,
        id: ObjectId,
        guild: Box<Guild>,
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

    pub fn send(&self, to: To, msg: &ServerMsg) {
        self.publish(Event::Message(to, encode(msg)));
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
