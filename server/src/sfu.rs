//! Voice, video and screen-share relay (a "selective forwarding unit").
//!
//! Each participant has two WebRTC connections, and each is only ever negotiated from
//! one side, so the two ends can never send conflicting offers:
//!
//! * publishing: the browser offers once, with fixed slots for microphone, camera, screen
//!   and screen audio. Starting a share only swaps a track into its slot.
//! * receiving: the server offers, whenever the set of things to hear or see changes.
//!
//! The server is an "ICE lite" endpoint on one UDP port. It never needs the browser's
//! network candidates, so there are none to exchange.
//!
//! A single task owns all state, which keeps this file free of locks.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::SocketAddr,
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use anyhow::Context;
use bson::oid::ObjectId;
use str0m::{
    Candidate, Event, Input, Output, Rtc,
    change::{SdpAnswer, SdpOffer, SdpPendingOffer},
    media::{Direction, KeyframeRequestKind, MediaData, MediaKind, Mid},
    net::{Protocol, Receive},
};
use tokio::{net::UdpSocket, sync::mpsc};
use tracing::{debug, error, info, warn};

use crate::{
    auth::User,
    events::{Bus, Participant, PublishMids, ServerMsg, Source, To, TrackInfo, VoiceRoom},
};

/// Media sections cannot be removed from a connection, only switched off. Past this many
/// dead ones the receiving connection is replaced by a fresh one.
const MAX_DEAD_TRACKS: usize = 24;
const KEYFRAME_INTERVAL: Duration = Duration::from_millis(500);
/// Quieter than this (in dB below maximum) does not count as speaking.
const SPEAKING_DB: i8 = -45;
const SPEAKING_HOLD: Duration = Duration::from_millis(500);
/// How long someone has to wait before they can play another sound.
const SOUND_PAUSE: Duration = Duration::from_secs(1);

type Session = u64;
type Sources = Vec<(Mid, Source)>;
type Out = mpsc::UnboundedSender<ServerMsg>;
/// Who is in which voice channel.
type Rooms = Arc<RwLock<HashMap<String, Room>>>;
/// People in guilds that nobody hears there, because a moderator muted them.
pub type Silenced = HashSet<(ObjectId, ObjectId)>;

struct Room {
    guild_id: Option<ObjectId>,
    /// Who can see it.
    to: To,
    participants: Vec<Participant>,
}

pub enum Command {
    Join {
        session: Session,
        user: User,
        guild_id: Option<ObjectId>,
        /// Everyone who can see the channel.
        to: To,
        channel_id: String,
        sdp: String,
        mids: Box<PublishMids>,
        muted: bool,
        out: Out,
    },
    Answer {
        session: Session,
        epoch: u32,
        sdp: String,
    },
    Update {
        session: Session,
        muted: bool,
        sharing: bool,
        camera: bool,
        deafened: bool,
    },
    Leave {
        session: Session,
    },
    /// Leaves the voice channel if it belongs to this guild.
    LeaveGuild {
        session: Session,
        guild_id: ObjectId,
    },
    /// Only these people may be in the call in this channel. All others leave.
    Restrict {
        channel_id: String,
        allowed: HashSet<ObjectId>,
    },
    /// Other people can see a channel now. Those who no longer can leave the call.
    SetAudience {
        channel_id: String,
        to: To,
    },
    /// Mutes someone in all calls of a guild until a moderator undoes it.
    Silence {
        guild_id: ObjectId,
        user: ObjectId,
        on: bool,
    },
    /// Takes someone out of the call in this channel, on all their devices. With `into`, their
    /// apps join that channel instead.
    Remove {
        channel_id: String,
        user: ObjectId,
        into: Option<String>,
        /// Whether they did it themselves.
        by_self: bool,
    },
    /// Shows everyone in the call that a sound is to be played.
    PlaySound {
        session: Session,
        guild_id: ObjectId,
        sound_id: String,
    },
    /// Ends the call in a voice channel.
    Close {
        channel_id: String,
    },
}

#[derive(Clone)]
pub struct SfuHandle {
    commands: mpsc::UnboundedSender<Command>,
    rooms: Rooms,
}

impl SfuHandle {
    pub fn send(&self, command: Command) {
        if self.commands.send(command).is_err() {
            warn!("the voice relay is not running");
        }
    }

