# Requirements
- Build a web client app usable on Windows, macOS, Linux, Android and iOS through modern browsers.
- Build server app for linux.
- Have support for text channels and voice channels.
- Voice channels should support server relayed voice communications.
- Voice channels should support screen, window and audio sharing.
- Voice channels should support video from cameras. It is always off at the start of a call.
- Text channels should support basic text messaging.
- Text channels should support message replies and those replies should also be repliable. And all of these replies should be hidden inside the message.
- Text channels should support emoji responses.
- Server should use mongodb as database.
- Server app should be able to deploy with simple docker compose file.
- Server app should be written in rust.
- Client app should be written as a web app (HTML/CSS/TypeScript) and served by the server.

## Product decisions
- Guilds, like Slack workspaces and Discord servers: every guild has its own channels and members. People can create guilds, be in several, and join one by invite. Only members can see what is in a guild.
- Every guild has one owner, who can appoint admins and hand the guild over. The owner and admins manage channels, invites and members, and can delete everyone's messages; they can let all members invite. Everything else is open to all members.
- Channels can be private. Only the people in a private channel know that it exists, which is also true for the owner and admins of the guild.
- Channels have a topic, set by the owner and admins, and pinned messages, which everyone can add.
- Messages can mention people or everyone in a channel. Everyone chooses for each channel whether to be notified of every message, only of mentions and replies, or of nothing.
- Messages can have files, which are stored in the database, so that there is one thing to back up. Pictures, videos and sound are shown in place.
- People can save messages for later, be reminded of them, and write messages that are sent at a later time. A restart of the server neither loses nor repeats them.
- People have a picture, and see who is online, away or offline, and who is writing something.
- Messages can be searched by whoever can see them. Accents and Turkish letters do not have to match.
- Messages are formatted with a small part of Markdown. Links show their own address and get a preview, which the server makes.
- Text can be marked as a spoiler, and so can files. Several lines of code are coloured.
- Messages can be polls, stickers of the guild, or GIFs from an outside service, which is off until whoever runs the server sets a key for it.
- Forums are channels in which everything is a post with a title and replies, with the latest activity first.
- Guilds have a calendar. People say whether they are coming to an event and are reminded of it.
- Direct messages between two people and group chats of up to 10, outside of guilds, for people who have a guild in common.
- People can secure their account with an authenticator app, see where it is signed in and sign those devices out. There is no email: whoever runs the server makes links for forgotten passwords, and everyone can save recovery codes.
- In calls, everyone chooses how loud they hear each of the others, and can deafen themselves or use push to talk. Conversations can be calls too, which ring. Guilds have a soundboard, and moderators who can mute, move and disconnect people.
- The microphone is cleaned up before it is sent: echo, noise and typing are removed, the volume is evened out, and it can open only when someone speaks. Other sounds get quieter while someone speaks, and pauses have a soft noise. Each of these can be turned off.
- No end-to-end encryption; rely on in-transit encryption (TLS/WSS, DTLS-SRTP for WebRTC) for MITM protection.
- Media uses WebRTC with server-side relay/SFU behavior.
- Mobile targets (Android and iOS) are first-class with best-effort full feature parity; platform-specific limitations (e.g. window/system-audio capture semantics) should be handled as close to desktop parity as possible.
- Web-first client: one TypeScript web app shared across all platforms; browser WebRTC APIs (`getUserMedia`, `getDisplayMedia`, `RTCPeerConnection`) are used for media. Optional native wrappers may be added later for packaging/permissions, but are not required for the core client.

