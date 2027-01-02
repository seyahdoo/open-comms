// A button that opens a list of actions.

import { useSignal } from '@preact/signals';
import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './icons';
import { goBack, reducedMotion, useLayer } from './nav';
import { phone } from './store';

interface MenuProps {
  label: string;
  icon: Parameters<typeof Icon>[0]['name'];
  children: ComponentChildren;
}

interface SheetProps {
  label: string;
  class?: string;
  onClose: () => void;
  children: ComponentChildren;
}

/** Something small on phones, which comes from the bottom. It is open as long as it is there. */
export function Sheet({ label, class: name = '', onClose, children }: SheetProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => dialog.current!.showModal(), []);
  return (
    <dialog ref={dialog} class={name} aria-label={label} onClose={onClose}>
      {children}
    </dialog>
  );
}

/** The top of a window that is a page on phones, with a button that goes back. */
export function PageTop({ title }: { title: string }) {
  if (!phone.value) return null;
  return (
    <div class="page-top">
      <button type="button" class="icon-button" aria-label="Back" title="Back" onClick={goBack}>
        <Icon name="chevron" />
      </button>
      <h1>{title}</h1>
    </div>
  );
}

/** One page deeper than a window, on phones. */
export function SubPage({ title, onClose, children }: Pick<SheetProps, 'onClose' | 'children'> & { title: string }) {
  return (
    <Sheet label={title} class="page" onClose={onClose}>
      <PageTop title={title} />
      {children}
    </Sheet>
  );
}

/** Closes something on computers with a click outside of `root`, or with Escape. */
function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, close: () => void) {
  // Right away, so that even a quick Escape closes it.
  useLayoutEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);
}

interface PopupProps {
  open: boolean;
  onClose: () => void;
  /** The button that opens it. */
  button: ComponentChildren;
  children: ComponentChildren;
}

/** Something small on computers that grows out of its button, and shrinks back into it. */
export function Popup({ open, onClose, button, children }: PopupProps) {
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  /** Stays true while it shrinks. */
  const [there, setThere] = useState(open);
  if (open && !there) setThere(true);

  useLayer(open, onClose);
  useDismiss(open, root, onClose);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (open) placeAt(el, root.current!);
    if (reducedMotion.matches) return void (open || setThere(false));
    const small = { scale: 0, opacity: 0 };
    const timing: KeyframeAnimationOptions = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'both' };
    const movement = el.animate(open ? [small, { scale: 1, opacity: 1 }] : [{ scale: 1, opacity: 1 }, small], timing);
    movement.onfinish = () => (open ? movement.cancel() : setThere(false));
    return () => movement.cancel();
  }, [open, there]);

  return (
    <div class="popup" ref={root}>
      {button}
      {(open || there) && (
        <div class="popup-box" ref={box} inert={!open}>
          {children}
        </div>
      )}
    </div>
  );
}

/** Puts a popup below its button, or above it if only that has room, inside of what scrolls around it. */
function placeAt(box: HTMLElement, root: HTMLElement) {
  const GAP = 6;
  const from = root.getBoundingClientRect();
  const room = (root.closest('.messages') ?? document.documentElement).getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = box;
  const middle = from.x + from.width / 2;
  const x = Math.max(room.left + GAP, Math.min(middle - width / 2, room.right - GAP - width));
  const above = from.bottom + GAP + height > room.bottom && from.top - GAP - height >= room.top;
  box.style.left = `${x - from.x}px`;
  box.style.top = `${above ? -GAP - height : from.height + GAP}px`;
  // The middle of the button.
  box.style.transformOrigin = `${middle - x}px ${above ? height + GAP + from.height / 2 : -GAP - from.height / 2}px`;
  box.scrollIntoView({ block: 'nearest' });
}

/** The children are buttons. Choosing one closes the menu. */
export function Menu({ label, icon, children }: MenuProps) {
  const open = useSignal(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayer(open.value && !phone.value, () => (open.value = false));
  useLayoutEffect(() => {
    if (open.value && !phone.value) list.current?.scrollIntoView({ block: 'nearest' });
  }, [open.value, phone.value]);
  useDismiss(open.value && !phone.value, root, () => (open.value = false));

  return (
    <div class={`menu ${open.value ? 'open' : ''}`} ref={root}>
      <button
        type="button"
        class="icon-button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open.value}
        onClick={() => (open.value = !open.value)}
      >
        <Icon name={icon} />
      </button>
      {open.value && phone.value && (
        <Sheet label={label} class="menu-list" onClose={() => (open.value = false)}>
          <div onClick={() => (open.value = false)}>{children}</div>
        </Sheet>
      )}
      {open.value && !phone.value && (
        <div class="menu-list" ref={list} onClick={() => (open.value = false)}>
          {children}
        </div>
      )}
    </div>
  );
}
