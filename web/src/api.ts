// Types and calls for the HTTP API, and the message types of the WebSocket.

export interface User {
  id: string;
  name: string;
}

/** Where our account is signed in. Times are in milliseconds. */
export interface Device {
  id: string;
  /** Whether it is this one. */
  current: boolean;
  /** How the browser describes itself. */
  browser: string | null;
  signed_in_at: number | null;
  seen_at: number | null;
}

/** Our own account. */
export interface Me extends User {
  /** Whether we can help people who forgot their password. */
  runs_server: boolean;
}

export interface Security {
  /** How many are left. */
  recovery_codes: number;
  second_factor: boolean;
}

/** What it takes to do something important with our account. */
export interface Confirmation {
  password: string;
  /** From the authenticator app, for those who have one, or a recovery code. */
  code?: string;
}

/** Asks for a code, in place of signing in. */
export interface CodeNeeded {
  second_factor: true;
}

/** Signing in may take one more step. */
export type SignedIn = Me | CodeNeeded;

export interface Guild {
  id: string;
  name: string;
  /** Id of the picture. */
  icon: string | null;
  owner_id: string | null;
  /** May still list the owner, whose own role counts. */
  admin_ids: string[];
  /** What every member may do. The owner and admins may do everything. */
  everyone: Permission[];
  groups: Group[];
  emoji: CustomEmoji[];
  stickers: CustomEmoji[];
  sounds: Sound[];
  /** From top to bottom. */
  sections: Section[];
  /** Who can only read for now. Goes away by itself when it is over. */
  timeouts: { user_id: string; until: number }[];
  /** What people are called here, where that is not their name. */
  nicknames: { user_id: string; name: string }[];
}

export interface Ban {
  user_id: string;
  name: string;
  /** Who did it. */
  by: string;
  /** May be empty. */
  reason: string;
  at: number;
}

/** Something that someone did to a guild. */
export interface LogEntry {
  id: string;
  by: string;
  /** The rest of the sentence. */
  what: string;
  /** May be empty. */
  reason: string;
  at: number;
}

/** A heading that channels are sorted under. */
export interface Section {
  id: string;
  name: string;
}

/** An emoji that someone added to a guild. */
export interface CustomEmoji {
  /** Also the id of its picture. */
  id: string;
  /** Written as `:name:`. */
  name: string;
}

/** A short sound that people can play to everyone in a call. */
export interface Sound {
  id: string;
  name: string;
}

export type Permission =
  | 'write'
  | 'voice'
  | 'pin'
  | 'mention_everyone'
  | 'invite'
  | 'delete_messages'
  | 'manage_channels'
  | 'remove_people'
  | 'ban_people'
  | 'time_out'
  | 'manage_guild'
  | 'manage_emoji'
  | 'manage_calls'
  /** Only for single channels. */
  | 'view';

/** Some of the people in a guild, and what they may do on top of what everyone may. */
export interface Group {
  id: string;
  name: string;
  permissions: Permission[];
  member_ids: string[];
  /** For the names of its members. Empty for none. */
  color: GroupColor | '';
}

export const GROUP_COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'indigo',
  'purple',
  'pink',
  'brown',
] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export type Role = 'member' | 'admin' | 'owner';

export interface Channel {
  id: string;
  /** Null for conversations outside of guilds, which are `direct` or `group`. */
  guild_id: string | null;
  /** Empty for conversations that nobody has named. */
  name: string;
  /** Messages in a `forum` are posts with a title, and people talk below each of them. */
  kind: 'text' | 'voice' | 'forum' | 'direct' | 'group';
  /** Whether only some of the people in the guild can see it. */
  private: boolean;
  /** Who is in a conversation or sees a private channel, including us. Empty for other channels. */
  members: User[];
  topic: string;
  /** Where the channel differs from its guild. At most one for each permission. */
  rules: Rule[];
  /** May be of a section that is gone. */
  section_id: string | null;
  /** Sorts the channels in the same section, or in none. */
  place: number;
  /** Whether it can only be read. */
  archived: boolean;
  /** How long to wait between two messages. 0 when slow mode is off. */
  slow_seconds: number;
  /** What posts can be tagged with, in forums. */
  tags: Tag[];
}

