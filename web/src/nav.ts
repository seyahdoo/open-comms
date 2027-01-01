// Moving between pages on phones. The list of guilds and channels is at the bottom, and everything
// that is opened lies on top of it. Going back takes away what is on top, whether that is asked for by
// a button, a swipe, or the browser.

import { computed, effect, signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import * as store from './store';
import { inApp } from './native';

/** How long a page moves. The transitions in style.css take as long. */
const SLIDE = 280;

/** Something small on top of the page, such as a menu or a window. */
interface Layer {
  dialog?: HTMLDialogElement;
  close(): void;
}
/** In the order in which they were opened. */
const layers = signal<readonly Layer[]>([]);
const drop = (layer: Layer) => (layers.value = layers.value.filter((l) => l !== layer));

/** How many pages lie on top of the list. */
const pages = computed(() => {
  if (!store.phone.value || !store.loaded.value || store.menuOpen.value) return 0;
  if (store.inboxOpen.value) return 1;
  return 1 + Number(store.fromInbox.value) + Number(!!store.openPostOf());
});

/** Takes away what is on top. Returns false if there is only the list, or the whole app on a computer. */
export function goBack(): boolean {
  const layer = layers.value.at(-1);
  if (layer) {
    layer.close();
    // Some windows ask to stay, like Escape does nothing there either.
    if (!layer.dialog?.open) drop(layer);
    return true;
  }
  if (!pages.value) return false;
  if (store.openPostOf() && !store.inboxOpen.value) store.closePost();
  else store.leavePage();
  return true;
}

/** Lets going back close a menu while it is open. */
export function useLayer(open: boolean, close: () => void) {
  useLayoutEffect(() => {
    if (!open) return;
    const layer = { close };
    layers.value = [...layers.value, layer];
    return () => void drop(layer);
  }, [open]);
}

/** Does the same for every window of the app. */
function watchDialogs() {
  const look = () => {
    const known = layers.value.filter((l) => !l.dialog || (l.dialog.open && l.dialog.isConnected));
    const opened = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')]
      .filter((dialog) => !known.some((l) => l.dialog === dialog))
      .map((dialog) => ({
        dialog,
        close() {
          // The same as Escape.
          if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
        },
      }));
    if (opened.length || known.length < layers.value.length) layers.value = [...known, ...opened];
  };
  new MutationObserver(look).observe(document.body, { subtree: true, attributeFilter: ['open'] });
  // Some are taken away while they are open.
  new MutationObserver(() => layers.value.some((l) => l.dialog) && look()).observe(document.body, {
    subtree: true,
    childList: true,
  });
}

/**
 * Keeps one entry in the history of the browser for everything that lies on top of the list, so that
 * its own button or gesture for going back takes that away. Each entry knows how many are below it.
 */
function followHistory() {
  const wanted = computed(() => (store.phone.value ? pages.value + layers.value.length : 0));
  const depthIn = (state: unknown) => (state as { depth?: number } | null)?.depth ?? 0;
  let depth = depthIn(history.state);
  /** Set while the browser goes back because we asked. */
  let going = 0;
  let planned = 0;

  function sync() {
    // Before that, we do not know what will be open.
    if (going || !(store.loaded.value || store.me.value === null)) return;
    while (depth < wanted.value) history.pushState({ depth: ++depth }, '');
    if (depth === wanted.value) return;
    going = window.setTimeout(() => {
      going = 0;
      depth = depthIn(history.state);
    }, 1000);
    history.go(wanted.value - depth);
  }
  // Later, because one window often closes right before the next thing opens.
  const plan = () => {
    clearTimeout(planned);
    planned = window.setTimeout(sync);
  };

  addEventListener('popstate', (e) => {
    if (location.hash) return; // A link into the app, see below.
    const before = depth;
    depth = depthIn(e.state);
    if (going) {
      clearTimeout(going);
      going = 0;
    } else if (depth < before) {
      // Browsers may have moved the page already.
      if ((e as { hasUAVisualTransition?: boolean }).hasUAVisualTransition) withoutMoving();
      for (let i = depth; i < before; i++) goBack();
    }
    plan();
  });
  // Such links make an entry of their own. Those who read them have taken them out of the address.
  addEventListener('hashchange', () =>
    setTimeout(() => {
      if (location.hash) return;
      history.replaceState({ depth: ++depth }, '');
      plan();
    }),
  );
  effect(() => {
    void (wanted.value, store.loaded.value, store.me.value);
    plan();
  });
}

function withoutMoving() {
  const root = document.documentElement;
  root.classList.add('still');
  setTimeout(() => root.classList.remove('still'), 100);
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Lets a page come in again when something else is shown on it. */
export function useArrival(shown: string | undefined, visible: boolean) {
  const page = useRef<HTMLElement>(null);
  const before = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (before.current && shown && visible && before.current !== shown && store.phone.value && !reducedMotion.matches) {
      page.current!.animate([{ translate: '100%' }, { translate: '0' }], {
        duration: SLIDE,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
      });
    }
    // What comes with the page needs no movement of its own.
    before.current = visible ? shown : undefined;
  }, [shown, visible]);
  return page;
}

