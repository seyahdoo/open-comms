// What is hidden until the reader wants to see it.

import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';

/** Once shown, it stays so. `block` is for pictures and other files. */
export function Spoiler({ children, block = false }: { children: ComponentChildren; block?: boolean }) {
  const shown = useSignal(false);
  const Tag = block ? 'div' : 'span';
  if (shown.value) return <Tag class="spoiler shown">{children}</Tag>;
  // What is inside must not react to the click, or be read out or reached with the keyboard.
  return (
    <Tag
      class={`spoiler ${block ? 'block' : ''}`}
      role="button"
      tabIndex={0}
      aria-label="Spoiler"
      title="Show the spoiler"
      onClick={() => (shown.value = true)}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        shown.value = true;
      }}
    >
      {block ? 'Spoiler' : <span inert>{children}</span>}
    </Tag>
  );
}
