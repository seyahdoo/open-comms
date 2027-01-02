// Going to a channel, a conversation or a person by typing the name.

import { signal, useSignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { api, type Channel, type User } from './api';
import { ChannelIcon } from './channel';
import { Icon } from './icons';
import { PageTop } from './menu';
import { PingCount } from './mention';
import { Avatar } from './profile';
import * as store from './store';

const MAX_SHOWN = 10;

const open = signal(false);

/** On top of the list of channels. */
export function JumpButton() {
  return (
    <button class="channel jump-button" title="Jump to a channel (Ctrl+J)" onClick={() => (open.value = true)}>
      <Icon name="jump" />
      <span class="name">Jump to…</span>
    </button>
  );
}

interface Place {
  id: string;
  name: string;
  /** The guild that it is in. */
  home: string;
  /** Missing for people whom we have no conversation with yet. */
  channel?: Channel;
}

/** So that `isik` finds `Işık` and `IŞIK`. */
const simple = (text: string) =>
  text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('ı', 'i');

function allPlaces(people: User[]): Place[] {
  const channels = store.channels.value;
  const known = new Set(channels.flatMap((c) => (c.kind === 'direct' ? c.members.map((m) => m.id) : [])));
  return [
    ...channels.map((c) => ({
      id: c.id,
      name: store.titleOf(c),
      home: store.guildOf(c)?.name ?? '',
      channel: c,
    })),
    ...people
      .filter((p) => !known.has(p.id) && !store.blocked.value.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, home: '' })),
  ];
}

/** How well a place fits what was typed. The lowest is best, and null does not fit. */
function rank({ name, home }: Place, typed: string): number | null {
  const [title, all] = [simple(name), simple(`${name} ${home}`)];
  const words = typed.split(/\s+/);
  if (!words.every((word) => all.includes(word))) return null;
  if (title === typed) return 0;
  if (title.startsWith(typed)) return 1;
  if (title.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(words[0]!))) return 2;
  return title.includes(words[0]!) ? 3 : 4;
}

/** Among places that fit equally well: the open guild, what is new, and what was used last. */
function usual(a: Place, b: Place): number {
  const signs = ({ channel }: Place) => [
    !!channel,
    !channel?.archived,
    !!channel && channel.guild_id === store.guild.value?.id,
    !!channel && store.unread.value.has(channel.id),
  ];
  const [own, other] = [signs(a), signs(b)];
  const at = own.findIndex((sign, i) => sign !== other[i]);
  if (at >= 0) return own[at] ? -1 : 1;
  return a.channel && b.channel ? store.byNews(a.channel, b.channel) : a.name.localeCompare(b.name);
}

function find(text: string, people: User[]): Place[] {
  const typed = simple(text.trim().replace(/^[#@]/, ''));
  if (!typed) {
    // What is new, and then what was used last, wherever it is.
    const places = allPlaces([]).filter(
      ({ channel: c }) => c!.id !== store.shownId.value && !c!.archived && !store.closed.value.has(c!.id),
    );
    const news = ({ channel }: Place) =>
      store.pings.value.get(channel!.id) ? 2 : store.unread.value.has(channel!.id) ? 1 : 0;
    return places.sort((a, b) => news(b) - news(a) || store.byNews(a.channel!, b.channel!)).slice(0, MAX_SHOWN);
  }
  return allPlaces(people)
    .flatMap((place) => {
      const fit = rank(place, typed);
      return fit === null ? [] : [{ place, fit }];
    })
    .sort((a, b) => a.fit - b.fit || usual(a.place, b.place))
    .slice(0, MAX_SHOWN)
    .map(({ place }) => place);
}

/** Is there once. Ctrl+J opens it from everywhere. */
export function JumpDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const text = useSignal('');
  const chosen = useSignal(0);
  const people = useSignal<User[]>([]);
  const found = open.value ? find(text.value, people.value) : [];
  // The list can get shorter while it is open.
  const at = Math.min(chosen.value, found.length - 1);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) open.value = true;
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      open.value = false;
    };
  }, []);

  // At once, so that Ctrl+J works again right after it was closed.
  useLayoutEffect(() => {
    if (!open.value) return dialog.current!.close();
    text.value = '';
    chosen.value = 0;
    dialog.current!.showModal();
    // Without them, there are still the channels.
    void api.people().then((all) => (people.value = all), () => {});
  }, [open.value]);

  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  function go(place: Place | undefined) {
    if (!place) return;
    open.value = false;
    if (place.channel) void store.select(place.id);
    else void store.attempt(() => store.openChat([place.id]));
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') chosen.value = (at + 1) % (found.length || 1);
    else if (e.key === 'ArrowUp') chosen.value = (at + found.length - 1) % (found.length || 1);
    else if (e.key === 'Enter') go(found[at]);
    else return;
    e.preventDefault();
  }

  return (
    <dialog
      class="wide search page"
      ref={dialog}
      aria-label="Jump to"
      // This comes a moment later, when it may be open again.
      onClose={(e) => (open.value = e.currentTarget.open)}
    >
      <PageTop title="Jump to" />
      <div class="forms jump">
        <input
          role="combobox"
          aria-label="Name of a channel or person"
          aria-expanded="true"
          aria-controls="places"
          aria-activedescendant={found.length ? `place-${at}` : undefined}
          placeholder="Name of a channel or person"
          autocomplete="off"
          maxLength={100}
          value={text.value}
          onInput={(e) => {
            text.value = e.currentTarget.value;
            chosen.value = 0;
          }}
          onKeyDown={onKeyDown}
        />
        <ul ref={list} id="places" role="listbox" aria-label="Places">
          {found.map((place, i) => (
            <li key={place.id} id={`place-${i}`} role="option" aria-selected={i === at} onClick={() => go(place)}>
              {place.channel && place.channel.kind !== 'direct' ? (
                <ChannelIcon channel={place.channel} />
              ) : (
                <Avatar name={place.name} />
              )}
              <span class="name">{place.name}</span>
              <small class="name">
                {place.home}
                {place.channel?.archived && ' · Archived'}
              </small>
              <PingCount count={store.pings.value.get(place.id) ?? 0} />
            </li>
          ))}
        </ul>
        {!found.length && <p>{text.value.trim() ? 'No match' : 'There is nowhere else to go yet.'}</p>}
        <button class="link close" onClick={() => (open.value = false)}>
          Close
        </button>
      </div>
    </dialog>
  );
}
