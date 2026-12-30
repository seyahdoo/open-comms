//! One WebSocket per open client: live updates out, voice signalling both ways.

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, Uri, header},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{broadcast::error::RecvError, mpsc};
use tracing::debug;

use crate::{
    App,
    auth::User,
    call, chat, devices,
    error::{Error, Result},
    events::{ClientMsg, Event, ServerMsg, encode},
    guild,
    sfu::Command,
    sound,
};

const PING_EVERY: Duration = Duration::from_secs(20);
const SILENCE_LIMIT: Duration = Duration::from_secs(50);

pub async fn upgrade(
    State(app): State<App>,
    user: User,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response> {
    if !same_origin(&headers) {
        return Err(Error::Forbidden("Cross-site connections are not allowed"));
    }
    Ok(ws
        .max_message_size(256 * 1024)
        .on_upgrade(move |socket| run(app, user, socket)))
}

/// Browsers do not apply the same-origin policy to WebSockets, so check it here.
fn same_origin(headers: &HeaderMap) -> bool {
    let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let Some(origin) = text(header::ORIGIN) else {
        return true; // Not a browser.
    };
    let origin: Option<Uri> = origin.parse().ok();
    match (origin.as_ref().and_then(Uri::authority), text(header::HOST)) {
        (Some(origin), Some(host)) => origin.as_str().eq_ignore_ascii_case(host),
        _ => false,
    }
}

async fn run(app: App, user: User, socket: WebSocket) {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let session = NEXT.fetch_add(1, Ordering::Relaxed);
    debug!(session, name = user.name, "connected");

    let (mut sink, mut stream) = socket.split();
    let (direct_tx, mut direct) = mpsc::unbounded_channel::<ServerMsg>();
    // Subscribe before taking the snapshot, so nothing falls between the two.
    let mut events = app.bus.subscribe();
    let mut revoked = app.revoked.subscribe();
    let Ok(mut guilds) = guild::of_user(&app.db, user.id).await else {
        return;
    };
    let hello = ServerMsg::Hello {
        session,
        voice: app.sfu.rooms(user.id, &guilds),
        ringing: app.rings.of(user.id),
        max_upload: app.max_upload,
        gif_key: app.gif_key.as_deref().map(str::to_owned),
    };
    if sink.send(Message::Text(encode(&hello))).await.is_err() {
        return;
    }

    app.push.connect(user.session(), session, direct_tx.clone());
    app.presence.set(user.id, session, false);
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut last_heard = Instant::now();
    let mut last_seen = Instant::now();
    loop {
        let out = tokio::select! {
            incoming = stream.next() => {
                let Some(Ok(message)) = incoming else { break };
                last_heard = Instant::now();
                match message {
                    Message::Text(text) => {
                        handle(&app, &user, session, &direct_tx, &text).await;
                        continue;
                    }
                    Message::Close(_) => break,
                    _ => continue,
                }
            }
            Some(message) = direct.recv() => Message::Text(encode(&message)),
            event = events.recv() => match event {
                Ok(Event::Message(to, text)) if to.includes(user.id, &guilds) => Message::Text(text),
                Ok(Event::Joined { user: who, id, guild }) if who == user.id => {
                    // Asking again is right even when joining and leaving overtake each other.
                    let Ok(now) = guild::of_user(&app.db, user.id).await else { break };
                    guilds = now;
                    if !guilds.contains(&id) {
                        continue;
                    }
                    let voice = app.sfu.rooms(user.id, &[id]);
                    Message::Text(encode(&ServerMsg::GuildJoined { guild: *guild, voice }))
                }
                Ok(Event::Left { user: who, id }) if who == user.id => {
                    let Ok(now) = guild::of_user(&app.db, user.id).await else { break };
                    guilds = now;
                    if guilds.contains(&id) {
                        continue;
                    }
                    app.sfu.send(Command::LeaveGuild { session, guild_id: id });
                    Message::Text(encode(&ServerMsg::GuildLeft { guild_id: id.to_hex() }))
                }
                Ok(_) => continue,
                // Too slow to keep up. The client reconnects and reloads what it missed.
                Err(RecvError::Lagged(_) | RecvError::Closed) => break,
            },
            Ok(revoked) = revoked.recv() => {
                if revoked.applies_to(&user) {
                    break;
                }
                continue;
            }
            _ = ping.tick() => {
                if last_heard.elapsed() > SILENCE_LIMIT {
                    break;
                }
                if last_seen.elapsed() >= devices::SEEN_EVERY {
                    last_seen = Instant::now();
                    // Also ends connections whose session has expired, or was ended on the
                    // command line.
                    if let Ok(false) = devices::seen(&app.db, user.session()).await {
                        break;
                    }
                }
                Message::Ping(Default::default())
            }
        };
        let sent = tokio::time::timeout(Duration::from_secs(10), sink.send(out)).await;
        if !matches!(sent, Ok(Ok(()))) {
            break;
        }
    }
    app.push.disconnect(user.session(), session);
    app.presence.close(user.id, session);
    app.sfu.send(Command::Leave { session });
    debug!(session, "disconnected");
}

async fn handle(
    app: &App,
    user: &User,
    session: u64,
    direct: &mpsc::UnboundedSender<ServerMsg>,
    text: &str,
) {
    let message = match serde_json::from_str::<ClientMsg>(text) {
        Ok(message) => message,
        Err(e) => {
            debug!(session, "ignoring malformed message: {e}");
            return;
        }
    };
    app.sfu.send(match message {
        ClientMsg::VoiceJoin {
            channel_id,
            sdp,
            mids,
            muted,
            rejoin,
        } => {
            let channel = match chat::voice_channel(app, user.id, &channel_id).await {
                Ok(channel) => channel,
                Err(e) => {
                    let _ = direct.send(match e {
                        // The app does not try this again.
                        Error::Forbidden(reason) => ServerMsg::VoiceEnded {
                            message: reason.to_owned(),
                        },
                        _ => ServerMsg::VoiceError {
                            message: "That voice channel does not exist".to_owned(),
                        },
                    });
                    return;
                }
            };
            let (guild_id, to) = (channel.guild_id, channel.audience());
            if !rejoin {
                // Taken before joining, so it holds only the others.
                let present = app.sfu.participants(&channel_id);
                let (app, user) = (app.clone(), user.clone());
                // In the background, so that slow push services do not hold up the call.
                tokio::spawn(async move {
                    if channel.guild_id.is_none() {
                        if present.is_empty() {
                            call::ring(app, user, channel).await;
                        }
                        return;
                    }
                    app.push
                        .voice_joined(&app.db, &user, &channel, &present)
                        .await;
                });
            }
            Command::Join {
                session,
                user: user.clone(),
                guild_id,
                to,
                channel_id,
                sdp,
                mids: Box::new(mids),
                muted,
                out: direct.clone(),
            }
        }
        ClientMsg::VoiceAnswer { epoch, sdp } => Command::Answer {
            session,
            epoch,
            sdp,
        },
        ClientMsg::VoiceUpdate {
            muted,
            sharing,
            camera,
            deafened,
        } => Command::Update {
            session,
            muted,
            sharing,
            camera,
            deafened,
        },
        ClientMsg::VoiceLeave => Command::Leave { session },
        ClientMsg::PlaySound { sound_id } => {
            // The same goes for sounds that have just been deleted.
            let _ = sound::play(app, session, sound_id).await;
            return;
        }
        ClientMsg::DeclineCall { channel_id } => {
            call::decline(app, user, channel_id);
            return;
        }
        ClientMsg::Visible { visible } => {
            app.push.set_visible(user.session(), session, visible);
            app.presence.set(user.id, session, visible);
            return;
        }
        ClientMsg::Typing { channel_id } => {
            // What cannot be shown is not worth an answer.
            let _ = chat::show_typing(app, user, channel_id).await;
            return;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_must_match_host() {
        let check = |origin: Option<&str>, host: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, host.parse().unwrap());
            if let Some(origin) = origin {
                headers.insert(header::ORIGIN, origin.parse().unwrap());
            }
            same_origin(&headers)
        };
        assert!(check(Some("http://localhost:8081"), "localhost:8081"));
        assert!(check(Some("https://chat.example"), "chat.example"));
        assert!(check(None, "localhost:8081"));
        assert!(!check(Some("http://localhost:8080"), "localhost:8081"));
        assert!(!check(Some("https://evil.example"), "chat.example"));
        assert!(!check(Some("null"), "chat.example"));
    }
}