    /// Who is in which voice channel right now, as far as this user can see it.
    pub fn rooms(&self, user: ObjectId, guilds: &[ObjectId]) -> Vec<VoiceRoom> {
        let rooms = self.rooms.read().expect("rooms lock");
        rooms
            .iter()
            .filter(|(_, room)| room.to.includes(user, guilds))
            .map(|(channel_id, room)| VoiceRoom {
                channel_id: channel_id.clone(),
                participants: room.participants.clone(),
            })
            .collect()
    }

    pub fn participants(&self, channel_id: &str) -> Vec<Participant> {
        let rooms = self.rooms.read().expect("rooms lock");
        rooms
            .get(channel_id)
            .map(|room| room.participants.clone())
            .unwrap_or_default()
    }

    /// The channels of a guild in which `person` is in a call, as far as `viewer` can see them.
    pub fn calls_of(&self, person: ObjectId, guild: ObjectId, viewer: ObjectId) -> Vec<String> {
        let person = person.to_hex();
        let rooms = self.rooms.read().expect("rooms lock");
        rooms
            .iter()
            .filter(|(_, room)| {
                room.guild_id == Some(guild)
                    && room.to.includes(viewer, &[guild])
                    && room.participants.iter().any(|p| p.user_id == person)
            })
            .map(|(channel_id, _)| channel_id.clone())
            .collect()
    }

    /// The guild in which a client is in a call.
    pub fn guild_of(&self, session: Session) -> Option<ObjectId> {
        let rooms = self.rooms.read().expect("rooms lock");
        let mut rooms = rooms.values();
        rooms
            .find(|room| room.participants.iter().any(|p| p.session == session))?
            .guild_id
    }
}

pub async fn start(
    port: u16,
    addrs: Vec<SocketAddr>,
    bus: Bus,
    silenced: Silenced,
) -> anyhow::Result<SfuHandle> {
    let socket = UdpSocket::bind(("0.0.0.0", port))
        .await
        .with_context(|| format!("open UDP port {port} for voice"))?;
    let (commands, rx) = mpsc::unbounded_channel();
    let rooms = Rooms::default();
    let sfu = Sfu {
        socket,
        addrs,
        bus,
        rooms: rooms.clone(),
        silenced,
        peers: HashMap::new(),
        events: VecDeque::new(),
    };
    let relay = tokio::spawn(sfu.run(rx));
    tokio::spawn(async move {
        // Without the relay the server would look healthy but have no voice. It is waited for from
        // outside, because a panic ends only the task that it happens in.
        let end = relay.await;
        error!("the voice relay stopped: {end:?}");
        std::process::exit(1);
    });
    Ok(SfuHandle { commands, rooms })
}

struct Sfu {
    socket: UdpSocket,
    addrs: Vec<SocketAddr>,
    bus: Bus,
    rooms: Rooms,
    silenced: Silenced,
    peers: HashMap<Session, Peer>,
    events: VecDeque<(Session, Side, Event)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
    Publish,
    Receive,
}

struct Peer {
    user: User,
    guild_id: Option<ObjectId>,
    to: To,
    channel_id: String,
    muted: bool,
    sharing: bool,
    camera: bool,
    deafened: bool,
    silenced: bool,
    last_sound: Option<Instant>,
    out: Out,
    publish: Conn,
    sources: Sources,
    receive: Option<Receiving>,
    epoch: u32,
    /// By media section.
    keyframe_requests: HashMap<Mid, Instant>,
    speaking: bool,
    last_loud: Option<Instant>,
}

struct Receiving {
    conn: Conn,
    /// An offer the browser has not answered yet. Only one may be open at a time.
    pending: Option<SdpPendingOffer>,
    /// Something changed while an offer was open.
    stale: bool,
    tracks: Vec<Track>,
}

/// Something another participant publishes, as sent to this one.
struct Track {
    mid: Mid,
    from: Session,
    source: Source,
    live: bool,
}

/// A str0m connection and the time it next needs attention.
struct Conn {
    rtc: Rtc,
    wake: Instant,
    /// Network packets that arrived, to tell a blocked network from a failed handshake.
    packets: u64,
    connected: bool,
}

