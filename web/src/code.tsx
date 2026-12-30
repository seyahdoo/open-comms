// Several lines of code, coloured by what they mean when their language is known.

import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import type { createLowlight } from 'lowlight';

type Highlighter = ReturnType<typeof createLowlight>;
type Parts = ReturnType<Highlighter['highlight']>['children'];

/** Large, so it is only loaded once there is something to colour. */
const highlighter = signal<Highlighter | null>(null);
let asked = false;

function load() {
  if (asked) return;
  asked = true;
  void import('lowlight').then(
    ({ common, createLowlight }) => (highlighter.value = createLowlight(common)),
    () => (asked = false), // Without colours for now.
  );
}

export function CodeBlock({ text, language }: { text: string; language: string }) {
  const name = language.toLowerCase();
  if (name) load();
  const known = !!name && highlighter.value?.registered(name);
  return <pre>{known ? show(highlighter.value!.highlight(name, text).children) : text}</pre>;
}

function show(parts: Parts): ComponentChildren {
  return parts.map((part, i) => {
    if (part.type === 'text') return part.value;
    if (part.type !== 'element') return null;
    const names = part.properties.className;
    return (
      <span key={i} class={Array.isArray(names) ? names.join(' ') : undefined}>
        {show(part.children as Parts)}
      </span>
    );
  });
}
