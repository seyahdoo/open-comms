// Dragging in the list of channels: people in calls from one voice channel to another, and channels
// to another place. Moving others is for those who moderate calls, but everyone can move themselves.

import { signal } from '@preact/signals';
import { type ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Channel, type Participant } from './api';
import { ChannelIcon } from './channel';
import { powersOver } from './moderation';
import { Avatar } from './profile';
import * as store from './store';

/** How long a finger has to rest on something first, because otherwise it scrolls. */
const HOLD = 350;
/** How far the pointer may move, in pixels, before it counts as dragging, or for a finger as scrolling. */
const SLACK = 6;
/** This close to the upper or lower end, in pixels, the list scrolls by itself. */
const EDGE = 48;
const SCROLL_STEP = 6;

type Dragging = { person: Participant; from: string } | { channel: Channel };
/** A place between channels: above another one, or at the end of a section. Without a section, that is empty. */
type Gap = { section: string; before: string | null };

const dragged = signal<Dragging | null>(null);
/** The voice channel below the pointer, if the person can be moved there. */
const over = signal<string | null>(null);
/** Where a channel would go now. */
const gap = signal<Gap | null>(null);
const at = signal({ x: 0, y: 0 });

/** Ends what is going on, without moving anyone. */
let stop: (() => void) | null = null;

/** Voice channels of the same guild that someone can be moved to from this one. */
export const otherCalls = (channel: Channel) =>
  store.channels.value.filter(
    (c) => c.guild_id === channel.guild_id && c.kind === 'voice' && !c.archived && c.id !== channel.id,
  );

/** Where we may drag someone. For others, only the server knows where they can be. */
function targetsFor(channel: Channel, person: Participant): Channel[] {
  if (person.user_id === store.me.value?.id) return otherCalls(channel).filter((c) => store.may(c, 'voice'));
  const guild = store.guildOf(channel);
  return guild && powersOver(guild, person.user_id).calls ? otherCalls(channel) : [];
}

/** Whether a channel is being dragged, or this one in particular. */
export function dragsChannel(id?: string): boolean {
  const now = dragged.value;
  return !!now && 'channel' in now && (id === undefined || now.channel.id === id);
}

/** For the element of a section, into which channels can be dropped. */
export function dropSection(id: string, folded: boolean) {
  const end = gap.value?.section === id && !gap.value.before;
  return {
    'data-section': id,
    'data-folded': folded || undefined,
    class: end ? (folded ? 'drop-target' : 'drop-end') : undefined,
  };
}

/** What happens with something that is dragged. */
interface Drag {
  what: Dragging;
  /** Notes what is below the pointer, again and again. */
  look: (x: number, y: number, list: Element) => void;
  /** Lets go of it there. */
  drop: () => void;
}

function press(e: PointerEvent, { what, look, drop }: Drag) {
  if (e.button !== 0 || !e.isPrimary) return;
  stop?.();
  const row = e.currentTarget as HTMLElement;
  const list = row.closest('.channels')!;
  const touch = e.pointerType === 'touch';
  const start = { x: e.clientX, y: e.clientY };
  const listening = new AbortController();
  const { signal: until } = listening;
  const hold = touch ? window.setTimeout(begin, HOLD) : 0;
  let frame = 0;
  at.value = start;

  function begin() {
    if (!row.isConnected) return end(); // It is gone meanwhile.
    dragged.value = what;
    follow();
  }

  /** Again and again, because the list can move below a pointer that rests. */
  function follow() {
    const { x, y } = at.value;
    const { left, right, top, bottom } = list.getBoundingClientRect();
    if (x >= left && x <= right) {
      if (y < top + EDGE) list.scrollTop -= SCROLL_STEP;
      else if (y > bottom - EDGE) list.scrollTop += SCROLL_STEP;
    }
    look(x, y, list);
    frame = requestAnimationFrame(follow);
  }

  function end(released = false) {
    clearTimeout(hold);
    cancelAnimationFrame(frame);
    listening.abort();
    if (dragged.value) ignoreClick(released);
    dragged.value = null;
    over.value = null;
    gap.value = null;
    stop = null;
  }
  stop = end;

  function onMove(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    // Let go where we could not see it, such as behind another window.
    if (!e.buttons) return end(true);
    const far = Math.hypot(e.clientX - start.x, e.clientY - start.y) > SLACK;
    if (!dragged.value && far && touch) return end();
    at.value = { x: e.clientX, y: e.clientY };
    if (!dragged.value && far) begin();
  }

  function onUp(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    if (dragged.value) {
      look(e.clientX, e.clientY, list);
      drop();
    }
    end(true);
  }

  const pointer = e.pointerId;
  document.addEventListener('pointermove', onMove, { signal: until });
  document.addEventListener('pointerup', onUp, { signal: until });
  document.addEventListener('pointercancel', (e) => e.pointerId === pointer && end(true), { signal: until });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && end(), { signal: until });
  // Android opens a menu when a finger rests.
  document.addEventListener('contextmenu', (e) => e.preventDefault(), { signal: until });
}

/** Letting go of a channel where it was would otherwise also open it. */
function ignoreClick(released: boolean) {
  const ignoring = new AbortController();
  const { signal: until } = ignoring;
  const ignore = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener('click', ignore, { capture: true, signal: until });
  // The click comes right after letting go.
  const done = () => setTimeout(() => ignoring.abort(), 50);
  if (released) return void done();
  // After Escape, the button is still down.
  document.addEventListener('pointerdown', () => ignoring.abort(), { capture: true, signal: until });
  document.addEventListener('pointerup', done, { capture: true, signal: until });
  document.addEventListener('pointercancel', done, { capture: true, signal: until });
}