export interface Tag {
  id: string;
  name: string;
}

/** By the newest message, by when they were written, or by how many replies they have. */
export type PostSort = 'active' | 'new' | 'replies';

export type GuildChannelKind = 'text' | 'voice' | 'forum';

export interface NewChannel {
  guild_id: string;
  name: string;
  kind: GuildChannelKind;
  /** Empty for none. */
  section_id: string;
}

/**
 * Who may do something in one channel, instead of those who may in the rest of the guild. The
 * owner and admins always may.
 */
export interface Rule {
  permission: Permission;
  everyone: boolean;
  group_ids: string[];
  /**
   * Whether the owner and admins see the channel without being in one of the groups. Only
   * counts for `view`, and only while there are groups.
   */
  admins: boolean;
}

/** What we want to be notified of. With `none`, a channel does not show up as unread either. */
export type Level = 'all' | 'mentions' | 'none';

/** A channel as the list of channels has it. */
export interface OwnChannel extends Channel {
  unread: boolean;
  /** How many messages are unread, up to 1000. */
  news: number;
  /** How many unread messages are meant for us. In conversations that is all of them. */
  pings: number;
  level: Level;
  /** Id of the newest message. */
  last_message: string | null;
  /** Messages with a larger id than this are unread. */
  read: string;
  /** Seconds until we can write again in slow mode, if it holds for us. */
  slow_left: number;
  /** Whether we closed this conversation, and nothing was written since. */
  closed: boolean;
}

export interface Reaction {
  emoji: string;
  user_ids: string[];
}

/** Of a page that a message links to. */
export interface Preview {
  url: string;
  site: string;
  /** Empty when the link leads to a picture. */
  title: string;
  description: string;
  /** Id of the picture. */
  image: string | null;
}

export interface Attachment {
  id: string;
  name: string;
  /** Such as `image/png`. */
  kind: string;
  /** In bytes. */
  size: number;
  /** Of pictures, if the browser that sent them could tell. */
  width: number | null;
  height: number | null;
  /** Whether it is hidden until someone wants to see it. */
  spoiler: boolean;
}

/** A file that goes with a new message. */
export interface SentFile {
  id: string;
  spoiler: boolean;
}

/** A message whose text is a question, with answers to choose from. */
export interface Poll {
  options: {
    text: string;
    /** Who chose it. */
    user_ids: string[];
  }[];
  /** Whether people can choose more than one. */
  multiple: boolean;
  /** Null when it goes on until someone ends it. */
  closes_at: number | null;
}

export interface NewPoll {
  options: string[];
  multiple: boolean;
  closes_at: number | null;
}

export interface Gif {
  url: string;
  title: string;
  width: number;
  height: number;
}

/** Something that a guild plans. Times are in milliseconds. */
export interface GuildEvent extends NewEvent {
  id: string;
  guild_id: string;
  created_by: string;
  /** Ids of those who are coming. */
  going: string[];
  /** How many minutes before the start we are reminded. */
  remind: number | null;
  repeat: Repeat | null;
}

export type Every = 'day' | 'weekday' | 'week' | 'two_weeks' | 'month';

/** An event that repeats is listed once, with the next time it takes place. */
export interface Repeat {
  every: Every;
  /** The end of the last day on which it can start. */
  until: number | null;
}

export interface NewEvent {
  title: string;
  about: string;
  /** Empty when it is in a channel. */
  place: string;
  /** The voice channel that it is in. */
  channel_id: string | null;
  starts_at: number;
  ends_at: number | null;
  repeat: (Repeat & { zone?: string }) | null;
}

/** What a message was like when it was forwarded. */
export interface Forwarded {
  message_id: string;
  /** We may not be able to see that channel. */
  channel_id: string;
  author_name: string;
  body: string;
  emoji: CustomEmoji[];
  created_at: number;
}