impl Conn {
    fn new(addrs: &[SocketAddr]) -> anyhow::Result<Self> {
        let now = Instant::now();
        let mut rtc = Rtc::builder()
            .set_ice_lite(true)
            .clear_codecs()
            .enable_opus(true, false)
            // Every WebRTC browser can encode and decode VP8.
            .enable_vp8(true)
            .build(now);
        for addr in addrs {
            rtc.add_local_candidate(Candidate::host(*addr, "udp")?);
        }
        Ok(Self {
            rtc,
            wake: now,
            packets: 0,
            connected: false,
        })
    }

    fn input(&mut self, input: Input) {
        if self.rtc.is_alive()
            && let Err(e) = self.rtc.handle_input(input)
        {
            debug!("connection failed: {e}");
            self.rtc.disconnect();
        }
    }

    /// Sends what is due and collects events. Must follow every change to `rtc`.
    fn flush(&mut self, socket: &UdpSocket, mut on_event: impl FnMut(Event)) {
        while self.rtc.is_alive() {
            match self.rtc.poll_output() {
                Ok(Output::Transmit(t)) => {
                    // If the socket is full the packet is lost, as on any network.
                    let _ = socket.try_send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(e)) => on_event(e),
                Ok(Output::Timeout(at)) => {
                    self.wake = at;
                    return;
                }
                Err(e) => {
                    debug!("connection failed: {e}");
                    self.rtc.disconnect();
                }
            }
        }
        self.wake = Instant::now() + Duration::from_secs(3600);
    }
}

impl Peer {
    fn conn(&mut self, side: Side) -> Option<&mut Conn> {
        match side {
            Side::Publish => Some(&mut self.publish),
            Side::Receive => self.receive.as_mut().map(|r| &mut r.conn),
        }
    }

    fn wake(&self) -> Instant {
        let receive = self.receive.as_ref().map(|r| r.conn.wake);
        receive.map_or(self.publish.wake, |r| r.min(self.publish.wake))
    }
}

impl Sfu {
    async fn run(mut self, mut commands: mpsc::UnboundedReceiver<Command>) {
        let mut buf = vec![0u8; 2048];
        loop {
            self.handle_events();
            let idle = Instant::now() + Duration::from_secs(1);
            let wake = self.peers.values().map(Peer::wake).min().unwrap_or(idle);

            tokio::select! {
                command = commands.recv() => match command {
                    Some(command) => self.handle_command(command),
                    None => return,
                },
                received = self.socket.recv_from(&mut buf) => {
                    // Windows reports "port unreachable" from an earlier send here; ignore it.
                    if let Ok((len, source)) = received {
                        self.handle_packet(&buf[..len], source);
                    }
                }
                _ = tokio::time::sleep_until(wake.min(idle).into()) => {}
            }
            self.handle_timeouts();
        }
    }

    fn handle_packet(&mut self, packet: &[u8], source: SocketAddr) {
        let Ok(contents) = packet.try_into() else {
            return;
        };
        let input = Input::Receive(
            Instant::now(),
            Receive {
                proto: Protocol::Udp,
                source,
                // The browser may have used any of the advertised addresses. Which one is
                // not visible behind Docker or NAT, and replies return the same way anyway.
                destination: self.addrs[0],
                contents,
            },
        );
        for (&session, peer) in &mut self.peers {
            for side in [Side::Publish, Side::Receive] {
                if let Some(conn) = peer.conn(side)
                    && conn.rtc.accepts(&input)
                {
                    conn.packets += 1;
                    conn.input(input);
                    let events = &mut self.events;
                    conn.flush(&self.socket, |e| events.push_back((session, side, e)));
                    return;
                }
            }
        }
        debug!(%source, "packet for no known connection");
    }

    fn handle_timeouts(&mut self) {
        let now = Instant::now();
        let mut lost = Vec::new();
        for (&session, peer) in &mut self.peers {
            for side in [Side::Publish, Side::Receive] {
                let Some(conn) = peer.conn(side) else {
                    continue;
                };
                if conn.wake <= now {
                    conn.input(Input::Timeout(now));
                    let events = &mut self.events;
                    conn.flush(&self.socket, |e| events.push_back((session, side, e)));
                }
                if !conn.rtc.is_alive() {
                    lost.push(session);
                }
            }
            if peer.speaking && peer.last_loud.is_none_or(|t| t.elapsed() > SPEAKING_HOLD) {
                peer.speaking = false;
                let message = ServerMsg::VoiceSpeaking {
                    session,
                    speaking: false,
                };
                self.bus.send(peer.to.clone(), &message);
            }
        }
        for session in lost {
            self.fail(session, "The voice connection was lost");
        }
    }