/** Lets an element be dragged, and ends that when it goes away or may no longer be dragged. */
function useDrag(can: boolean, held: boolean, drag: () => Drag) {
  const row = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (!can) return;
    // Keeps the list from scrolling along. Browsers only respect this when it was there before the touch.
    const onTouchMove = (e: TouchEvent) => dragged.value && e.cancelable && e.preventDefault();
    const el = row.current!;
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onTouchMove);
  }, [can]);

  useEffect(() => {
    if (held) return () => stop?.();
  }, [held, can]);

  return { ref: row, onPointerDown: can ? (e: PointerEvent) => press(e, drag()) : undefined };
}

function dragPerson(channel: Channel, person: Participant): Drag {
  const targets = new Set(targetsFor(channel, person).map((c) => c.id));
  return {
    what: { person, from: channel.id },
    look(x, y) {
      const id = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-call]')?.dataset.call;
      over.value = id && targets.has(id) ? id : null;
    },
    drop() {
      const to = over.value;
      if (to) void store.attempt(() => api.moveInCalls(channel.guild_id!, person.user_id, to));
    },
  };
}

function dragChannel(channel: Channel): Drag {
  return {
    what: { channel },
    look(x, y, list) {
      const found = gapAt(x, y, list, channel);
      // The same one again would draw the list anew with every frame.
      if (found?.section !== gap.value?.section || found?.before !== gap.value?.before) gap.value = found;
    },
    drop() {
      const to = gap.value;
      if (to) void store.attempt(() => api.setPlace(channel.id, to.section, to.before));
    },
  };
}

/** Where a channel would go when let go here. Null outside of the list and where it already is. */
function gapAt(x: number, y: number, list: Element, channel: Channel): Gap | null {
  const { left, right, top, bottom } = list.getBoundingClientRect();
  if (x < left || x > right || y < top || y > bottom) return null;
  const sections = [...list.querySelectorAll<HTMLElement>('[data-section]')];
  const into = sections.findLast((s) => s.getBoundingClientRect().top <= y) ?? sections[0];
  if (!into) return null;
  const section = into.dataset.section!;
  const entries = [...into.querySelectorAll<HTMLElement>('[data-channel]')].filter(
    (li) => li.dataset.channel !== channel.id,
  );
  const below = entries.find((li) => {
    const box = li.getBoundingClientRect();
    return y < box.top + box.height / 2;
  });
  // The heading of a folded section stands for all of it.
  const heading = into.querySelector('h2')?.getBoundingClientRect();
  const whole = 'folded' in into.dataset && heading && y <= heading.bottom;
  const before = (!whole && below?.dataset.channel) || null;

  const guild = store.guildOf(channel);
  if (!guild) return null;
  const idOf = (c: Channel) => store.sectionOf(guild, c)?.id ?? '';
  const now = store.inOrder(guild).filter((c) => !c.archived && idOf(c) === section);
  const index = now.findIndex((c) => c.id === channel.id);
  if (index >= 0 && (now[index + 1]?.id ?? null) === before) return null;
  return { section, before };
}

/** A channel in the sidebar. Those who manage channels can drag it to another place in the list. */
export function ChannelEntry({ channel, children }: { channel: Channel; children: ComponentChildren }) {
  const can = !channel.archived && store.manages(channel);
  const held = dragsChannel(channel.id);
  const { ref, onPointerDown } = useDrag(can, held, () => dragChannel(channel));
  const marks = [
    can && 'sortable',
    held && 'held',
    over.value === channel.id && 'drop-target',
    gap.value?.before === channel.id && 'drop-above',
  ];
  return (
    <li
      ref={ref}
      // People in it are dragged by themselves.
      onPointerDown={(e) => !(e.target as Element).closest('.occupants') && onPointerDown?.(e)}
      class={marks.filter(Boolean).join(' ') || undefined}
      data-channel={channel.id}
      data-call={channel.kind === 'voice' ? channel.id : undefined}
    >
      {children}
    </li>
  );
}

/** Someone in a call, as an entry of the list below a voice channel. */
export function Occupant(props: { channel: Channel; person: Participant; children: ComponentChildren }) {
  const { channel, person, children } = props;
  const can = targetsFor(channel, person).length > 0;
  const now = dragged.value;
  const held = !!now && 'person' in now && now.person.session === person.session && now.from === channel.id;
  const drag = useDrag(can, held, () => dragPerson(channel, person));
  return (
    <li
      class={`${can ? 'movable' : ''} ${held ? 'held' : ''}`}
      {...drag}
    >
      {children}
    </li>
  );
}

/** What is at the pointer while dragging. Outside of the sidebar, which would cut it off. */
export function Dragged() {
  if (!dragged.value) return null;
  const now = dragged.value;
  const { x, y } = at.value;
  return (
    <div class="dragged" aria-hidden="true" style={{ transform: `translate(${x}px, ${y}px)` }}>
      {'channel' in now ? (
        <>
          <ChannelIcon channel={now.channel} />
          <span class="name">{now.channel.name}</span>
        </>
      ) : (
        <>
          <Avatar name={now.person.name} />
          <span class="name">{store.calledAt(now.from, now.person.user_id, now.person.name)}</span>
        </>
      )}
    </div>
  );
}
