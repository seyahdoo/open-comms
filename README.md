# Open Comms

Text and voice channels in the browser, on your own server. See [Requirements.md](Requirements.md)
for what it is meant to do.

- **Guilds:** groups with their own channels and members, like Slack workspaces and Discord servers. Only
  members can see what is in a guild.
- **Direct messages:** between two people or in a group of up to 10, outside of guilds, also as calls.
- **Text:** messages, replies to replies (folded away inside the message), emoji reactions, all live. With
  formatting, files and pictures, polls, stickers, and previews of the pages that messages link to.
- **Forums and events:** channels in which every topic is a post of its own, and a calendar for each guild.
- **Voice and video:** relayed by the server, with cameras, and screen, window and audio sharing. With a volume
  for each person, push to talk and a soundboard.
- **Finding your way:** an inbox with everything unread and all mentions, search, and Ctrl+J to go to a channel by
  typing its name.
- **App:** can be installed on phones and computers, with notifications for new messages and, if wanted, for
  people joining a voice channel.
- **Accounts:** by invite only, with a name and a password. Only the author can edit a message. The owner and
  admins of a guild manage it, and choose what everyone and what groups of people may do.

## Run

You need Docker.

1. Copy `.env.example` to `.env` and set `MEDIA_HOST` to this machine's network address, such as
   `192.168.1.10`. Voice needs it; everything else works without.
2. `docker compose up --build -d`
3. `docker compose exec app open-comms invite` prints an invite code for the first account.
4. Open http://localhost:8080, choose "I have an invite" and enter the code.

The owner and admins of a guild, and those they allow to, can invite others to it, with "Invite" at the bottom of the channel list. A
link lets one person in, with a new account or the one they have, and works for 7 days. It starts with
the address you have the app open at, so make it at an address that the other person can reach.

`docker compose stop` stops it, and `docker compose down` removes the containers. Both keep the data.
`docker compose down -v` also deletes the data.

### Formatting

| Write | To get |
| --- | --- |
| `**bold**`, `*italic*` or `_italic_`, `~~strikethrough~~` | what they say; Ctrl+B and Ctrl+I work too |
| `` `code` `` | code, in which nothing else counts as formatting |
| `\|\|spoiler\|\|` | text that stays hidden until someone clicks it |
| ```` ``` ```` on the lines before and after | several lines of code, coloured with the language after the first marks, such as ```` ```python ```` |
| `> ` at the start of a line | a quote |
| `- ` or `1. ` at the start of a line | a list |

The first three links in a message get a preview. The server loads the pages for that, so readers do not
reveal themselves to other sites, but those sites do see a request from the server. It only asks public
IPv4 addresses, never machines in its own network. The author can remove the previews of a message.

### Emoji

The owner and admins of a guild, and those they allow to, can add up to 100 emoji to it, in the guild's window.
Pictures become small; GIFs stay as they are and can have up to 256 KB. Write `:name:` to use one, with
suggestions after two letters, or choose it as a reaction. They work in the channels of their guild. In direct
messages, you can use those of all your guilds, and everyone there sees them. When an emoji is deleted, its name
is left where it was used.

### Stickers and GIFs

Stickers are larger pictures that are sent as a message of their own, with the smiling page next to the input. A
guild can have up to 50, of up to 512 KB each. The same people add them, in the same window, and they work in
the same places as the guild's emoji.

