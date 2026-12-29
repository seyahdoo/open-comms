// Writing `@name`, with suggestions, and choosing what to be notified of.

import { useSignal } from '@preact/signals';
import type { RefObject } from 'preact';
import { api, type Channel, type Level } from './api';
import { replace } from './format';
import { Icon } from './icons';
import { Menu } from './menu';
import { Avatar } from './profile';
import * as store from './store';

const EVERYONE = 'everyone';
const MAX_SHOWN = 6;

/** Suggests names while someone writes `@` and the start of one. */
export function useSuggestions(input: RefObject<HTMLTextAreaElement | null>, channel: Channel) {
  const names = useSignal<string[] | null>(null);
  /** What is written after the `@`. Null when the cursor is not at a name. */
  const typed = useSignal<string | null>(null);
  const chosen = useSignal(0);

  const found =
    typed.value === null
      ? []
      : (names.value ?? [])
          .filter((name) => name.toLowerCase().startsWith(typed.value!.toLowerCase()))
          .slice(0, MAX_SHOWN);

  async function load() {
    names.value = [];
    const people = await api.members(channel).catch(() => []);
    const others = people.filter((p) => p.id !== store.me.value?.id);
    names.value = others.map((p) => p.name);
    if (store.may(channel, 'mention_everyone')) names.value = [...names.value, EVERYONE];
  }

  function close() {
    typed.value = null;
  }

  function update() {
    const el = input.current!;
    const before = el.value.slice(0, el.selectionStart);
    const match = /(?<![\p{L}\p{N}])@([\p{L}\p{N}._-]*)$/u.exec(before);
    // Once per name, so that people who are new are in it too.
    if (match && typed.value === null) void load();
    if (match?.[1] !== typed.value) chosen.value = 0;
    typed.value = match && el.selectionStart === el.selectionEnd ? match[1]! : null;
  }

  function choose(name: string) {
    const el = input.current!;
    const end = el.selectionStart;
    replace(el, end - typed.value!.length, end, `${name} `);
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
    <ul class="suggestions" role="listbox" aria-label="People to mention">
      {found.map((name, i) => (
        <li key={name}>
          <button
            type="button"
            role="option"
            aria-selected={i === chosen.value}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => choose(name)}
          >
            {name === EVERYONE ? <Icon name="people" /> : <Avatar name={name} />}
            <span class="name">{name}</span>
            {name === EVERYONE && <small>All who can see this</small>}
          </button>
        </li>
      ))}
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

/** How many messages are meant for us, next to a channel or on a guild. */
export function PingCount({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span class="pings" aria-hidden="true" title={`${count} for you`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}