/** Keeps showing something on phones while its page moves away. */
export function useLeaving<T>(now: T | undefined): { shown: T | undefined; leaving: boolean } {
  const last = useRef<T | undefined>(undefined);
  const ended = useRef(signal(0)).current;
  void ended.value;
  if (now !== undefined) last.current = now;
  const leaving = now === undefined && last.current !== undefined && store.phone.value;
  useEffect(() => {
    if (now !== undefined) return;
    const timer = setTimeout(() => {
      last.current = undefined;
      ended.value++;
    }, SLIDE);
    return () => clearTimeout(timer);
  }, [now === undefined]);
  return { shown: now ?? (leaving ? last.current : undefined), leaving };
}

/** Where a finger means something else. */
const OWN_GESTURES = 'dialog, input, select, video, .hold, .voice-buttons';
/** This far, in pixels, before we know where a finger is going. */
const SLACK = 10;
/** Near the edge, browsers on iPhones have a gesture of their own, which goes back as well. */
const EDGE = 24;
const isIPhone = 'standalone' in navigator;

/** Whether something between the finger and the page can be scrolled to the left. */
function scrolls(from: Element, page: Element): boolean {
  for (let el: Element | null = from; el && el !== page; el = el.parentElement) {
    if (el.scrollLeft > 0) return true;
  }
  return false;
}

/** Moves the page on top along with a finger that goes to the right. */
function watchSwipes() {
  interface Swipe {
    id: number;
    x: number;
    y: number;
    page: HTMLElement;
    below: HTMLElement;
    moving: boolean;
    /** The last places of the finger, to know how fast it is when it lets go. */
    trail: { x: number; time: number }[];
  }
  let swipe: Swipe | null = null;
  const at = (selector: string) => document.querySelector<HTMLElement>(selector);

  function start(e: TouchEvent) {
    if (swipe) return end(false);
    const target = e.target as Element;
    const { identifier: id, clientX: x, clientY: y } = e.touches[0]!;
    if (!pages.value || layers.value.length || e.touches.length > 1 || target.closest(OWN_GESTURES)) return;
    if (isIPhone && !inApp && x < EDGE) return;
    if (target === document.activeElement || !getSelection()?.isCollapsed) return;
    const post = at('.post-page:not(.off)');
    const channel = at('.channel-page:not(.off)');
    const inbox = at('.inbox-page');
    const page = post ?? channel ?? inbox;
    const below = post ? at('.posts-page') : channel ? (inbox ?? at('.sidebar')) : at('.sidebar');
    if (!page?.contains(target) || !below || scrolls(target, page)) return;
    swipe = { id, x, y, page, below, moving: false, trail: [] };
  }

  function move(e: TouchEvent) {
    const touch = [...e.changedTouches].find((t) => t.identifier === swipe?.id);
    if (!swipe || !touch) return;
    const [dx, dy] = [touch.clientX - swipe.x, touch.clientY - swipe.y];
    if (!swipe.moving) {
      if (Math.hypot(dx, dy) < SLACK) return;
      // Anything else scrolls.
      if (dx < 1.5 * Math.abs(dy) || !e.cancelable) return end(false);
      swipe.moving = true;
      for (const el of [swipe.page, swipe.below]) el.classList.add('swiped');
    }
    e.preventDefault();
    swipe.trail = [...swipe.trail.filter((t) => e.timeStamp - t.time < 100), { x: touch.clientX, time: e.timeStamp }];
    const part = Math.min(1, Math.max(0, dx - SLACK) / swipe.page.clientWidth);
    swipe.page.style.translate = `${part * 100}%`;
    swipe.below.style.translate = `${(part - 1) * 25}%`;
  }

  /** Lets go of the page, which then moves to where it belongs. */
  function end(finished: boolean) {
    if (!swipe) return;
    const { page, below, moving, trail } = swipe;
    swipe = null;
    if (!moving) return;
    const [first, last] = [trail[0], trail.at(-1)];
    const speed = first && last && last.time > first.time ? (last.x - first.x) / (last.time - first.time) : 0;
    const far = parseFloat(page.style.translate) > 40;
    const back = finished && (speed > 0.4 || (far && speed > -0.2));
    for (const el of [page, below]) el.classList.replace('swiped', 'settling');
    page.style.translate = back ? '100%' : '0%';
    below.style.translate = back ? '0%' : '-25%';
    if (back) goBack();
    setTimeout(() => {
      for (const el of [page, below]) {
        el.classList.remove('settling');
        el.style.translate = '';
      }
    }, SLIDE);
  }

  const ended = (finished: boolean) => (e: TouchEvent) => {
    if ([...e.changedTouches].some((t) => t.identifier === swipe?.id)) end(finished);
  };
  document.addEventListener('touchstart', start, { passive: true });
  // Browsers only let this keep them from scrolling when it was there before the touch.
  document.addEventListener('touchmove', move, { passive: false });
  document.addEventListener('touchend', ended(true));
  document.addEventListener('touchcancel', ended(false));
}

export function startNavigation() {
  watchDialogs();
  followHistory();
  watchSwipes();
  // Our app for Android asks this when its button for going back is pressed.
  (window as { openCommsBack?: () => boolean }).openCommsBack = goBack;
}