export interface Message {
  id: string;
  channel_id: string;
  root_id: string | null;
  parent_id: string | null;
  author_id: string;
  author_name: string;
  body: string;
  /** Of a post in a forum. */
  title: string | null;
  /** Id of the newest message in a post of a forum. */
  active: string | null;
  /** Ids of the tags of a post. They may be gone. */
  tags: string[];
  created_at: number;
  edited: boolean;
  deleted: boolean;
  reply_count: number;
  reactions: Reaction[];
  pinned: boolean;
  previews: Preview[];
  /** When there is a forwarded message, these are its files. */
  files: Attachment[];
  forwarded: Forwarded | null;
  poll: Poll | null;
  sticker: CustomEmoji | null;
  gif: Gif | null;
  /** The emoji of guilds that are used in the text. */
  emoji: CustomEmoji[];
  /** Who is mentioned by name. */
  mentions: User[];
  /** The groups that are mentioned. */
  groups: { id: string; name: string }[];
  /** Ids of who was in these groups at that time. */
  in_groups: string[];
  everyone: boolean;
  /** Who wrote the message that this one replies to. */
  reply_to: string | null;
}

/** What to search for. Messages have to fit all of it. */
export interface Search {
  text: string;
  guild?: string;
  channel?: string;
  /** Id of a message that all found ones have to be older than. */
  before?: string;
  /** Id of a person. */
  author?: string;
  /** In milliseconds. The end is not included. */
  since?: number;
  until?: number;
  has?: 'file' | 'picture' | 'link' | 'poll';
}

export interface NewMessage {
  body: string;
  parent_id?: string;
  /** For a post in a forum. */
  title?: string;
  /** Ids of the tags of a post. */
  tags?: string[];
  poll?: NewPoll;
  /** The id of a sticker. */
  sticker?: string;
  gif?: Gif;
  /** Ids of files that were uploaded before. */
  files?: string[];
  /** Those of them that are spoilers. */
  spoilers?: string[];
}

export interface Page {
  /** Oldest first. */
  messages: Message[];
  /** Whether there are older ones. */
  has_more: boolean;
  has_newer: boolean;
}

/** What we have not read in one channel. */
export interface Unread {
  channel_id: string;
  /** The newest ones, oldest first. Empty when all of them were deleted. */
  messages: Message[];
  /** Whether there are older ones. */
  has_more: boolean;
}

export interface Participant {
  session: number;
  user_id: string;
  name: string;
  muted: boolean;
  sharing: boolean;
  camera: boolean;
  /** Hears nothing at the moment. */
  deafened: boolean;
  /** Muted by a moderator. */
  silenced: boolean;
}

/** Someone calls us in a conversation. */
export interface Ringing {
  channel_id: string;
  /** Who is calling. */
  name: string;
}

export interface VoiceRoom {
  channel_id: string;
  participants: Participant[];
}

export type Source = 'mic' | 'screen' | 'screen_audio' | 'camera';

export interface TrackInfo {
  mid: string;
  session: number;
  user_id: string;
  source: Source;
}

