// A button that opens a list of actions.

import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { Icon } from './icons';
import { useLayer } from './nav';

interface MenuProps {
  label: string;
  icon: Parameters<typeof Icon>[0]['name'];
  children: ComponentChildren;
}

/** The children are buttons. Choosing one closes the menu. */
export function Menu({ label, icon, children }: MenuProps) {
  const open = useSignal(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayer(open.value, () => (open.value = false));

  // Right away, so that even a quick Escape closes it.
  useLayoutEffect(() => {
    if (!open.value) return;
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
  }, [open.value]);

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
      {open.value && (
        <div class="menu-list" ref={list} onClick={() => (open.value = false)}>
          {children}
        </div>
      )}
    </div>
  );
}