    fn handle_events(&mut self) {
        while let Some((session, side, event)) = self.events.pop_front() {
            match (side, event) {
                (Side::Publish, Event::MediaData(data)) => self.forward(session, data),
                (Side::Receive, Event::KeyframeRequest(request)) => {
                    let wanted = self.peers.get(&session).and_then(|peer| {
                        let tracks = &peer.receive.as_ref()?.tracks;
                        let track = tracks.iter().find(|t| t.mid == request.mid)?;
                        Some((track.from, track.source))
                    });
                    if let Some((from, source)) = wanted {
                        self.request_keyframe(from, source);
                    }
                }
                (side, Event::Connected) => {
                    let peer = self.peers.get_mut(&session);
                    if let Some(conn) = peer.and_then(|p| p.conn(side)) {
                        conn.connected = true;
                        info!(session, ?side, "media connected");
                    }
                }
                (side, Event::IceConnectionStateChange(state)) => {
                    debug!(session, ?side, ?state, "network path");
                }
                _ => {}
            }
        }
    }

    /// Passes one frame from a publisher to everyone receiving it.
    fn forward(&mut self, from: Session, data: MediaData) {
        let Some(peer) = self.peers.get_mut(&from) else {
            return;
        };
        let Some(&(_, source)) = peer.sources.iter().find(|(mid, _)| *mid == data.mid) else {
            return;
        };
        match source {
            Source::Mic if peer.muted || peer.silenced => return,
            Source::Mic => {
                if data.ext_vals.audio_level.is_some_and(|l| l > SPEAKING_DB) {
                    peer.last_loud = Some(Instant::now());
                    if !peer.speaking {
                        peer.speaking = true;
                        let message = ServerMsg::VoiceSpeaking {
                            session: from,
                            speaking: true,
                        };
                        self.bus.send(peer.to.clone(), &message);
                    }
                }
            }
            Source::Screen | Source::ScreenAudio if !peer.sharing => return,
            Source::Camera if !peer.camera => return,
            Source::Screen | Source::ScreenAudio | Source::Camera => {}
        }
        let lost_frame = source.is_video() && !data.contiguous;

        for (&session, peer) in &mut self.peers {
            let Some(receive) = &mut peer.receive else {
                continue;
            };
            let Some(mid) = receive
                .tracks
                .iter()
                .find(|t| t.live && t.from == from && t.source == source)
                .map(|t| t.mid)
            else {
                continue;
            };
            // There is no writer until the browser has answered the offer with this track.
            let Some(writer) = receive.conn.rtc.writer(mid) else {
                continue;
            };
            let Some(pt) = writer.match_params(data.params) else {
                continue;
            };
            if let Err(e) = writer.write(pt, data.network_time, data.time, data.data.clone()) {
                debug!(session, "cannot forward media: {e}");
            }
            let events = &mut self.events;
            receive.conn.flush(&self.socket, |e| {
                events.push_back((session, Side::Receive, e));
            });
        }
        if lost_frame {
            self.request_keyframe(from, source);
        }
    }

    /// Asks a publisher for a complete picture, needed by new viewers and after losses.
    fn request_keyframe(&mut self, session: Session, source: Source) {
        let Some(peer) = self.peers.get_mut(&session) else {
            return;
        };
        let Some(&(mid, _)) = peer.sources.iter().find(|(_, s)| *s == source) else {
            return;
        };
        if peer
            .keyframe_requests
            .get(&mid)
            .is_some_and(|t| t.elapsed() < KEYFRAME_INTERVAL)
        {
            return;
        }
        let Some(mut writer) = peer.publish.rtc.writer(mid) else {
            return;
        };
        if writer
            .request_keyframe(None, KeyframeRequestKind::Pli)
            .is_ok()
        {
            peer.keyframe_requests.insert(mid, Instant::now());
            let events = &mut self.events;
            peer.publish.flush(&self.socket, |e| {
                events.push_back((session, Side::Publish, e));
            });
        }
    }