export type ServerMsg =
  | {
      type: 'hello';
      session: number;
      voice: VoiceRoom[];
      ringing: Ringing[];
      max_upload: number;
      gif_key: string | null;
    }
  | { type: 'guild_joined'; guild: Guild; voice: VoiceRoom[] }
  | { type: 'later_changed'; reminder: string | null }
  | { type: 'notification'; title: string; body: string; channel_id: string; tag: string }
  | { type: 'events_changed'; guild_id: string }
  | { type: 'blocks_changed' }
  | { type: 'person_changed'; person: Person }
  | { type: 'typing'; channel_id: string; user_id: string }
  | { type: 'guild_left'; guild_id: string }
  | { type: 'guild_changed'; guild: Guild }
  | { type: 'channel_created'; channel: Channel }
  | { type: 'channel_changed'; channel: Channel }
  | { type: 'channel_deleted'; channel_id: string }
  | { type: 'channel_read'; channel_id: string; message_id: string }
  | { type: 'channel_unread'; channel_id: string; message_id: string; news: number; pings: number }
  | { type: 'conversation_closed'; channel_id: string; message_id: string }
  | { type: 'conversation_reopened'; channel_id: string }
  | { type: 'channel_level'; channel_id: string; level: Level }
  | { type: 'message_created'; message: Message; root_reply_count: number | null }
  | { type: 'message_changed'; message: Message; root_reply_count: number | null }
  | {
      type: 'reactions_changed';
      channel_id: string;
      root_id: string | null;
      message_id: string;
      reactions: Reaction[];
    }
  | ({ type: 'voice_state' } & VoiceRoom)
  | { type: 'voice_speaking'; session: number; speaking: boolean }
  | { type: 'voice_answer'; sdp: string }
  | { type: 'voice_offer'; epoch: number; sdp: string; tracks: TrackInfo[] }
  | { type: 'voice_error'; message: string }
  /** A moderator took us out of the call, or moved us to another one. */
  | { type: 'voice_ended'; message: string }
  | { type: 'voice_moved'; channel_id: string; by_self: boolean }
  | { type: 'sound_played'; session: number; sound_id: string }
  | ({ type: 'ringing' } & Ringing)
  | { type: 'ringing_ended'; channel_id: string }
  | { type: 'call_declined'; channel_id: string; name: string };

/** Things for later. Times are in milliseconds. */
export interface Later {
  saved: {
    message: Message;
    remind_at: number | null;
    /** The time of the reminder has come. */
    due: boolean;
  }[];
  scheduled: {
    id: string;
    channel_id: string;
    body: string;
    send_at: number;
    /** Why it could not be sent. */
    failed: string | null;
  }[];
}

export type Presence = 'online' | 'away' | 'offline';

export interface Person extends User {
  /** Id of the picture. */
  picture: string | null;
  presence: Presence;
  status: {
    emoji: string;
    text: string;
    /** When it goes away by itself. */
    until: number | null;
  } | null;
  /** Whether they get no notifications at the moment. */
  quiet: boolean;
  /** What they say about themselves. May be empty. */
  bio: string;
}

/** When we get no notifications. */
export interface QuietTimes {
  /** Paused by hand until this moment. */
  until: number | null;
  /** Every day. */
  hours: Hours | null;
}

export interface Hours {
  /** In minutes since midnight. When the end is before the start, it is on the next day. */
  from: number;
  to: number;
  /** Such as `Europe/Istanbul`. */
  zone: string;
}

export type ClientMsg =
  | {
      type: 'voice_join';
      channel_id: string;
      sdp: string;
      mids: Record<Source, string>;
      muted: boolean;
      rejoin: boolean;
    }
  | { type: 'voice_answer'; epoch: number; sdp: string }
  | { type: 'voice_update'; muted: boolean; sharing: boolean; camera: boolean; deafened: boolean }
  | { type: 'voice_leave' }
  | { type: 'play_sound'; sound_id: string }
  | { type: 'decline_call'; channel_id: string }
  | { type: 'visible'; visible: boolean }
  | { type: 'typing'; channel_id: string };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  const raw = body instanceof Blob;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined || raw ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined || raw ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Cannot reach the server', 0);
  }
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new ApiError(problem?.error ?? `The server answered ${response.status}`, response.status);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

/** `fetch` cannot tell how far an upload is. */
export function uploadFile(
  channel: string,
  file: File,
  size: { width: number; height: number } | null,
  signal: AbortSignal,
  onProgress: (part: number) => void,
): Promise<Attachment> {
  const about = new URLSearchParams({ name: file.name });
  if (size) {
    about.set('width', String(size.width));
    about.set('height', String(size.height));
  }
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', `/api/channels/${channel}/files?${about}`);
    request.responseType = 'json';
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    request.upload.onprogress = (e) => onProgress(Math.min(0.99, e.loaded / e.total));
    request.onload = () => {
      if (request.status === 201) return resolve(request.response);
      const problem = request.response?.error ?? `The server answered ${request.status}`;
      reject(new ApiError(`${file.name}: ${problem}`, request.status));
    };
    request.onerror = () => reject(new ApiError(`${file.name} could not be uploaded`, 0));
    request.onabort = () => reject(new ApiError('Cancelled', 0));
    if (signal.aborted) return request.onabort!(new ProgressEvent('abort'));
    signal.addEventListener('abort', () => request.abort());
    request.send(file);
  });
}

