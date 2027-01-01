// A button that opens a list of actions.

import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { Icon } from './icons';
import { goBack, useLayer } from './nav';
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

/** The children are buttons. Choosing one closes the menu. */
export function Menu({ label, icon, children }: MenuProps) {
  const open = useSignal(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayer(open.value && !phone.value, () => (open.value = false));

  // Right away, so that even a quick Escape closes it.
  useLayoutEffect(() => {
    if (!open.value || phone.value) return;
    list.current?.scrollIntoView({ block: 'nearest' });
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) open.value = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') open.value = false;
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open.value, phone.value]);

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