    fn handle_command(&mut self, command: Command) {
        match command {
            Command::Join {
                session,
                user,
                guild_id,
                to,
                channel_id,
                sdp,
                mids,
                muted,
                out,
            } => {
                self.leave(session);
                let name = user.name.clone();
                let silenced =
                    guild_id.is_some_and(|guild| self.silenced.contains(&(guild, user.id)));
                match self.publisher(&sdp, &mids) {
                    Ok((publish, sources, sdp)) => {
                        let _ = out.send(ServerMsg::VoiceAnswer { sdp });
                        let peer = Peer {
                            user,
                            guild_id,
                            to: to.clone(),
                            channel_id: channel_id.clone(),
                            muted,
                            sharing: false,
                            camera: false,
                            deafened: false,
                            silenced,
                            last_sound: None,
                            out,
                            publish,
                            sources,
                            receive: None,
                            epoch: 0,
                            keyframe_requests: HashMap::new(),
                            speaking: false,
                            last_loud: None,
                        };
                        self.peers.insert(session, peer);
                        info!(session, name, "joined voice");
                        self.room_changed(to, &channel_id);
                    }
                    Err(e) => {
                        warn!(session, name, "cannot join voice: {e:#}");
                        let message = "The server could not set up the voice connection".to_owned();
                        let _ = out.send(ServerMsg::VoiceError { message });
                    }
                }
            }
            Command::Answer {
                session,
                epoch,
                sdp,
            } => self.answer(session, epoch, &sdp),
            Command::Update {
                session,
                muted,
                sharing,
                camera,
                deafened,
            } => {
                let Some(peer) = self.peers.get_mut(&session) else {
                    return;
                };
                peer.muted = muted;
                peer.sharing = sharing;
                peer.camera = camera;
                peer.deafened = deafened;
                let (to, channel_id) = (peer.to.clone(), peer.channel_id.clone());
                self.room_changed(to, &channel_id);
            }
            Command::Leave { session } => self.leave(session),
            Command::SetAudience { channel_id, to } => {
                let mut out = Vec::new();
                let mut occupied = false;
                for (&session, peer) in &mut self.peers {
                    if peer.channel_id != channel_id {
                        continue;
                    }
                    occupied = true;
                    peer.to = to.clone();
                    if !to.includes(peer.user.id, peer.guild_id.as_slice()) {
                        out.push(session);
                    }
                }
                for session in out {
                    self.leave(session);
                }
                if occupied {
                    self.room_changed(to, &channel_id);
                }
            }
            Command::Silence { guild_id, user, on } => {
                if on {
                    self.silenced.insert((guild_id, user));
                } else {
                    self.silenced.remove(&(guild_id, user));
                }
                let mut changed = Vec::new();
                for peer in self.peers.values_mut() {
                    if peer.guild_id == Some(guild_id) && peer.user.id == user {
                        peer.silenced = on;
                        changed.push((peer.to.clone(), peer.channel_id.clone()));
                    }
                }
                for (to, channel_id) in changed {
                    self.room_changed(to, &channel_id);
                }
            }
            Command::Remove {
                channel_id,
                user,
                into,
                by_self,
            } => {
                let peers = self.peers.iter();
                let present: Vec<Session> = peers
                    .filter(|(_, peer)| peer.channel_id == channel_id && peer.user.id == user)
                    .map(|(&session, _)| session)
                    .collect();
                for session in present {
                    let message = match &into {
                        Some(channel_id) => ServerMsg::VoiceMoved {
                            channel_id: channel_id.clone(),
                            by_self,
                        },
                        None => ServerMsg::VoiceEnded {
                            message: "A moderator disconnected you from the call".to_owned(),
                        },
                    };
                    let _ = self.peers[&session].out.send(message);
                    self.leave(session);
                }
            }
            Command::PlaySound {
                session,
                guild_id,
                sound_id,
            } => {
                let Some(peer) = self.peers.get_mut(&session) else {
                    return;
                };
                let too_soon = peer.last_sound.is_some_and(|t| t.elapsed() < SOUND_PAUSE);
                if peer.guild_id != Some(guild_id) || peer.silenced || too_soon {
                    return;
                }
                peer.last_sound = Some(Instant::now());
                let channel_id = peer.channel_id.clone();
                for peer in self.peers.values().filter(|p| p.channel_id == channel_id) {
                    let _ = peer.out.send(ServerMsg::SoundPlayed {
                        session,
                        sound_id: sound_id.clone(),
                    });
                }
            }
            Command::Close { channel_id } => {
                let peers = self.peers.iter();
                let present: Vec<Session> = peers
                    .filter(|(_, peer)| peer.channel_id == channel_id)
                    .map(|(&session, _)| session)
                    .collect();
                for session in present {
                    self.leave(session);
                }
            }
            Command::Restrict {
                channel_id,
                allowed,
            } => {
                let peers = self.peers.iter();
                let out: Vec<Session> = peers
                    .filter(|(_, peer)| {
                        peer.channel_id == channel_id && !allowed.contains(&peer.user.id)
                    })
                    .map(|(&session, _)| session)
                    .collect();
                for session in out {
                    self.leave(session);
                }
            }
            Command::LeaveGuild { session, guild_id } => {
                let peer = self.peers.get(&session);
                if peer.is_some_and(|peer| peer.guild_id == Some(guild_id)) {
                    self.leave(session);
                }
            }
        }
    }

