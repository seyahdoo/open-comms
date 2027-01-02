// Moving between pages on phones. The list of guilds and channels is at the bottom, and everything
// that is opened lies on top of it. Going back takes away what is on top, whether that is asked for by
// a button, a swipe, or the browser.

import { computed, effect, signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import * as store from './store';
import { inApp } from './native';

/** How long a page moves. The transitions in style.css take as long. */
const SLIDE = 280;
const EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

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
  if (!store.phone.value || store.menuOpen.value) return 0;
  if (store.inboxOpen.value) return 1;
  return 1 + Number(store.fromInbox.value) + Number(!!store.openPostOf());
});

/** Takes away what is on top. Returns false if there is only the list, or the whole app on a computer. */
export function goBack(): boolean {
  const layer = layers.value.at(-1);
  if (layer) {
    layer.close();
    // Some windows ask to stay, like Escape does nothing there either.
    if (layer.dialog?.open) return true;
    if (layer.dialog) slideOut(layer.dialog);
    drop(layer);
    return true;
  }
  if (!pages.value) return false;
  if (store.openPostOf() && !store.inboxOpen.value) store.closePost();
  else store.leavePage();
  return true;
}

/** Opens again what going back has left. */
function goForward(): boolean {
  if (!store.phone.value || layers.value.length || !store.nextPage()) return false;
  store.reopenPage();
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
    const isOpen = ({ dialog }: Layer) => !dialog || (dialog.open && dialog.isConnected);
    const known = layers.value.filter(isOpen);
    for (const { dialog } of layers.value) if (dialog && !isOpen({ dialog, close() {} })) slideOut(dialog);
    const opened = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')]
      .filter((dialog) => !known.some((l) => l.dialog === dialog))
      .map((dialog) => ({
        dialog,
        close() {
          // The same as Escape.
          if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
        },
      }));
    for (const { dialog } of opened) if (dialog.matches('.viewer')) grow(dialog);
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
  const wanted = computed(() =>
    store.phone.value ? (store.loaded.value ? pages.value : 0) + layers.value.length : 0,
  );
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
    } else {
      // Browsers may have moved the page already.
      if ((e as { hasUAVisualTransition?: boolean }).hasUAVisualTransition) withoutMoving();
      for (let i = depth; i < before; i++) goBack();
      for (let i = before; i < depth; i++) if (!goForward()) break;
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

/** Set for a moment when pages have to change without moving. */
let still = false;

function withoutMoving() {
  const root = document.documentElement;
  still = true;
  root.classList.add('still');
  setTimeout(() => {
    still = false;
    root.classList.remove('still');
  }, 100);
}

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Whether a window that is a page is on top or just leaving, so that what is below need not move. */
const covered = () => layers.value.some((l) => l.dialog?.matches('.page')) || !!find('.page.leaving');

function slideIn(page: HTMLElement) {
  if (!store.phone.value || still || reducedMotion.matches || covered()) return;
  page.animate([{ translate: '100%' }, { translate: '0' }], {
    duration: SLIDE,
    easing: EASING,
  });
}

/** For a page that is made when it is opened. */
export function useSlideIn<T extends HTMLElement>() {
  const page = useRef<T>(null);
  useLayoutEffect(() => slideIn(page.current!), []);
  return page;
}

/**
 * Browsers take a window away at once when it closes. So a picture of it moves away in its place,
 * from where a finger may have moved it: down, or to the right if it is a page. Pictures shrink back
 * to where they came from.
 */
function slideOut(dialog: HTMLDialogElement) {
  if (!store.phone.value || still || reducedMotion.matches) return;
  const picture = dialog.cloneNode(true) as HTMLDialogElement;
  if (!picture.showPopover) return;
  const inputs = (el: Element) => [...el.querySelectorAll<HTMLInputElement>('input:not([type=file]), textarea, select')];
  const values = inputs(dialog).map((input) => input.value);
  inputs(picture).forEach((input, i) => (input.value = values[i]!));
  picture.querySelectorAll('dialog').forEach((inside) => inside.remove());
  for (const el of [picture, ...picture.querySelectorAll('[id], [name]')]) {
    el.removeAttribute('id');
    el.removeAttribute('name');
  }
  picture.removeAttribute('open');
  picture.setAttribute('popover', 'manual');
  picture.setAttribute('aria-hidden', 'true');
  picture.inert = true;
  picture.classList.add('leaving');
  // Copies of these are empty.
  const videos = dialog.querySelectorAll('video');
  picture.querySelectorAll('video').forEach((video, i) => (video.srcObject = videos[i]?.srcObject ?? null));
  for (const img of picture.querySelectorAll('img')) img.loading = 'eager';
  const isPage = dialog.matches('.page');
  if (isPage) {
    // What it was covering is there at once, also if that is something new.
    clearTimeout(uncovering);
    document.documentElement.classList.add('uncovering');
    uncovering = window.setTimeout(() => document.documentElement.classList.remove('uncovering'), SLIDE);
  }
  document.body.append(picture);
  picture.showPopover();
  picture.scrollTop = scrolledTo.get(dialog) ?? 0;
  const timing: KeyframeAnimationOptions = { duration: SLIDE, easing: isPage ? EASING : 'cubic-bezier(0.4, 0, 0.8, 0.6)', fill: 'forwards' };
  const small = dialog.matches('.viewer') && thumbnailPlace(dialog, picture);
  const leaves = small
    ? picture.querySelector('img')!.animate([{}, { transform: small }], { ...timing, easing: EASING })
    : picture.animate([{}, { translate: isPage ? '100% 0' : '0 100%' }], timing);
  leaves.onfinish = () => picture.remove();
  if (small) picture.querySelector('.viewer-bar')?.animate([{ opacity: 1 }, { opacity: 0 }], timing);
  picture.animate([{ opacity: 1 }, { opacity: 0 }], { ...timing, pseudoElement: '::backdrop' });
}

let uncovering = 0;

/** Lets a picture that opens come out of the small one that was tapped. */
function grow(viewer: HTMLDialogElement) {
  if (!store.phone.value || still || reducedMotion.matches) return;
  const small = thumbnailPlace(viewer, viewer);
  if (small) viewer.querySelector('img')!.animate([{ transform: small }, {}], { duration: SLIDE, easing: EASING });
}

/** What moves the picture of a viewer, or of its copy, to the small one. Nothing if that is not in view. */
function thumbnailPlace(viewer: HTMLDialogElement, shown: HTMLElement): string | undefined {
  const from = viewer.previousElementSibling?.querySelector('img')?.getBoundingClientRect();
  const to = shown.querySelector('img')?.getBoundingClientRect();
  if (!from?.width || !to?.width || from.bottom < 0 || from.top > innerHeight) return;
  return `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width})`;
}

/** Windows forget this when they close. */
const scrolledTo = new WeakMap<Element, number>();

/** Lets a page come in again when something else is shown on it. */
export function useArrival(shown: string | undefined, visible: boolean) {
  const page = useRef<HTMLElement>(null);
  const before = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (before.current && shown && visible && before.current !== shown) slideIn(page.current!);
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
const OWN_GESTURES = 'input, select, video, .hold, .voice-buttons';
/** This far, in pixels, before we know where a finger is going. */
const SLACK = 10;
/** Near the edges, browsers on iPhones have gestures of their own, which go back and forward as well. */
const EDGE = 24;
const isIPhone = 'standalone' in navigator;

/** Whether something between the finger and the page can still be scrolled, to the left or the right. */
function scrolls(from: Element, page: Element, left: boolean): boolean {
  for (let el: Element | null = from; el && el !== page; el = el.parentElement) {
    if (left && el.scrollLeft > 0) return true;
    const rest = el.scrollWidth - el.clientWidth - el.scrollLeft;
    if (!left && rest > 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

const find = (selector: string) => document.querySelector<HTMLElement>(selector);

/** The page that would move away when going back, and what is below it. */
function pagesBack() {
  const post = find('.post-page:not(.off)');
  const channel = find('.channel-page:not(.off)');
  const inbox = find('.inbox-page');
  if (post) return { page: post, below: find('.posts-page') };
  if (channel) return { page: channel, below: inbox ?? find('.sidebar') };
  return { page: inbox, below: find('.sidebar') };
}

/** The page that would come when going forward, and what is below it. A post is only made then. */
function pagesForward() {
  const next = store.nextPage();
  if (next === 'channel') return { page: find('.channel-page'), below: find('.inbox-page') };
  if (next !== 'page') return { page: null, below: null };
  return { page: find(store.inboxOpen.value ? '.inbox-page' : '.channel-page'), below: find('.sidebar') };
}

/** The window on top. */
const topWindow = () => layers.value.at(-1)?.dialog;

/** Lets go of a window that a finger has moved: it closes from there, or moves back. */
function letGo(dialog: HTMLDialogElement, close: boolean) {
  const from = dialog.style.translate;
  if (close) goBack();
  dialog.classList.remove('swiped');
  // What moves away is made right after this at the latest, and starts where the finger has left it.
  if (!dialog.open || !dialog.isConnected) return void setTimeout(() => (dialog.style.translate = ''));
  dialog.style.translate = '';
  if (reducedMotion.matches) return;
  dialog.animate([{ translate: from }, { translate: '0 0' }], { duration: 200, easing: 'ease-out' });
}

/** Windows that do not leave room above them. */
const NO_SHEET = '.viewer, .page';

/** Asks the window or menu on top to close. */
const closeTop = () => void goBack();

/** On phones, a sheet closes with a tap above it, or when a finger pulls it down. */
function watchSheets() {
  interface Pull {
    id: number;
    x: number;
    y: number;
    target: Element;
    sheet: HTMLDialogElement;
    moving: boolean;
    trail: { y: number; time: number }[];
  }
  let pull: Pull | null = null;

  document.addEventListener('scroll', (e) => {
    if (e.target instanceof HTMLDialogElement) scrolledTo.set(e.target, e.target.scrollTop);
  }, { capture: true, passive: true });

  document.addEventListener('click', (e) => {
    const sheet = topWindow();
    if (!store.phone.value || e.target !== sheet || sheet.matches(NO_SHEET)) return;
    // Pressing Enter in a form also makes a click, which is nowhere.
    if (e.detail && e.clientY < sheet.getBoundingClientRect().top) closeTop();
  });

  document.addEventListener('touchstart', (e) => {
    if (pull) return end(false);
    const sheet = topWindow();
    const target = e.target as Element;
    if (!store.phone.value || !sheet?.contains(target) || sheet.matches('.page') || e.touches.length > 1) return;
    const own = sheet.matches('.call-screen') ? 'input, select, .talk, .hold' : 'input, select, video';
    if (target.closest(own) || target === document.activeElement) return;
    const { identifier: id, clientX: x, clientY: y } = e.touches[0]!;
    if (y < sheet.getBoundingClientRect().top) return;
    for (let el: Element | null = target; el && el !== sheet.parentElement; el = el.parentElement) {
      if (el.scrollTop > 0) return;
    }
    pull = { id, x, y, target, sheet, moving: false, trail: [] };
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    const touch = [...e.changedTouches].find((t) => t.identifier === pull?.id);
    if (!pull || !touch) return;
    const [dx, dy] = [touch.clientX - pull.x, touch.clientY - pull.y];
    if (!pull.moving) {
      if (!dx && !dy) return;
      // Early, because browsers decide with the first movement whether it scrolls.
      if (dy <= Math.abs(dx) || !e.cancelable) return end(false);
      pull.moving = true;
      pull.sheet.style.animation = 'none';
    }
    e.preventDefault();
    pull.trail = [...pull.trail.filter((t) => e.timeStamp - t.time < 100), { y: touch.clientY, time: e.timeStamp }];
    pull.sheet.style.translate = `0 ${Math.max(0, dy)}px`;
  }, { passive: false });

  function end(finished: boolean) {
    if (!pull) return;
    const { sheet, moving, trail } = pull;
    pull = null;
    if (!moving) return;
    const [first, last] = [trail[0], trail.at(-1)];
    const speed = first && last && last.time > first.time ? (last.y - first.y) / (last.time - first.time) : 0;
    const far = parseFloat(sheet.style.translate.split(' ')[1] ?? '0') > sheet.clientHeight * 0.4;
    letGo(sheet, finished && (speed > 0.4 || (far && speed > -0.2)));
  }

  const ended = (finished: boolean) => (e: TouchEvent) => {
    if ([...e.changedTouches].some((t) => t.identifier === pull?.id)) end(finished);
  };
  document.addEventListener('touchend', ended(true));
  document.addEventListener('touchcancel', ended(false));
  // So that the next time it opens, it rises again.
  document.addEventListener('close', (e) => e.target instanceof HTMLElement && (e.target.style.animation = ''), true);

  // On iPhones, the keyboard covers the page instead of making it smaller.
  const view = window.visualViewport;
  const measure = () => {
    const covered = Math.max(0, innerHeight - view!.height - view!.offsetTop);
    document.documentElement.style.setProperty('--keyboard', `${view!.scale > 1 ? 0 : Math.round(covered)}px`);
  };
  view?.addEventListener('resize', measure);
  view?.addEventListener('scroll', measure);
}

/** Moves pages along with a finger: to the right to go back, and to the left to go forward again. */
function watchSwipes() {
  interface Swipe {
    id: number;
    x: number;
    y: number;
    target: Element;
    /** Set once we know where it goes: 1 is to the right, -1 to the left. */
    way?: 1 | -1;
    page: HTMLElement | null;
    below: HTMLElement | null;
    /** How much of the page is away, from 0 to 1. */
    away: number;
    /** The last places of the finger, to know how fast it is when it lets go. */
    trail: { x: number; time: number }[];
  }
  let swipe: Swipe | null = null;
  /** Ends the movement after the last swipe. */
  let settle: (() => void) | null = null;

  function start(e: TouchEvent) {
    if (swipe) return end(false);
    const target = e.target as Element;
    const { identifier: id, clientX: x, clientY: y } = e.touches[0]!;
    const window = topWindow();
    if (!store.phone.value || !store.loaded.value || e.touches.length > 1) return;
    // Of everything on top of the pages, only windows that are pages themselves move to the side.
    if (layers.value.length && !window?.matches('.page')) return;
    if (target.closest('dialog') !== (window ?? null)) return;
    if (target.closest(OWN_GESTURES) || !target.closest('.layout')) return;
    if (isIPhone && !inApp && (x < EDGE || x > innerWidth - EDGE)) return;
    if (target === document.activeElement || !getSelection()?.isCollapsed) return;
    swipe = { id, x, y, target, page: null, below: null, away: 0, trail: [] };
  }

  /** Finds out what the swipe is for. Returns false if that is nothing. */
  function begin(swipe: Swipe, dx: number, dy: number): boolean {
    if (Math.abs(dx) < 1.5 * Math.abs(dy)) return false;
    const way = dx > 0 ? 1 : -1;
    const window = topWindow();
    if (way > 0 ? !window && !pages.value : window || !store.nextPage()) return false;
    if (scrolls(swipe.target, document.body, way > 0)) return false;
    settle?.();
    // Until it closes, or it would come in again.
    if (window) window.style.animation = 'none';
    Object.assign(swipe, window ? { page: window } : way > 0 ? pagesBack() : pagesForward(), { way });
    for (const el of [swipe.page, swipe.below]) el?.classList.add('swiped');
    return true;
  }

  function move(e: TouchEvent) {
    const touch = [...e.changedTouches].find((t) => t.identifier === swipe?.id);
    if (!swipe || !touch) return;
    const [dx, dy] = [touch.clientX - swipe.x, touch.clientY - swipe.y];
    if (!swipe.way) {
      // Someone or something is being dragged in the list.
      if (e.defaultPrevented) return end(false);
      if (Math.hypot(dx, dy) < SLACK) return;
      // Anything else scrolls.
      if (!e.cancelable || !begin(swipe, dx, dy)) return end(false);
    }
    e.preventDefault();
    swipe.trail = [...swipe.trail.filter((t) => e.timeStamp - t.time < 100), { x: touch.clientX, time: e.timeStamp }];
    const moved = Math.max(0, dx * swipe.way! - SLACK) / innerWidth;
    swipe.away = Math.min(1, swipe.way! > 0 ? moved : 1 - moved);
    place(swipe, Math.max(0, swipe.away));
  }

  function place({ page, below }: Swipe, away: number) {
    if (page) page.style.translate = `${away * 100}%`;
    if (below) below.style.translate = `${(away - 1) * 25}%`;
  }

  /** Lets go of the page, which then moves to where it belongs. */
  function end(finished: boolean) {
    if (!swipe) return;
    const ended = swipe;
    const { page, below, way, away, trail } = ended;
    swipe = null;
    if (!way) return;
    const [first, last] = [trail[0], trail.at(-1)];
    const speed = first && last && last.time > first.time ? (last.x - first.x) / (last.time - first.time) : 0;
    const far = (way > 0 ? away : 1 - away) > 0.4;
    const go = finished && (speed * way > 0.4 || (far && speed * way > -0.2));
    if (page instanceof HTMLDialogElement) return letGo(page, go);
    for (const el of [page, below]) el?.classList.replace('swiped', 'settling');
    place(ended, go === way > 0 ? 1 : 0);
    if (go) way > 0 ? goBack() : goForward();
    const done = () => {
      clearTimeout(timer);
      settle = null;
      for (const el of [page, below]) {
        el?.classList.remove('settling');
        if (el) el.style.translate = '';
      }
    };
    const timer = setTimeout(done, SLIDE);
    settle = done;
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
  watchSheets();
  // Our app for Android asks this when its button for going back is pressed.
  (window as { openCommsBack?: () => boolean }).openCommsBack = goBack;
}