The same button searches for GIFs once the server has a key for [KLIPY](https://klipy.com), which is free:

1. Make an account at [partner.klipy.com](https://partner.klipy.com) and create a key for a web app.
   It starts as a test key, for 100 searches an hour. A form there asks for a key without that limit.
2. Set `KLIPY_KEY` in `.env` and run `docker compose up -d`.

KLIPY only allows apps to load its GIFs directly. So unlike with previews of links, KLIPY sees the network
address of everybody who searches for a GIF or sees one, but not who they are here or what they write. Without
a key, no app contacts KLIPY and the search is not shown.

### Polls

The bars next to the input start a poll with up to 10 answers. People choose one or, if you allow it, several,
and can change their mind until it ends, which is at a time you choose or when you end it. Everybody in the
channel can see who chose what. The question and the answers cannot be changed after sending.

### Mentions and notifications

Write `@` and choose a name to mention someone, or `@everyone` for all who can see the channel. In a guild, the
name of a group, such as `@Moderators`, mentions everyone in it who can see the channel. Mentions and
replies to you are counted on the channel and its guild. Editing a message notifies nobody.

The bell on top of a channel or conversation chooses what you are notified of there: every message, only
mentions and replies to you, or nothing. With "Nothing" it does not show up as unread either.

### Inbox

The inbox, on top of the bar on the left, has everything that waits for you, behind four buttons. The big number says
how much there is behind the one you chose.

- Unread: what you have not read in all guilds and conversations, those with mentions first. It shows the newest 15
  messages of each channel. A click on one leads to it, and "Read" is for what you do not want to open. Channels set to
  "Nothing" are left out.
- Mentions: everything that mentioned you or replied to you, also after you have read it. The number only counts new ones.
- Saved: the messages you saved for later.
- Reminders: your reminders and scheduled messages, see [Later](#later).

The number on the inbox itself counts unread messages, and reminders and scheduled messages that need you.

### Going to a channel

Ctrl+J (⌘J on a Mac) or "Jump to…" above the channels opens a channel, a conversation or a person when you type part of
the name. The name of the guild counts too, so `general chess` finds #general in the guild "Chess". Before you type,
it lists what is new and what was used last.

### Reading, linking and forwarding

The menu of a message can mark it as unread, together with everything after it. The channel then stays unread
until you open it again, and a line shows where the new messages start.

"Copy link" gives an address that leads to the message, for those who can see it. "Forward" puts a copy of the
message, with its files, in another channel or conversation. The copy stays when the original is changed or
deleted. It says who wrote the message, and where only to people who can see that channel.

### Files

A message can have up to 10 files, from the button next to the input, by pasting, or by dropping them on the
page. Pictures, videos and sound show up in the message, everything else can be downloaded. The eye next to a
file hides it until someone clicks it. Only people who can see the message can get its files, and they are
deleted with it.

Files are stored in the database, so whatever backs up the `mongo` volume covers them too. It grows by their
size, so keep an eye on the free space. One file can have 50 MB, which `MAX_UPLOAD_MB` in `.env` changes. A
proxy in front of the app may have a limit of its own.

### Voice and video clips

The microphone next to the input records a voice or video clip of up to 5 minutes, to listen to before it is
sent. A clip is a file like any other: a minute of voice takes about 0.5 MB, a minute of video about 8 MB.

### Forums

A forum is a kind of channel for topics that should not get lost in one long conversation. Everything written
there is a post with a title, and the replies are inside it. The list shows the posts with the latest reply
first, or the newest posts, or those with the most replies; every device remembers its choice. Notifications, permissions, search and archiving work as in text channels, but posts cannot be
scheduled. The kind of a channel cannot be changed later.

A forum can have up to 20 tags, such as "Bug" or "Answered", which are made in its settings. A post can have up to 5
of them. Its author chooses them, and those who may change channels can change them later too. A click on a tag above
the posts shows only the posts that have it.

### Events

"Events" above the channels shows what a guild has planned. Everybody who may write in the guild can plan an
event, with a start, a place or a voice channel, and optionally an end. Who says "I'm coming" is reminded
15 minutes before the start, or at another time they choose, also with a notification on devices that have them
turned on. They are told as well when the event gets a new time or is cancelled. Whoever planned it can change
or cancel it, and so can those who may change the guild's settings. An event in a voice channel is only
shown to people who see that channel. Events disappear from the list when they are over.

An event can repeat every day, every weekday, every week, every two weeks or every month, until a last day if there
is one. The list shows the next time only, and moves on when that is over. Who is coming stays coming every time,
and is reminded every time. "Skip once" leaves out the next time. The hour stays the same in the time zone of whoever
planned it when the clocks change, and an event on the 31st is on the last day of shorter months.

### Calls

Click someone's name in a call to choose how loud you hear them, up to twice as loud as normal. The sound that
they share with their screen has a volume of its own. Both are kept on the device.

The headphones stop everything you hear, and mute you until you turn them back on.

"Sound settings", behind the gear in a call, are kept on each device and also change a call that is going on:

- The microphone is on when you speak, always, or while you hold a key or the button that shows up during calls (push
  to talk). In browsers, the key works only while the page is in front. In the apps for [Windows](#the-app-for-windows),
  [Macs](#the-app-for-macs) and [Linux](#the-app-for-linux) it always works.
- "Strong" noise removal takes out everything that is not a voice, such as typing and fans, on your own device. That
  includes music and singing without words, so choose "Always" and "Off" to play something for others. "Basic" is the
  noise removal of the browser.
- Echo removal and evening out how loud you are come from the browser, and can be turned off.
- While someone else speaks, shared screens and the soundboard get quieter for you.
- While nobody speaks, there can be a very soft noise, so that the call does not seem dead. It is off until you turn
  it on.

Computers start with "When I speak" and "Strong". Phones start with "Always" and "Basic",
because they may stop such processing in the background, and iPhones have had crackling sound with it.

The phone on top of a direct message or group chat calls the people in it. It rings for 45 seconds on all devices
where they have the app open, and shows up as a notification on those that have them turned on. It does not ring for
people who do not want to be disturbed, have blocked the caller or have set the conversation to "Nothing". If nobody answers, "Missed call" is
left as a message. Browsers only play the ringtone after a click somewhere in the app.

The soundboard plays short sounds to everyone in the call. A guild can have 50 of up to 10 seconds, added in the guild's
window by the same people who manage its emoji. Everyone can turn the sounds down for themselves. Calls outside of
guilds have none.

People who moderate calls find more behind the names of others: muting someone for everyone, moving them to another
voice channel, and disconnecting them. Being muted lasts until a moderator undoes it, also after joining again or a
restart. Someone who was disconnected can join again; to keep them out, time them out or change
who may join calls. To move someone, they can also drag them to another voice channel in the list of channels. Everyone
can drag themselves there to change channels during a call. On a touch screen, rest the finger on the person for a moment first.

### Later

The menu of a message can save it for later or remind you of it, and the clock next to the input sends a
message at a time you choose. All of that is in the inbox. The number there also counts reminders
whose time has come and messages that could not be sent. Reminders also arrive as notifications on devices
that have them turned on. If the server was off at the time, everything happens as soon as it is back.
Scheduled messages can only have text, no files.

### Profiles

A click on your name lets you choose a picture. The dot next to people shows whether they are there: green
means online, half yellow means that they have not had the app on screen for 5 minutes, and an empty one means
that they do not have it open. While someone writes, the others in the channel see it below the input.

The same window sets a status, such as "In a meeting", which can go away by itself. It also has room for a few words
about you. Others see them when they click your name in a message or in the list of members, together with your
groups in that guild.

"Theme" there chooses the colours of the app from fourteen themes. "Like the system" is Plaster, or Night when the device
uses dark colours. The choice is for one device, so a phone and a computer can look different. Buttons play short notes,
which can be turned off there and are always silent during a call.

"Do not disturb" there stops the notifications on all your devices, once until a time you choose, or every day
between two times. The hours follow the time zone of the device you set them on. Others see a moon next to your
name. What you missed is marked as unread, but not sent later. Reminders and problems with your scheduled
messages still arrive.

### Signed-in devices

"Devices" in the same window lists where your account is signed in, with the browser, the system and when it
was last used, and signs out single devices or all others. That takes effect at once, also for a call, and ends
their notifications. A device stays signed in for 30 days.

### Two-factor sign-in

Turned on in the same window, signing in takes a code from an authenticator app on top of the password. It works
with every app that follows the usual standard (TOTP). Devices that are signed in already stay signed in.

Whoever has no recovery codes yet gets some at that point. A recovery code replaces the app if the phone is
gone, or a forgotten password, but never both at once: a new password then still takes a code from the app.
Who has lost both needs a reset link, see [Forgotten password](#forgotten-password).

### Search

The magnifying glass on top, or Ctrl+K, finds messages in everything you can see. A message has to contain all
of the words, in any order; parts of words count too, and so do the names of files. Accents and big letters
make no difference, so `isik` also finds `IŞIK` and `ışık`.

It can be limited to a guild, a channel or a conversation. The button next to that has more filters: who wrote
it, on which days, and whether it has files, pictures, links or a poll. With a filter, no words are needed.

### Guilds

The bar on the left lists your guilds, and "+" there creates one or joins one by invite. Click the name of
the guild above the channels to see its members or leave it, and to manage it.

A guild shows its initials until it has an icon, which is chosen in the guild's window. The app cuts a square out of
the middle of the picture. Transparent parts stay transparent, and animations stand still.

| | Member | Admin | Owner |
| --- | --- | --- | --- |
| Read, react | yes | yes | yes |
| Write messages, plan events | unless turned off | yes | yes |
| Join calls | unless turned off | yes | yes |
| Pin messages | unless turned off | yes | yes |
| Mention everyone or a group | unless turned off | yes | yes |
| Invite people | if allowed | yes | yes |
| Delete other people's messages | if allowed | yes | yes |
| Add, change, archive and delete channels, and sort them into sections | if allowed | yes | yes |
| Remove people, ban them, time them out | if allowed, but no other moderator | only members | yes |
| Change other people's nicknames | | yes | yes |
| Read the log | | yes | yes |
| Add and delete emoji, stickers and sounds | if allowed | yes | yes |
| Mute, move and disconnect people in calls | if allowed, but no other moderator | only members | yes |
| Rename the guild, choose its icon, cancel open invites, change and cancel other people's events | if allowed | yes | yes |
| Choose permissions and groups | | yes | yes |
| Appoint admins, hand the guild over, delete it | | | yes |

What members may do is chosen under "Permissions" in the guild's window. "Everyone" holds what all members may
do. Groups, such as "Moderators", allow the people in them more. Someone in several groups may do what any
of them allows; a group cannot take away what everyone may do. Changes count at once, also for a call that
someone is in.

A group can have a colour, which the names of its members get in that guild. For someone in several groups, the first
one in the list that has a colour counts.

The settings of a channel can choose who may write, pin, mention everyone and groups or delete messages there, or join
its calls: the same people as in the rest of the guild, everyone, or only some groups. For an announcements
channel, let only some groups write, or nobody but the owner and admins by choosing no group. Only the
owner and admins choose this.

Those who manage channels add new ones in the guild's window. Channels can be sorted under sections, such as
"Projects", which are added, renamed and moved there too. The section of a channel is chosen when adding it, or later in
its settings. Channels without one are at the top. To sort channels, drag them in the list, also into another section;
on a touch screen, rest the finger on one for a moment first. Empty sections show up while dragging. At first, text channels
are above voice channels. The order and the sections are the same for everyone;
which ones are folded is up to each device. A folded one still shows channels with something new. Everyone in the guild
can find out the names of sections, also of those where they see no channel.

Archiving puts a channel away without deleting anything, in its settings. It moves to "Archived" at the
bottom, where everyone who saw it can still read and search it, but not write, react, pin or join calls. Whoever
manages channels can bring it back. Its name is free for a new channel in the meantime.

Whoever creates a guild owns it. Removing someone also cancels the invites they made. Deleting a channel
deletes its messages for good, and deleting a guild deletes everything in it, for everyone.

In the guild's window, everyone can choose a nickname, which replaces their name in that guild only. It cannot be the
name or nickname of someone else there.

The same settings choose who sees the channel: everyone in the guild, or only some groups. Others cannot find
out that it exists. The people in the groups can read what was written before. The owner and admins see it
too, unless that is turned off; then they have to be in one of the groups. They can put themselves in one,
so this does not keep secrets from them. If all groups of a channel are deleted, only the owner and admins see
it. Everyone in a guild can see its groups and who is in them. At least one channel is for everyone.

This replaces private channels. When a server is updated, the people in each private channel become a group,
named "Private 1" and so on, and the same people see the channel as before.

A new server starts with one guild, "Open Comms", which is also where invites from the command line lead.
On a server from before there were guilds, it holds all channels and everybody who had an account.
Its owner is the person with the oldest account. They can hand it over in the app, or whoever runs the
server can choose someone else in the guild:

```
docker compose exec app open-comms make-owner NAME
```

### Keeping order

A moderator is whoever may remove people, ban them, time them out, or mute, move and disconnect them in calls.
Moderators cannot do any of that to each other. Whoever may do one of the first three finds that in the guild's window, behind "Manage" next to a
member. All three can come with a reason, which the person does not get to see.

- **Remove:** they can come back with a new invite.
- **Ban:** no invite lets them back in until the ban is lifted, under "Banned people". It is the account that is
  banned, so who can get an invite for a new account could still return.
- **Time out:** for between 5 minutes and 4 weeks they can read, but not write, react, pin or join calls in this guild. Leaving
  and coming back does not end it. Everyone in the guild can see it. Admins cannot be timed out.

Slow mode, in the settings of a text channel, lets people write there only once in a time between 5 seconds and 6
hours. It does not hold for those who manage channels or may delete messages there. A scheduled message waits until it is
its turn.

The "Log" in the guild's window tells what was done in the last 90 days, by whom and why: people who were removed, banned, timed
out or renamed, messages of others that were deleted, and changes to channels, permissions, groups, emoji, sounds and the guild
itself, and people who were muted, moved or disconnected in calls. Only the owner and admins see it. What happened in a channel that an admin could not see is left out for them.

### Blocking someone

The menu of a message and the button on top of a direct conversation block a person. The two can then no longer write to or call each other
alone, or put each other in a group chat. In guilds and group chats their messages are folded away, and nothing they do
notifies you or shows as unread. They are not told, but can notice that they cannot write to you. In calls with others you still hear each
other. "Blocked people" in the account window lists them.

### Deleting an account

At the bottom of the account window. It removes the name, password, picture, devices and memberships for good, and
guilds that only this person was in. Messages stay, as written by "Deleted user"; who wants them gone has to delete
them first. Guilds with other people in them have to be handed over or deleted before. Whoever runs the server can only
delete their account after making someone else the one who does, see [Forgotten password](#forgotten-password).

### Direct messages

The button on top of the list of guilds opens them. People can write to everyone who is in a guild with
them. A direct conversation can still be read, but not continued, when its two people are no longer in a
guild together. Everyone in a group chat can name it and add people, who can then read everything
written before. Only the people in a conversation can see it, in the app; whoever runs the server can
read the database.

The cross next to a conversation in the list closes it; on phones, open it and choose "Close conversation" behind
the button with three dots. It is then no longer in the list, on all devices of whoever closed it. Nothing is deleted,
and the others do not notice. It comes back when somebody writes in it, or when it is opened again with "New
message", "Jump to…" or the search. Closing a group chat is not leaving it: its messages still arrive.

### The app for Android

It shows the same app as the browser and adds what phones do not let web apps do:

- Calls go on while it is in the background or the screen is off.
- It rings like a phone when someone calls, also when locked, with "Answer" and "Decline".
- The screen turns off while the phone is at the ear.

It is not in the store. The newest one is always
[open-comms.apk](https://github.com/seyahdoo/open-comms/releases/download/apps/open-comms.apk), for Android 10 or later.
Open it on the phone and allow the browser to install apps. The bell turns on notifications, which come through the Google
services of the phone. Google sees when something is sent, but not what.

The interface comes from the server, so it is always up to date. The app itself only has to be installed again when
something in `apps/android/` changes.

### The app for iPhones

It shows the same app as the browser. Calls go on while it is in the background or the screen is off, and the screen turns
off while the phone is at the ear. It has no notifications and does not ring while it is in the background, because Apple
only allows that with a paid developer account. The web app on the Home Screen can (see
[below](#as-an-app-with-notifications)), and can stay installed next to this one.

It is not in the store. The newest one, for iOS 17 or later, is always
[open-comms.ipa](https://github.com/seyahdoo/open-comms/releases/download/apps/open-comms.ipa). Installing it takes a
computer and an Apple account, which can be a free one:

1. Install [Sideloadly](https://sideloadly.io) and, on Windows, iTunes from Apple's website, not the one from the
   Microsoft Store.
2. Connect the iPhone with a cable, drop the `.ipa` on Sideloadly, enter the Apple account and start.
3. On the iPhone, trust the account under Settings > General > VPN & Device Management, and turn on Settings >
   Privacy & Security > Developer Mode.

With a free account, Apple lets the app work for 7 days. Sideloadly can renew it by itself while the computer is on and the
iPhone is in the same Wi-Fi. The interface comes from the server, so it is always up to date. The app itself only has to be
installed again when something in `apps/ios/` changes.

### The app for Windows

It shows the same app as the browser and adds what browsers do not let pages do:

- It keeps running next to the clock when its window is closed, so that calls go on and messages and calls reach you. A
  right-click on its icon quits it. It also starts with Windows, which the same menu turns off.
- Push to talk works while another program is in front, such as a game. That program notices the key too. It does not work
  while a program that runs as administrator is in front.
- When you share the sound of the computer, the others do not hear themselves.
- Someone who calls can be answered or declined in the notification.

Download [open-comms-setup.exe](https://github.com/seyahdoo/open-comms/releases/download/apps/open-comms-setup.exe) and
open it. It installs without questions, only for you, on Windows 10 or later with a 64-bit Intel or AMD processor. Windows
warns that it does not know the app, because it is not signed: choose "More info" and "Run anyway".

It looks for newer versions on GitHub every 4 hours and installs them while its window is closed and there is no call, or
with "Restart to update" in the menu. Notifications are on from the start and come directly from the server, not through a
push service, so there are none while the app is not running.

### The app for Macs

It adds the same things to what the browser shows as [the app for Windows](#the-app-for-windows). It keeps running in the
menu bar when its window is closed; "Quit" in the menu of its icon there ends it. It also opens at login, which the same
menu turns off.

1. Download [open-comms.dmg](https://github.com/seyahdoo/open-comms/releases/download/apps/open-comms.dmg), for macOS 14.2 or
   later, with an Apple or Intel processor. Open it and drag the app into the Applications folder.
2. Open the app. macOS refuses, because Apple has not checked it: choose "Done".
3. In the system settings, under "Privacy & Security", choose "Open Anyway" at the bottom. This is only needed once.

macOS asks before the app may send notifications, use the microphone or the camera, or record the screen and the sound of
the computer. For push to talk in other programs, it has to be allowed under "Input Monitoring", which macOS asks for in the
first call with push to talk. After allowing that or recording the screen, quit the app and open it again. "Answer" and "Decline" are under
"Options" when the pointer is on the notification. To keep the notification of a call on screen, choose the persistent
style for the app in the notification settings of macOS.

It installs newer versions like the app for Windows. macOS recognizes them by the name of the app alone, because the app has
no certificate from Apple. So another program that already runs on the same Mac could pretend to be this app and use what
you have allowed it.

### The app for Linux

It adds the same things to what the browser shows as [the app for Windows](#the-app-for-windows), except that it cannot
share the sound of the computer: the others would hear themselves. It is a single file for all distributions, on 64-bit
Intel and AMD processors:

```
mkdir -p ~/Applications && cd ~/Applications
curl -LO https://github.com/seyahdoo/open-comms/releases/download/apps/open-comms.AppImage
chmod +x open-comms.AppImage && ./open-comms.AppImage
```

After that it is in the menu of the desktop, and it opens at login. To remove it, quit it and delete the file.

- When its window is closed, it keeps running. Open it again to see the window. Ctrl+Q ends it, and so does "Quit" in the
  menu of its icon next to the clock, which some desktops, such as GNOME, only show with an extension. The menu of that icon
  also turns off opening at login. Without the icon, the desktop's own settings for that do.
- With Wayland, which most desktops use by now, the desktop itself asks which screen or window to share, and which key to use
  for push to talk. Other programs do not get this key during the call, so choose one that you do not need. This works with
  KDE Plasma, Hyprland, and GNOME 48 or later. With X11, push to talk works like on Windows.

It installs newer versions like the app for Windows, by replacing the file. Ubuntu 24.04 and later do not let such files
use the extra protection that browsers have around pages (the sandbox), so the app runs without it there. It only ever shows
the page of your own server.

### As an app, with notifications

Both need HTTPS with a proper certificate (or localhost). The buttons are at the top of the channel list.

- **Windows, macOS, Linux, Android:** "Install app" gives it its own icon and window in Chrome and Edge.
  The bell turns on notifications, also without installing.
- **iPhone, iPad:** open the Share menu and choose "Add to Home Screen". Notifications only work in the
  app on the Home Screen, so turn them on there.

A device with notifications on gets one for every message by someone else in your guilds and
conversations, unless it has the app on screen. They go through the push service of the browser's maker (Google, Apple, Mozilla or
Microsoft), which sees when something is sent and to which device, but not what: the text is encrypted.
The server must be able to reach these services over HTTPS.

With notifications on, the bell opens their settings. There, a device can also ask for a notification when
someone joins a voice channel. People who are in that channel already do not get one, and neither does
anyone when a person comes back within 5 minutes or after a lost connection.

### Forgotten password

There is no email involved. There are three ways back into an account, and each signs out its other devices:

- **A link from whoever runs the server.** They open their account window by clicking their name, choose "Reset
  someone's password" and send the link to the person. It works once, within 24 hours. People with two-factor
  sign-in still need their code, unless the link is made to turn that off.
- **A recovery code.** Everyone can make 8 of them in the account window and save them. "Forgot password?" on
  the sign-in page takes the name, one code and a new password. Each code works once.
- **A command on the server,** if whoever runs it has forgotten theirs. It prints a new password, which can be
  changed afterwards in the account window, and turns two-factor sign-in off:

```
docker compose exec app open-comms reset-password NAME
```

One person runs the server in this sense: whoever made its first account. On a server from before there were
reset links, it is the owner of the original guild. Handing over the guild does not change it, because
these links open an account with all its guilds and conversations. This does:

```
docker compose exec app open-comms make-runner NAME
```

### From a phone or another computer

Browsers only allow the microphone, the camera and screen sharing over HTTPS (or on localhost). To try it on your
own network:

```
docker compose --profile https up --build -d
```

Then open `https://<MEDIA_HOST>:8443` and accept the certificate warning. This makes the app reachable
for everyone on your network, but only people with an invite can create an account.

If voice works on this machine but not from other devices, look at `docker compose logs app`. "Media
never connected" with 0 packets means that something blocks UDP on the way here. With more packets,
the replies get lost: if this machine runs a VPN, set `MEDIA_BIND` in `.env`.

### On a real server

Use an HTTPS proxy with a proper certificate in front of `localhost:8080`. It must
pass on WebSockets, the original `Host` header and `X-Forwarded-Proto`. Set `MEDIA_HOST` to the public
address and open UDP port 3478 in the firewall; voice does not go through the HTTPS proxy.

With NetBird's reverse proxy, that takes two services, both pointing at the machine that runs the app:

- **HTTP** to port 8080, with "Pass Host Header" on. Without it, live updates and voice are refused.
  Turn NetBird's own login off if people without a NetBird account should get in.
- **UDP** for voice, with the same number as listen port, target port and `MEDIA_PORT`. A self-hosted
  NetBird server already uses UDP 3478 itself, so take another one, such as 3479. Publish it on the
  proxy's container and open it in that server's firewall.

In `.env`, set `MEDIA_HOST` to the public name or address of the proxy, and `BIND_IP` to 0.0.0.0. That
also opens the app, without HTTPS, to the network this machine is in. To allow only NetBird, use the
machine's NetBird address for `BIND_IP` and `MEDIA_BIND`, and make Docker start after NetBird.

### Automatic updates

On a server with systemd, this checks GitHub every minute and installs what is new on `main`:

```
sudo bash deploy/auto-update.sh install
```

A version that does not build or start is not kept: the server goes back to the one before. Each update
restarts the app, which interrupts calls for a few seconds. Whoever can push to `main` can then run
code on the server. `journalctl -u open-comms-update` shows what happened, and
`sudo systemctl disable --now open-comms-update.timer` turns it off.

## Develop

The server needs a MongoDB on `localhost:27017`, for example
`docker run --rm -p 127.0.0.1:27017:27017 mongo:7`.

```
cargo run            # server on :8080

cd web               # in a second terminal
npm install
npm run dev          # client on :5173, with live reload
```

Tests:

```
cargo test

# Browser tests, on a separate instance with its own data. They need Chrome and internet access.
docker compose --env-file .env --env-file e2e/test.env -p open-comms-test up --build -d
npm --prefix e2e install
npm --prefix e2e test
docker compose -p open-comms-test down -v
```

### The app for Android

GitHub builds it for every pull request that changes it, tries it on a simulated phone against a real server, and
publishes it from `main`. To build it yourself, with the Android SDK:

```
cd apps/android && ./gradlew assembleDebug
```

For another server, change `serverUrl` in `apps/android/gradle.properties`.

Android only updates an app that is signed with the same key as before. Without a key, every build gets a new one, and the
old app has to be removed first. This makes a key, on any machine with Docker:

```
docker run --rm -it -v "$PWD:/key" -w /key eclipse-temurin:21 keytool -genkeypair -keystore open-comms.keystore \
  -alias open-comms -keyalg RSA -keysize 4096 -validity 20000 -dname CN=OpenComms
base64 -w0 open-comms.keystore
```

Put the output of the last line into a repository secret named `ANDROID_KEYSTORE` (Settings > Secrets and variables >
Actions on GitHub) and the password into `ANDROID_KEYSTORE_PASSWORD`. Keep the file and the password somewhere safe.

### The app for iPhones

GitHub builds it for every pull request that changes it, tries it on a simulated iPhone, and publishes it from `main`. That
cannot show whether others hear you while the app is in the background, because simulators do not let pages use the
microphone there. To build it yourself, on a Mac with Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```
cd apps/ios && xcodegen    # then open OpenComms.xcodeproj
```

For another server, change `SERVER_URL` in `apps/ios/project.yml`.

### The apps for Windows, Macs and Linux

They are the same program, made with [Electron](https://www.electronjs.org). GitHub builds them for every pull request that
changes it, installs them, tries them with a real server, and publishes them from `main`. To try it yourself, with Node.js:

```
cd apps/desktop && npm ci && npm start
```

`npm run dist` makes the installer for Windows on Windows, and the file for Linux on Linux. How the one for Macs is made is in `.github/workflows/mac.yml`.
For another server, change `src/server.ts`, or set `OPEN_COMMS_SERVER` to its address to only try it.

## How it fits together

| Path | What it is |
| --- | --- |
| `server/src/auth.rs` | Accounts and login sessions |
| `server/src/devices.rs` | The devices that an account is signed in on |
| `server/src/recovery.rs` | Reset links and recovery codes, for people who forgot their password |
| `server/src/second_factor.rs` | Codes from authenticator apps |
| `server/src/account.rs` | Deleting an account |
| `server/src/block.rs` | Who has blocked whom |
| `server/src/guild.rs` | Guilds and who is in them |
| `server/src/guild/moderation.rs` | Bans, timeouts and nicknames |
| `server/src/guild/deletion.rs` | Deleting a guild with all that is in it |
| `server/src/log.rs` | The log of what the owner, admins and moderators did |
| `server/src/chat.rs` | Channels, messages, replies, reactions |
| `server/src/chat/inbox.rs` | What someone has not read yet, and where they were mentioned |
| `server/src/chat/forum.rs` | The posts of a forum, and their tags |
| `server/src/direct.rs` | Direct messages and group chats, which are channels without a guild |
| `server/src/mention.rs` | Finds who a message mentions |
| `server/src/emoji.rs` | The emoji, stickers and icons of guilds |
| `server/src/sound.rs` | The soundboards of guilds |
| `server/src/poll.rs` | Polls in messages |
| `server/src/gif.rs` | Checks GIFs, which the app gets from KLIPY itself |
| `server/src/calendar.rs` | Events of guilds, how they repeat, and their reminders |
| `server/src/call.rs` | Ringing in conversations, and moderating calls |
| `server/src/preview.rs` | Previews of the pages that messages link to |
| `server/src/section.rs` | Sections that channels are sorted under |
| `server/src/order.rs` | The order of channels within a section |
| `server/src/files.rs` | Files in messages |
| `server/src/search.rs` | Finds messages |
| `server/src/profile.rs` | Profile pictures, what people say about themselves, and who is online |
| `server/src/status.rs` | Statuses, and times without notifications |
| `server/src/later.rs` | Saved messages, reminders and scheduled messages |
| `server/src/push.rs` | Notifications for devices that do not have the app on screen |
| `server/src/ws.rs` | The WebSocket that carries live updates and voice signalling |
| `server/src/sfu.rs` | The relay for voice, video and shared screens |
| `web/src/store.ts` | Client state and actions |
| `web/src/sign-in.tsx` | Signing in, making an account and choosing a new password |
| `web/src/account.tsx` | The window for the own account |
| `web/src/guilds.tsx` | The list of guilds, their settings and invites |
| `web/src/moderation.tsx` | Bans, timeouts, slow mode, nicknames and the log |
| `web/src/block.tsx` | Blocking people |
| `web/src/confirm.tsx` | Asks for the password before something important |
| `web/src/groups.tsx` | What everyone and the groups in a guild may do |
| `web/src/channel.tsx` | The settings, members and pinned messages of a channel |
| `web/src/text.tsx` | A text channel: messages, replies and the input |
| `web/src/forum.tsx` | A forum: its posts, and one of them |
| `web/src/tags.tsx` | The tags of a forum and its posts |
| `web/src/drag.tsx` | Dragging channels into another order, and people in calls to another voice channel |
| `web/src/inbox.tsx` | The page with everything unread and all mentions |
| `web/src/jump.tsx` | Going to a channel or person by name |
| `web/src/person.tsx` | What others see of someone when they click the name |
| `web/src/notes.ts`, `web/src/hold.tsx` | The notes that buttons play, and the button that has to be held to join a call |
| `web/src/theme.tsx`, `web/public/theme.js` | Choosing the colours of the app, and applying them before it shows up |
| `web/src/calendar.tsx` | The events of a guild |
| `web/src/stickers.tsx` | Choosing stickers and GIFs |
| `web/src/forward.tsx` | Links to messages, and forwarding them |
| `web/src/direct.tsx` | Direct messages and group chats |
| `web/src/device.ts` | Installing the app, and turning on notifications |
| `web/src/native.ts` | What the page and our own apps tell each other |
| `apps/android/` | The app for Android, which shows the page |
| `apps/ios/` | The app for iPhones, which shows the page |
| `apps/desktop/` | The app for Windows, Macs and Linux, which shows the page |
| `web/public/sw.js` | Shows the notifications, also while the app is closed |
| `web/src/voice.ts` | The client's side of voice and video |
| `web/src/voice-view.tsx`, `voice-buttons.tsx`, `voice-person.tsx` | What a call looks like, its buttons, and the options for a person |
| `web/src/call.tsx` | Calls in conversations, and the ringing |
| `web/src/soundboard.tsx` | Playing and adding sounds |
| `web/src/microphone.ts`, `microphone-filter.ts` | Takes noise out of the microphone with [RNNoise](https://github.com/xiph/rnnoise), and notices when someone speaks |
| `web/src/sound.ts` | Plays the call, on the loudspeaker or the earpiece |
| `e2e/` | Browser tests, and in `e2e/apps/` those of our own apps |

Voice uses two WebRTC connections per person: one to send, which only the browser offers, and one to
receive, which only the server offers. Because neither can be offered from both ends, there are no
conflicting offers to untangle. All media uses a single UDP port.

## Known limits

- Everyone in a call receives every camera, at up to 0.7 Mbit/s each. With 4 cameras on in a call of 4, the
  server sends up to 8.4 Mbit/s, with 8 in a call of 8 about 39. Home connections often have less upload.
- Phones cannot share their screen; they can watch. Which kinds of sound can be shared depends
  on the browser and system.
- Notifications stop when a login ends, which is after 30 days, until the person signs in again.
- Earpiece or loudspeaker can be chosen during a call on iPhones with iOS 26 or later, and on Android in Chrome and in
  the app. In browsers, the screen stays on at the ear.
- Searching goes through the messages one by one. Among 300,000 of them, common words were found at once and
  rare ones took 2 seconds. Millions would need a search index.
- One time of a repeating event cannot be moved. Skip it, and plan a single event instead.
- Before going back to a version from before there were forums, delete all forums: it cannot start with them.
- Files are passed on as they are. Photos can contain the place where they were taken.
- Clips are sent the way the browser recorded them. Most record MP4, which plays everywhere. Firefox records
  WebM, which old iPhones cannot play.
- In phone browsers and web apps, voice can cut out in the background. The apps for Android and iPhones keep it going.
- There is no TURN server, so voice fails on networks that block UDP.
- After 10 wrong passwords a name is locked for 15 minutes. Someone could use that to keep another
  person from signing in, though not to sign them out, and a recovery code or reset link still works.
- When the last member leaves a guild instead of deleting it, its messages stay in the database, but nobody can
  open it any more.