    /// Accepts a browser's offer for its publishing connection.
    fn publisher(
        &mut self,
        sdp: &str,
        mids: &PublishMids,
    ) -> anyhow::Result<(Conn, Sources, String)> {
        let offer = SdpOffer::from_sdp_string(sdp).context("parse offer")?;
        let mut conn = Conn::new(&self.addrs)?;
        let answer = conn.rtc.sdp_api().accept_offer(offer)?;
        let mut sources = vec![
            (Mid::from(mids.mic.as_str()), Source::Mic),
            (Mid::from(mids.screen.as_str()), Source::Screen),
            (Mid::from(mids.screen_audio.as_str()), Source::ScreenAudio),
        ];
        if let Some(mid) = &mids.camera {
            sources.push((Mid::from(mid.as_str()), Source::Camera));
        }
        Ok((conn, sources, answer.to_sdp_string()))
    }

    fn answer(&mut self, session: Session, epoch: u32, sdp: &str) {
        let Some(peer) = self.peers.get_mut(&session) else {
            return;
        };
        if peer.epoch != epoch {
            return; // Meant for a connection that has since been replaced.
        }
        let Some(receive) = &mut peer.receive else {
            return;
        };
        let Some(pending) = receive.pending.take() else {
            return;
        };
        let accepted = SdpAnswer::from_sdp_string(sdp)
            .map_err(anyhow::Error::from)
            .and_then(|answer| Ok(receive.conn.rtc.sdp_api().accept_answer(pending, answer)?));
        if let Err(e) = accepted {
            warn!(session, "bad voice answer: {e:#}");
            self.fail(session, "The voice connection could not be set up");
            return;
        }
        let events = &mut self.events;
        receive.conn.flush(&self.socket, |e| {
            events.push_back((session, Side::Receive, e));
        });
        let videos: Vec<(Session, Source)> = receive
            .tracks
            .iter()
            .filter(|t| t.live && t.source.is_video())
            .map(|t| (t.from, t.source))
            .collect();
        if std::mem::take(&mut receive.stale) {
            self.sync(session);
        }
        for (from, source) in videos {
            self.request_keyframe(from, source);
        }
    }

    fn leave(&mut self, session: Session) {
        if let Some(mut peer) = self.peers.remove(&session) {
            info!(session, name = peer.user.name, "left voice");
            for side in [Side::Publish, Side::Receive] {
                if let Some(conn) = peer.conn(side)
                    && !conn.connected
                {
                    warn!(
                        session,
                        ?side,
                        packets = conn.packets,
                        "media never connected"
                    );
                }
            }
            self.room_changed(peer.to, &peer.channel_id);
        }
    }

    /// Drops a participant and tells their client, which then rejoins.
    fn fail(&mut self, session: Session, message: &str) {
        if let Some(peer) = self.peers.get(&session) {
            let message = message.to_owned();
            let _ = peer.out.send(ServerMsg::VoiceError { message });
            self.leave(session);
        }
    }

    /// Publishes who is in a channel and updates what everyone there receives.
    fn room_changed(&mut self, to: To, channel_id: &str) {
        let mut members: Vec<Session> = self
            .peers
            .iter()
            .filter(|(_, p)| p.channel_id == channel_id)
            .map(|(&s, _)| s)
            .collect();
        members.sort_unstable();
        let participants: Vec<Participant> = members
            .iter()
            .map(|session| {
                let peer = &self.peers[session];
                Participant {
                    session: *session,
                    user_id: peer.user.id.to_hex(),
                    name: peer.user.name.clone(),
                    muted: peer.muted,
                    sharing: peer.sharing,
                    camera: peer.camera,
                    deafened: peer.deafened,
                    silenced: peer.silenced,
                }
            })
            .collect();
        {
            let mut rooms = self.rooms.write().expect("rooms lock");
            if participants.is_empty() {
                rooms.remove(channel_id);
            } else {
                let room = Room {
                    guild_id: self.peers[&members[0]].guild_id,
                    to: to.clone(),
                    participants: participants.clone(),
                };
                rooms.insert(channel_id.to_owned(), room);
            }
        }
        let message = ServerMsg::VoiceState(VoiceRoom {
            channel_id: channel_id.to_owned(),
            participants,
        });
        self.bus.send(to, &message);
        for session in members {
            self.sync(session);
        }
    }

