// Dragging people in calls from one voice channel of the sidebar to another: others for those who
// moderate calls, and everyone themselves.

import { signal } from '@preact/signals';
import { type ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Channel, type Participant } from './api';
import { powersOver } from './moderation';
import { Avatar } from './profile';
import * as store from './store';

/** How long a finger has to rest on someone first, because otherwise it scrolls. */
const HOLD = 350;
/** How far the pointer may move, in pixels, before it counts as dragging, or for a finger as scrolling. */
const SLACK = 6;
/** This close to the upper or lower end, in pixels, the list scrolls by itself. */
const EDGE = 48;
const SCROLL_STEP = 6;

const dragged = signal<{ person: Participant; from: string } | null>(null);
/** The voice channel below the pointer, if the person can be moved there. */
const over = signal<string | null>(null);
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

/** For the entry of a voice channel in the sidebar, on which people can be dropped. */
export const dropTarget = (channel: Channel) => ({
  'data-call': channel.id,
  class: over.value === channel.id ? 'drop-target' : undefined,
});

function press(e: PointerEvent, channel: Channel, person: Participant) {
  if (e.button !== 0 || !e.isPrimary) return;
  stop?.();
  const row = e.currentTarget as HTMLElement;
  const list = row.closest('.channels')!;
  const touch = e.pointerType === 'touch';
  const start = { x: e.clientX, y: e.clientY };
  const targets = new Set(targetsFor(channel, person).map((c) => c.id));
  const listening = new AbortController();
  const { signal: until } = listening;
  const hold = touch ? window.setTimeout(begin, HOLD) : 0;
  let frame = 0;
  at.value = start;

  function begin() {
    if (!row.isConnected) return end(); // They left meanwhile.
    dragged.value = { person, from: channel.id };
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
    look();
    frame = requestAnimationFrame(follow);
  }

  function look() {
    const { x, y } = at.value;
    const id = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-call]')?.dataset.call;
    over.value = id && targets.has(id) ? id : null;
  }

  function end() {
    clearTimeout(hold);
    cancelAnimationFrame(frame);
    listening.abort();
    dragged.value = null;
    over.value = null;
    stop = null;
  }
  stop = end;

  function onMove(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    // Let go where we could not see it, such as behind another window.
    if (!e.buttons) return end();
    const far = Math.hypot(e.clientX - start.x, e.clientY - start.y) > SLACK;
    if (!dragged.value && far && touch) return end();
    at.value = { x: e.clientX, y: e.clientY };
    if (!dragged.value && far) begin();
  }

  function onUp(e: PointerEvent) {
    if (e.pointerId !== pointer) return;
    if (dragged.value) {
      at.value = { x: e.clientX, y: e.clientY };
      look();
    }
    const to = over.value;
    end();
    if (to) void store.attempt(() => api.moveInCalls(channel.guild_id!, person.user_id, to));
  }

  const pointer = e.pointerId;
  document.addEventListener('pointermove', onMove, { signal: until });
  document.addEventListener('pointerup', onUp, { signal: until });
  document.addEventListener('pointercancel', (e) => e.pointerId === pointer && end(), { signal: until });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && end(), { signal: until });
  // Android opens a menu when a finger rests.
  document.addEventListener('contextmenu', (e) => e.preventDefault(), { signal: until });
}

/** Someone in a call, as an entry of the list below a voice channel. */
export function Occupant(props: { channel: Channel; person: Participant; children: ComponentChildren }) {
  const { channel, person, children } = props;
  const row = useRef<HTMLLIElement>(null);
  const can = targetsFor(channel, person).length > 0;
  const held = dragged.value?.person.session === person.session && dragged.value.from === channel.id;

  useEffect(() => {
    if (!can) return;
    // Keeps the list from scrolling along. Browsers only respect this when it was there before the touch.
    const onTouchMove = (e: TouchEvent) => dragged.value && e.cancelable && e.preventDefault();
    const el = row.current!;
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onTouchMove);
  }, [can]);

  // They left, or were moved by someone else, or we may not do this any longer.
  useEffect(() => {
    if (held) return () => stop?.();
  }, [held, can]);

  return (
    <li
      ref={row}
      class={`${can ? 'movable' : ''} ${held ? 'held' : ''}`}
      onPointerDown={can ? (e) => press(e, channel, person) : undefined}
    >
      {children}
    </li>
  );
}

/** What is at the pointer while dragging. Outside of the sidebar, which would cut it off. */
export function Dragged() {
  if (!dragged.value) return null;
  const { person, from } = dragged.value;
  const { x, y } = at.value;
  return (
    <div class="dragged" aria-hidden="true" style={{ transform: `translate(${x}px, ${y}px)` }}>
      <Avatar name={person.name} />
      <span class="name">{store.calledAt(from, person.user_id, person.name)}</span>
    </div>
  );
}
