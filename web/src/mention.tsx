// Writing `@name`, with suggestions, and choosing what to be notified of.

import { useSignal } from '@preact/signals';
import type { RefObject } from 'preact';
import { useRef } from 'preact/hooks';
import { api, type Channel, type CustomEmoji, type Level } from './api';
import { emojiFor, EmojiPicture } from './emoji';
import { replace } from './format';
import { Icon } from './icons';
import { Menu } from './menu';
import { Avatar } from './profile';
import * as store from './store';

const EVERYONE = 'everyone';
const MAX_SHOWN = 6;

interface Suggestion {
  name: string;
  /** What this person is called here instead. */
  nickname?: string;
  /** Who that is, unless it is one person. */
  many?: string;
  /** Set for emoji, which have a colon on both sides. */
  emoji?: CustomEmoji;
}

/** What the cursor is at the end of: `@` and the start of a name, or `:` and that of an emoji. */
const STARTS = /(?<![\p{L}\p{N}])(?:@([\p{L}\p{N}._-]*)|:([a-z0-9_-]{2,}))$/iu;

/** Suggests names while someone writes them. */
export function useSuggestions(input: RefObject<HTMLTextAreaElement | null>, channel: Channel) {
  const names = useSignal<Suggestion[] | null>(null);
  /** Whether they are the names of emoji. */
  const isEmoji = useRef(false);
  /** What is written after the sign. Null when the cursor is not at a name. */
  const typed = useSignal<string | null>(null);
  const chosen = useSignal(0);

  const found =
    typed.value === null
      ? []
      : (names.value ?? [])
          .filter(({ name, nickname }) =>
            [name, nickname].some((n) => n?.toLowerCase().startsWith(typed.value!.toLowerCase())),
          )
          .slice(0, MAX_SHOWN);

  async function load() {
    if (isEmoji.current) {
      names.value = emojiFor(channel).map((emoji) => ({ name: emoji.name, emoji }));
      return;
    }
    names.value = [];
    const people = await api.members(channel).catch(() => []);
    if (isEmoji.current) return;
    const others = people.filter((p) => p.id !== store.me.value?.id);
    names.value = others.map(({ id, name }) => {
      const nickname = store.calledAt(channel.id, id, name);
      return nickname === name ? { name } : { name, nickname };
    });
    if (!store.may(channel, 'mention_everyone')) return;
    const groups = store.guilds.value.find((g) => g.id === channel.guild_id)?.groups ?? [];
    names.value = [
      ...names.value,
      ...groups.map((g) => ({
        name: g.name,
        many: `Group with ${g.member_ids.length} ${g.member_ids.length === 1 ? 'member' : 'members'}`,
      })),
      { name: EVERYONE, many: 'All who can see this' },
    ];
  }

  function close() {
    typed.value = null;
  }

  function update() {
    const el = input.current!;
    const before = el.value.slice(0, el.selectionStart);
    const match = STARTS.exec(before);
    const start = match && (match[1] ?? match[2]!);
    // Once per name, so that people who are new are in it too.
    if (match && (typed.value === null || isEmoji.current !== (match[2] !== undefined))) {
      isEmoji.current = match[2] !== undefined;
      void load();
    }
    if (start !== typed.value) chosen.value = 0;
    typed.value = el.selectionStart === el.selectionEnd ? start : null;
  }

  function choose({ name, emoji }: Suggestion) {
    const el = input.current!;
    const end = el.selectionStart;
    replace(el, end - typed.value!.length, end, emoji ? `${name}: ` : `${name} `);
    close();
  }

  /** Returns whether the key was meant for the suggestions. */
  function onKeyDown(e: KeyboardEvent): boolean {
    if (!found.length || e.isComposing) return false;
    if (e.key === 'ArrowDown') chosen.value = (chosen.value + 1) % found.length;
    else if (e.key === 'ArrowUp') chosen.value = (chosen.value + found.length - 1) % found.length;
    else if (e.key === 'Enter' || e.key === 'Tab') choose(found[chosen.value]!);
    else if (e.key === 'Escape') close();
    else return false;
    return true;
  }

  const list = found.length > 0 && (
    <ul class="suggestions" role="listbox" aria-label={isEmoji.current ? 'Emoji' : 'People to mention'}>
      {found.map((suggestion, i) => {
        const { name, many, emoji } = suggestion;
        return (
          <li key={`${name} ${many}`}>
            <button
              type="button"
              role="option"
              aria-selected={i === chosen.value}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => choose(suggestion)}
            >
              {emoji ? (
                <EmojiPicture emoji={emoji} />
              ) : many ? (
                <Icon name="people" />
              ) : (
                <Avatar name={name} />
              )}
              <span class="name">{emoji ? `:${name}:` : name}</span>
              {(many ?? suggestion.nickname) && <small>{many ?? suggestion.nickname}</small>}
            </button>
          </li>
        );
      })}
    </ul>
  );
  return { list, update, close, onKeyDown };
}

const LEVELS: [Level, string][] = [
  ['all', 'Every message'],
  ['mentions', 'Only mentions and replies to you'],
  ['none', 'Nothing'],
];

export function NotificationChoice({ channel }: { channel: Channel }) {
  const level = store.levelOf(channel.id);
  // Between two people, every message is meant for the other.
  const levels = LEVELS.filter(([l]) => channel.kind !== 'direct' || l !== 'mentions');
  return (
    <Menu label="Notify me of" icon={level === 'none' ? 'bellOff' : 'bell'}>
      <p>Notify me of</p>
      {levels.map(([l, text]) => (
        <button key={l} aria-pressed={l === level} onClick={() => store.setLevel(channel.id, l)}>
          <Icon name={l === level ? 'check' : 'none'} />
          {text}
        </button>
      ))}
    </Menu>
  );
}

/** How many messages are new in a channel, unless some are meant for us: then only those count. */
export function NewsCount({ channel }: { channel: string }) {
  const pings = store.pings.value.get(channel);
  if (pings) return <PingCount count={pings} />;
  const count = store.unread.value.get(channel);
  if (!count) return null;
  return (
    <span class="news" aria-hidden="true" title={`${count} new`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

/** How many messages are meant for us, next to a channel or on a guild. */
export function PingCount({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span class="pings" aria-hidden="true" title={`${count} for you`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}