    /// Everything a participant should currently receive.
    fn wanted(&self, session: Session) -> Vec<(Session, Source)> {
        let Some(me) = self.peers.get(&session) else {
            return Vec::new();
        };
        // An app that does not know video would take it for sound.
        let knows_video = me.sources.iter().any(|(_, s)| *s == Source::Camera);
        let mut wanted = Vec::new();
        for (&other, peer) in &self.peers {
            if other == session || peer.channel_id != me.channel_id {
                continue;
            }
            wanted.push((other, Source::Mic));
            if peer.sharing {
                wanted.push((other, Source::Screen));
                wanted.push((other, Source::ScreenAudio));
            }
            if peer.camera && knows_video {
                wanted.push((other, Source::Camera));
            }
        }
        wanted
    }

    /// Brings a receiving connection in line with `wanted`, offering the change if any.
    fn sync(&mut self, session: Session) {
        let wanted = self.wanted(session);
        let users: HashMap<Session, String> = wanted
            .iter()
            .map(|(from, _)| (*from, self.peers[from].user.id.to_hex()))
            .collect();
        let Some(peer) = self.peers.get_mut(&session) else {
            return;
        };

        if let Some(receive) = &mut peer.receive {
            if receive.pending.is_some() {
                receive.stale = true;
                return;
            }
            if receive.tracks.iter().filter(|t| !t.live).count() > MAX_DEAD_TRACKS {
                peer.receive = None;
            }
        }
        if peer.receive.is_none() {
            if wanted.is_empty() {
                return;
            }
            let conn = match Conn::new(&self.addrs) {
                Ok(conn) => conn,
                Err(e) => {
                    warn!(session, "cannot create a voice connection: {e:#}");
                    return;
                }
            };
            peer.epoch += 1;
            peer.receive = Some(Receiving {
                conn,
                pending: None,
                stale: false,
                tracks: Vec::new(),
            });
        }
        let receive = peer.receive.as_mut().expect("created above");

        let mut change = receive.conn.rtc.sdp_api();
        for track in &mut receive.tracks {
            if track.live && !wanted.contains(&(track.from, track.source)) {
                change.set_direction(track.mid, Direction::Inactive);
                track.live = false;
            }
        }
        for (from, source) in wanted {
            let exists = receive
                .tracks
                .iter()
                .any(|t| t.live && t.from == from && t.source == source);
            if exists {
                continue;
            }
            let kind = match source {
                Source::Screen | Source::Camera => MediaKind::Video,
                Source::Mic | Source::ScreenAudio => MediaKind::Audio,
            };
            // What shares a stream is kept in sync by browsers.
            let stream = match source {
                Source::Mic | Source::Camera => format!("person-{from}"),
                Source::Screen | Source::ScreenAudio => format!("screen-{from}"),
            };
            let mid = change.add_media(kind, Direction::SendOnly, Some(stream), None, None);
            receive.tracks.push(Track {
                mid,
                from,
                source,
                live: true,
            });
        }
        if let Some((offer, pending)) = change.apply() {
            receive.pending = Some(pending);
            let tracks = receive
                .tracks
                .iter()
                .filter(|t| t.live)
                .map(|t| TrackInfo {
                    mid: t.mid.to_string(),
                    session: t.from,
                    user_id: users.get(&t.from).cloned().unwrap_or_default(),
                    source: t.source,
                })
                .collect();
            let _ = peer.out.send(ServerMsg::VoiceOffer {
                epoch: peer.epoch,
                sdp: offer.to_sdp_string(),
                tracks,
            });
        }
        let events = &mut self.events;
        receive.conn.flush(&self.socket, |e| {
            events.push_back((session, Side::Receive, e));
        });
    }
}