export const api = {
  me: () => call<Me>('GET', '/me'),
  register: (name: string, password: string, invite: string) =>
    call<Me>('POST', '/register', { name, password, invite }),
  login: (name: string, password: string, code?: string) =>
    call<SignedIn>('POST', '/login', { name, password, code }),
  /** Sets a new password with a recovery code. */
  recover: (name: string, code: string, password: string, secondFactor?: string) =>
    call<SignedIn>('POST', '/recover', { name, code, password, second_factor: secondFactor }),
  checkReset: (code: string) => call<{ name: string }>('POST', '/resets/check', { code }),
  useReset: (code: string, password: string) =>
    call<SignedIn>('POST', '/resets/use', { code, password }),
  /** For whoever runs the server, who has to confirm it with their own password. */
  createReset: (name: string, withoutSecondFactor: boolean, confirmation: Confirmation) =>
    call<{ code: string }>('POST', '/resets', {
      name,
      without_second_factor: withoutSecondFactor,
      ...confirmation,
    }),
  security: () => call<Security>('GET', '/me/security'),
  createRecoveryCodes: (confirmation: Confirmation) =>
    call<{ codes: string[] }>('POST', '/me/recovery-codes', confirmation),
  setUpSecondFactor: (confirmation: Confirmation) =>
    call<{ secret: string; uri: string }>('POST', '/me/second-factor/setup', confirmation),
  /** Returns new recovery codes for people who have none. */
  turnOnSecondFactor: (code: string) =>
    call<{ codes: string[] }>('PUT', '/me/second-factor', { code }),
  turnOffSecondFactor: (confirmation: Confirmation) =>
    call<void>('POST', '/me/second-factor/off', confirmation),
  setPicture: (picture: Blob) => call<void>('PUT', '/me/picture', picture),
  removePicture: () => call<void>('DELETE', '/me/picture'),
  setStatus: (emoji: string, text: string, until: Date | null) =>
    call<void>('PUT', '/me/status', { emoji, text, until: until?.getTime() }),
  setBio: (text: string) => call<void>('PUT', '/me/bio', { text }),
  clearStatus: () => call<void>('DELETE', '/me/status'),
  quiet: () => call<QuietTimes>('GET', '/me/quiet'),
  setQuiet: (times: QuietTimes) => call<void>('PUT', '/me/quiet', times),
  /** Ourselves and everyone who we see somewhere. */
  profiles: () => call<Person[]>('GET', '/profiles'),
  changePassword: (current: string, next: string) =>
    call<void>('POST', '/password', { current, new: next }),
  devices: () => call<Device[]>('GET', '/devices'),
  signOutDevice: (id: string) => call<void>('DELETE', `/devices/${id}`),
  signOutOthers: () => call<void>('DELETE', '/devices'),
  logout: () => call<void>('POST', '/logout'),
  deleteAccount: (confirmation: Confirmation) => call<void>('POST', '/me/delete', confirmation),
  /** Whom we have blocked. */
  blocked: () => call<User[]>('GET', '/blocks'),
  setBlocked: (person: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/blocks/${person}`),

  pushKey: () => call<{ key: string }>('GET', '/push'),
  /** `app` is for our own app for Android, which can also be told to stop ringing. */
  subscribe: (subscription: PushSubscriptionJSON, voice: boolean, app = false) =>
    call<void>('PUT', '/push', { ...subscription, voice, app }),
  unsubscribe: () => call<void>('DELETE', '/push'),

  guilds: () => call<Guild[]>('GET', '/guilds'),
  createGuild: (name: string) => call<Guild>('POST', '/guilds', { name }),
  joinGuild: (invite: string) => call<Guild>('POST', '/guilds/join', { invite }),
  updateGuild: (guild: string, change: { name?: string; everyone?: Permission[] }) =>
    call<void>('PATCH', `/guilds/${guild}`, change),
  setGuildIcon: (guild: string, picture: Blob) => call<void>('PUT', `/guilds/${guild}/icon`, picture),
  removeGuildIcon: (guild: string) => call<void>('DELETE', `/guilds/${guild}/icon`),
  createGroup: (guild: string, name: string) =>
    call<{ id: string }>('POST', `/guilds/${guild}/groups`, { name }),
  updateGroup: (
    guild: string,
    group: string,
    change: { name?: string; permissions?: Permission[]; color?: GroupColor | '' },
  ) => call<void>('PATCH', `/guilds/${guild}/groups/${group}`, change),
  deleteGroup: (guild: string, group: string) =>
    call<void>('DELETE', `/guilds/${guild}/groups/${group}`),
  setInGroup: (guild: string, group: string, member: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/guilds/${guild}/groups/${group}/members/${member}`),
  addEmoji: (guild: string, name: string, picture: Blob) =>
    call<CustomEmoji>('POST', `/guilds/${guild}/emoji?${new URLSearchParams({ name })}`, picture),
  removeEmoji: (guild: string, emoji: string) =>
    call<void>('DELETE', `/guilds/${guild}/emoji/${emoji}`),
  addSticker: (guild: string, name: string, picture: Blob) =>
    call<CustomEmoji>('POST', `/guilds/${guild}/stickers?${new URLSearchParams({ name })}`, picture),
  removeSticker: (guild: string, sticker: string) =>
    call<void>('DELETE', `/guilds/${guild}/stickers/${sticker}`),
  addSound: (guild: string, name: string, sound: Blob) =>
    call<Sound>('POST', `/guilds/${guild}/sounds?${new URLSearchParams({ name })}`, sound),
  removeSound: (guild: string, sound: string) =>
    call<void>('DELETE', `/guilds/${guild}/sounds/${sound}`),
  /** Mutes someone in all calls of a guild, for everyone. */
  silence: (guild: string, member: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/guilds/${guild}/calls/${member}/mute`),
  moveInCalls: (guild: string, member: string, channel: string) =>
    call<void>('PUT', `/guilds/${guild}/calls/${member}/channel`, { channel_id: channel }),
  disconnect: (guild: string, member: string) =>
    call<void>('DELETE', `/guilds/${guild}/calls/${member}`),
  addSection: (guild: string, name: string) => call<void>('POST', `/guilds/${guild}/sections`, { name }),
  updateSection: (guild: string, section: string, change: { name?: string; place?: number }) =>
    call<void>('PATCH', `/guilds/${guild}/sections/${section}`, change),
  removeSection: (guild: string, section: string) =>
    call<void>('DELETE', `/guilds/${guild}/sections/${section}`),
  leaveGuild: (guild: string) => call<void>('DELETE', `/guilds/${guild}/members/me`),
  guildMembers: (guild: string) => call<User[]>('GET', `/guilds/${guild}/members`),
  /** Everyone who can see a channel. */
  members: async (channel: Channel) =>
    channel.guild_id && !channel.private ? api.guildMembers(channel.guild_id) : channel.members,
  setRole: (guild: string, member: string, role: Role) =>
    call<void>('PUT', `/guilds/${guild}/members/${member}/role`, { role }),
  /** Reasons are only for the log. */
  removeMember: (guild: string, member: string, reason: string) =>
    call<void>('DELETE', `/guilds/${guild}/members/${member}?${new URLSearchParams({ reason })}`),
  timeOut: (guild: string, member: string, minutes: number, reason: string) =>
    call<void>('PUT', `/guilds/${guild}/members/${member}/timeout`, { minutes, reason }),
  endTimeout: (guild: string, member: string) =>
    call<void>('DELETE', `/guilds/${guild}/members/${member}/timeout`),
  /** An empty name removes it. */
  setNickname: (guild: string, member: string, name: string) =>
    call<void>('PUT', `/guilds/${guild}/members/${member}/nickname`, { name }),
  bans: (guild: string) => call<Ban[]>('GET', `/guilds/${guild}/bans`),
  ban: (guild: string, member: string, reason: string) =>
    call<void>('PUT', `/guilds/${guild}/bans/${member}`, { reason }),
  unban: (guild: string, person: string) => call<void>('DELETE', `/guilds/${guild}/bans/${person}`),
  /** The newest entries first. */
  log: (guild: string, before?: string) =>
    call<{ entries: LogEntry[]; has_more: boolean }>(
      'GET',
      `/guilds/${guild}/log${before ? `?before=${before}` : ''}`,
    ),
  deleteGuild: (guild: string, confirmation: Confirmation) =>
    call<void>('POST', `/guilds/${guild}/delete`, confirmation),
  openInvites: (guild: string) => call<{ count: number }>('GET', `/guilds/${guild}/invites`),
  cancelInvites: (guild: string) => call<void>('DELETE', `/guilds/${guild}/invites`),
  invite: (guild: string) => call<{ code: string }>('POST', `/guilds/${guild}/invites`),

  /** Everyone who is in a guild with us. */
  people: () => call<User[]>('GET', '/people'),
  /** Opens the conversation with one person, or starts one with several. */
  openChat: (people: string[]) => call<Channel>('POST', '/chats', { people }),
  addPeople: (channel: string, people: string[]) =>
    call<void>('POST', `/channels/${channel}/members`, { people }),
  leaveChat: (channel: string) => call<void>('DELETE', `/channels/${channel}/members/me`),

  /** The channels of all guilds that we are in, and our conversations. */
  channels: () => call<OwnChannel[]>('GET', '/channels'),
  markRead: (channel: string, message: string) =>
    call<void>('PUT', `/channels/${channel}/read`, { message_id: message }),
  /** Makes a message and everything after it unread. */
  markUnread: (message: string) => call<void>('PUT', `/messages/${message}/unread`),
  /** Takes a conversation out of our list, unless there is something newer than this message. */
  closeChat: (channel: string, message: string) =>
    call<void>('PUT', `/channels/${channel}/closed`, { message_id: message }),
  reopenChat: (channel: string) => call<void>('DELETE', `/channels/${channel}/closed`),
  setLevel: (channel: string, level: Level) =>
    call<void>('PUT', `/channels/${channel}/notifications`, { level }),
  createChannel: (input: NewChannel) => call<Channel>('POST', '/channels', input),
  /** An empty section is none. */
  updateChannel: (
    channel: string,
    change: {
      name?: string;
      topic?: string;
      section_id?: string;
      slow_seconds?: number;
      /** All of them. New ones have no id yet. */
      tags?: { id?: string; name: string }[];
    },
  ) =>
    call<void>('PATCH', `/channels/${channel}`, change),
  /** Moves a channel above another one in a section, or to its end. An empty section is none. */
  setPlace: (channel: string, section: string, before: string | null) =>
    call<void>('PUT', `/channels/${channel}/place`, { section_id: section, before }),
  setArchived: (channel: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/channels/${channel}/archive`),
  setRules: (channel: string, rules: Rule[]) =>
    call<void>('PUT', `/channels/${channel}/rules`, rules),
  deleteChannel: (channel: string) => call<void>('DELETE', `/channels/${channel}`),

  /** The newest messages of a channel, or those next to the one with this id. */
  messages: (channel: string, side?: 'before' | 'after' | 'around', id?: string) =>
    call<Page>('GET', `/channels/${channel}/messages${side ? `?${side}=${id}` : ''}`),
  /** The first posts of a forum in this order, or those that follow after another one. */
  posts: (channel: string, sort: PostSort, tag: string | null, after?: Message) =>
    call<Page>(
      'GET',
      `/channels/${channel}/posts?${new URLSearchParams({
        sort,
        ...(tag && { tag }),
        ...(after && {
          before: sort === 'active' ? (after.active ?? after.id) : after.id,
          replies: String(after.reply_count),
        }),
      })}`,
    ),
  setTags: (post: string, tags: string[]) => call<void>('PUT', `/messages/${post}/tags`, { tags }),
  /** Every channel with something new, what is meant for us first. */
  unread: () => call<Unread[]>('GET', '/unread'),
  /** Mentions and replies to us, read or not, the newest first. */
  mentions: (before?: string) =>
    call<{ messages: Message[]; has_more: boolean }>('GET', `/mentions${before ? `?before=${before}` : ''}`),
  /** Choices are places in the list of options. Without any, our vote is taken back. */
  vote: (message: string, choices: number[]) => call<void>('PUT', `/messages/${message}/vote`, { choices }),
  endPoll: (message: string) => call<void>('PUT', `/messages/${message}/poll/end`),

  /** What our guilds have planned, what is next first. */
  events: () => call<GuildEvent[]>('GET', '/events'),
  createEvent: (guild: string, event: NewEvent) =>
    call<GuildEvent>('POST', `/guilds/${guild}/events`, event),
  updateEvent: (id: string, event: NewEvent) => call<void>('PUT', `/events/${id}`, event),
  /** Moves an event that repeats on to the time after the next one. */
  skipEvent: (id: string) => call<void>('POST', `/events/${id}/skip`),
  cancelEvent: (id: string) => call<void>('DELETE', `/events/${id}`),
  /** Says that we are coming, and when to remind us. */
  goToEvent: (id: string, remind: number | null) => call<void>('PUT', `/events/${id}/going`, { remind }),
  stayAway: (id: string) => call<void>('DELETE', `/events/${id}/going`),

  /** The newest messages that fit, in what we can see. */
  search: (search: Search) =>
    call<{ messages: Message[]; has_more: boolean }>(
      'GET',
      `/search?${new URLSearchParams(Object.entries(search).map(([name, value]) => [name, String(value)]))}`,
    ),
  pins: (channel: string) => call<Message[]>('GET', `/channels/${channel}/pins`),
  pin: (message: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/messages/${message}/pin`),
  replies: (root: string) => call<Message[]>('GET', `/messages/${root}/replies`),
  post: (channel: string, message: NewMessage) =>
    call<Message>('POST', `/channels/${channel}/messages`, message),
  message: (id: string) => call<Message>('GET', `/messages/${id}`),
  forward: (channel: string, message: string, body: string) =>
    call<Message>('POST', `/channels/${channel}/forwards`, { message_id: message, body }),
  later: () => call<Later>('GET', '/later'),
  save: (id: string, remindAt: Date | null) =>
    call<void>('PUT', `/messages/${id}/saved`, { remind_at: remindAt?.getTime() }),
  unsave: (id: string) => call<void>('DELETE', `/messages/${id}/saved`),
  schedule: (channel: string, body: string, at: Date) =>
    call<void>('POST', `/channels/${channel}/scheduled`, { body, send_at: at.getTime() }),
  reschedule: (id: string, at: Date) =>
    call<void>('PATCH', `/scheduled/${id}`, { send_at: at.getTime() }),
  unschedule: (id: string) => call<void>('DELETE', `/scheduled/${id}`),
  /** Deletes a file that was uploaded but not sent. */
  discardFile: (id: string) => call<void>('DELETE', `/files/${id}`),
  edit: (message: string, body: string, title?: string) =>
    call<void>('PATCH', `/messages/${message}`, { body, title }),
  remove: (message: string) => call<void>('DELETE', `/messages/${message}`),
  removePreviews: (message: string) => call<void>('DELETE', `/messages/${message}/previews`),
  react: (message: string, emoji: string, on: boolean) =>
    call<void>(on ? 'PUT' : 'DELETE', `/messages/${message}/reactions/${encodeURIComponent(emoji)}`),
};
