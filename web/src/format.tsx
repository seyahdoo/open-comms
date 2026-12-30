// The formatting of messages: a small part of Markdown, and links.

import type { ComponentChildren } from 'preact';
import type { CustomEmoji, Message } from './api';
import { CodeBlock } from './code';
import { EmojiPicture } from './emoji';
import { Spoiler } from './spoiler';
import * as store from './store';

type Style = 'strong' | 'em' | 's' | 'spoiler';

export type Inline =
  | string
  | { kind: 'code' | 'link' | 'mention'; text: string }
  | { kind: 'emoji'; text: string; id: string }
  | { kind: Style; children: Inline[] };

type Block =
  | { kind: 'text'; lines: string[] }
  | { kind: 'code'; text: string; language: string }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; start: number | null; items: string[] };

/** Marks count only next to a word, so `2 * 3 * 4` and `snake_case_name` stay as they are. */
const INLINE = new RegExp(
  [
    /(?<![\p{Alphabetic}\p{N}])(?<at>@)(?=\S)/u,
    // Only the first colon, because the second one may belong to the next emoji.
    /:(?=(?<emoji>[A-Za-z0-9_-]{2,32}):)/,
    /(?<!`)(?<ticks>`{1,3})(?!`)(?<code>.+?)(?<!`)\k<ticks>(?!`)/,
    /(?<link>https?:\/\/[^\s<>"]*[^\s<>".,:;!?)\]}'*~])/,
    /\*\*(?=\S)(?<strong>.+?)(?<=\S)\*\*(?!\*)/,
    /\|\|(?=\S)(?<spoiler>.+?)(?<=\S)\|\|/,
    /~~(?=\S)(?<s>.+?)(?<=\S)~~/,
    /(?<![\p{L}\p{N}*])\*(?=[^\s*])(?<star>[^\n]*?[^\s*])\*(?![\p{L}\p{N}*])/u,
    /(?<![\p{L}\p{N}_])_(?=[^\s_])(?<low>[^\n]*?[^\s_])_(?![\p{L}\p{N}_])/u,
  ]
    .map((r) => r.source)
    .join('|'),
  'gsu',
);

/** Nobody needs more, and without a limit a message could be built to stall the app. */
const MAX_DEPTH = 4;

/** The longest of these names with which a text starts, as it is written there. */
function nameAt(text: string, names: Names): string | undefined {
  const found = [...names.keys()].filter((name) => {
    const start = text.slice(0, name.length);
    return start.toLowerCase() === name && !/^[\p{L}\p{N}]/u.test(text.slice(name.length));
  });
  const longest = found.sort((a, b) => b.length - a.length)[0];
  return longest && text.slice(0, longest.length);
}

type Names = ReadonlyMap<string, boolean>;

/** What stands for something else in a message. All other names stay plain text. */
interface Known {
  /** Who is mentioned, in lowercase, and whether that includes us. */
  names: Names;
  /** What to show instead of a name, in lowercase. */
  nicknames?: ReadonlyMap<string, string>;
  /** The ids of guild emoji by their names. */
  emoji: ReadonlyMap<string, string>;
}
const NOTHING: Known = { names: new Map(), emoji: new Map() };

export const emojiByName = (list: CustomEmoji[]) => new Map(list.map((e) => [e.name, e.id]));

export function parseInline(text: string, known: Known = NOTHING, depth = 0): Inline[] {
  if (depth === MAX_DEPTH) return [text];
  const parts: Inline[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    // Names of groups can have signs in them that mean something elsewhere.
    if (match.index < end) continue;
    const { at, emoji, code, link, strong, s, spoiler, star, low } = match.groups!;
    if (at !== undefined) {
      const name = nameAt(text.slice(match.index + 1), known.names);
      if (!name) continue;
      if (match.index > end) parts.push(text.slice(end, match.index));
      end = match.index + 1 + name.length;
      parts.push({ kind: 'mention', text: name });
      continue;
    }
    if (emoji !== undefined) {
      const name = emoji.toLowerCase();
      const id = known.emoji.get(name);
      if (!id) continue;
      if (match.index > end) parts.push(text.slice(end, match.index));
      end = match.index + name.length + 2;
      parts.push({ kind: 'emoji', text: name, id });
      continue;
    }
    if (match.index > end) parts.push(text.slice(end, match.index));
    end = match.index + match[0].length;
    const styled = (kind: Style, inner: string) =>
      parts.push({ kind, children: parseInline(inner, known, depth + 1) });
    if (code !== undefined) parts.push({ kind: 'code', text: code });
    else if (link !== undefined) parts.push({ kind: 'link', text: link });
    else if (strong !== undefined) styled('strong', strong);
    else if (s !== undefined) styled('s', s);
    else if (spoiler !== undefined) styled('spoiler', spoiler);
    else styled('em', (star ?? low)!);
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

const FENCE = /^```([\w+#.-]*)$/;
const QUOTE = /^> ?/;
const ITEM = /^\s*(?:[-*•]|(\d{1,9})[.)])\s+(?=\S)/;

function parse(body: string, quoted = false): Block[] {
  const lines = body.split('\n');
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const last = blocks.at(-1);
    const fence = FENCE.exec(line);
    if (fence) {
      const end = lines.findIndex((l, n) => n > i && l.trimEnd() === '```');
      if (end > 0) {
        blocks.push({ kind: 'code', text: lines.slice(i + 1, end).join('\n'), language: fence[1]! });
        i = end + 1;
        continue;
      }
    }
    if (QUOTE.test(line) && !quoted) {
      let end = i;
      while (end < lines.length && QUOTE.test(lines[end]!)) end++;
      const inside = lines.slice(i, end).map((l) => l.replace(QUOTE, ''));
      blocks.push({ kind: 'quote', blocks: parse(inside.join('\n'), true) });
      i = end;
      continue;
    }
    i++;
    const item = ITEM.exec(line);
    if (item) {
      const start = item[1] === undefined ? null : Number(item[1]);
      const text = line.slice(item[0].length);
      if (last?.kind === 'list' && (last.start === null) === (start === null)) last.items.push(text);
      else blocks.push({ kind: 'list', start, items: [text] });
    } else if (last?.kind === 'text') last.lines.push(line);
    else blocks.push({ kind: 'text', lines: [line] });
  }
  return blocks;
}

/** A message as people see it. */
export function Formatted({ message }: { message: Message }) {
  // Everyone else is shown the way that the author wrote them.
  const nicknames = new Map(
    message.mentions.flatMap((m) => {
      const called = store.calledAt(message.channel_id, m.id, m.name);
      return called === m.name ? [] : [[m.name.toLowerCase(), called] as const];
    }),
  );
  const own = store.me.value?.id;
  const names = new Map([
    ...message.groups.map((g) => {
      // Not who was in it at that time, because that is only known for all groups together.
      const home = store.guilds.value.flatMap((h) => h.groups).find((h) => h.id === g.id);
      const ours = message.in_groups.includes(own ?? '') && home?.member_ids.includes(own ?? '');
      return [g.name.toLowerCase(), !!ours] as const;
    }),
    ...message.mentions.map((m) => [m.name.toLowerCase(), m.id === own] as const),
  ]);
  if (message.everyone) names.set('everyone', true);
  return <FormattedText body={message.body} known={{ names, nicknames, emoji: emojiByName(message.emoji) }} />;
}

export function FormattedText({ body, known }: { body: string; known: Known }) {
  return <div class="body">{showBlocks(parse(body), known)}</div>;
}

function showBlocks(blocks: Block[], known: Known): ComponentChildren {
  const inline = (text: string) => showInline(parseInline(text, known), known);
  return blocks.map((block, i) => {
    switch (block.kind) {
      case 'text':
        return <p key={i}>{inline(block.lines.join('\n'))}</p>;
      case 'code':
        return <CodeBlock key={i} text={block.text} language={block.language} />;
      case 'quote':
        return <blockquote key={i}>{showBlocks(block.blocks, known)}</blockquote>;
      case 'list': {
        const items = block.items.map((item, n) => <li key={n}>{inline(item)}</li>);
        return block.start === null ? (
          <ul key={i}>{items}</ul>
        ) : (
          <ol key={i} start={block.start}>
            {items}
          </ol>
        );
      }
    }
  });
}

function showInline(parts: Inline[], known: Known): ComponentChildren {
  return parts.map((part, i) => {
    if (typeof part === 'string') return part;
    switch (part.kind) {
      case 'code':
        return <code key={i}>{part.text}</code>;
      case 'emoji':
        return <EmojiPicture key={i} emoji={{ id: part.id, name: part.text }} />;
      case 'mention': {
        const name = part.text.toLowerCase();
        return (
          <span key={i} class={`mention ${known.names.get(name) ? 'own' : ''}`} title={part.text}>
            @{known.nicknames?.get(name) ?? part.text}
          </span>
        );
      }
      case 'link': {
        const message = store.linkedMessage(part.text);
        if (message) {
          return (
            <a
              key={i}
              href={part.text}
              onClick={(e) => {
                // With these, the browser opens it in another tab or window.
                if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                e.preventDefault();
                void store.followLink(message);
              }}
            >
              Link to a message
            </a>
          );
        }
        return (
          <a key={i} href={part.text} target="_blank" rel="noopener noreferrer">
            {part.text}
          </a>
        );
      }
      case 'spoiler':
        return <Spoiler key={i}>{showInline(part.children, known)}</Spoiler>;
      default: {
        const Tag = part.kind;
        return <Tag key={i}>{showInline(part.children, known)}</Tag>;
      }
    }
  });
}

/** A message without its marks, for places that show only text. */
export function plain(body: string): string {
  return parse(body).map(plainBlock).join('\n');
}

function plainBlock(block: Block): string {
  switch (block.kind) {
    case 'text':
      return plainInline(parseInline(block.lines.join('\n')));
    case 'code':
      return block.text;
    case 'quote':
      return block.blocks.map(plainBlock).join('\n');
    case 'list':
      return block.items
        .map((item, i) => {
          const sign = block.start === null ? '•' : `${block.start + i}.`;
          return `${sign} ${plainInline(parseInline(item))}`;
        })
        .join('\n');
  }
}

function plainInline(parts: Inline[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part.kind === 'emoji') return `:${part.text}:`;
      if (part.kind === 'spoiler') return '[spoiler]';
      return 'text' in part ? part.text : plainInline(part.children);
    })
    .join('');
}

// Writing

type Mark = '**' | '_' | '~~' | '||' | '`';
type Prefix = '> ' | '- ';

const BUTTONS: [string, string, Mark | Prefix][] = [
  ['Bold', 'B', '**'],
  ['Italic', 'I', '_'],
  ['Strikethrough', 'S', '~~'],
  ['Spoiler', '▒', '||'],
  ['Code', '</>', '`'],
  ['Quote', '❝', '> '],
  ['List', '•', '- '],
];

/** The marks to choose from, for whoever does not know them. */
export function FormatBar({ input }: { input: { current: HTMLTextAreaElement | null } }) {
  return (
    <div class="format-bar" role="toolbar" aria-label="Formatting">
      {BUTTONS.map(([name, sign, mark]) => (
        <button
          key={name}
          type="button"
          class={`icon-button ${name.toLowerCase()}`}
          aria-label={name}
          title={name}
          // The input keeps its focus, and with it the keyboard on phones.
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => applyMark(input.current!, mark)}
        >
          {sign}
        </button>
      ))}
    </div>
  );
}

/** Ctrl+B and Ctrl+I, or with the Command key. Returns whether it was one of them. */
export function formatKey(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  const mark = { b: '**', i: '_' }[e.key.toLowerCase()] as Mark | undefined;
  if (!mark) return false;
  applyMark(e.currentTarget as HTMLTextAreaElement, mark);
  return true;
}

function applyMark(input: HTMLTextAreaElement, mark: Mark | Prefix) {
  input.focus();
  const { value } = input;
  let [start, end] = [input.selectionStart, input.selectionEnd];
  if (mark === '> ' || mark === '- ') {
    start = value.lastIndexOf('\n', start - 1) + 1;
    const lines = value.slice(start, end).split('\n');
    const on = lines.every((line) => line.startsWith(mark));
    replace(input, start, end, lines.map((l) => (on ? l.slice(mark.length) : mark + l)).join('\n'));
    return;
  }
  // Marks around spaces would not count.
  while (start < end && /\s/.test(value[start]!)) start++;
  while (start < end && /\s/.test(value[end - 1]!)) end--;
  const n = mark.length;
  if (value.slice(start - n, start) === mark && value.slice(end, end + n) === mark) {
    replace(input, start - n, end + n, value.slice(start, end));
    input.setSelectionRange(start - n, end - n);
    return;
  }
  replace(input, start, end, mark + value.slice(start, end) + mark);
  input.setSelectionRange(start + n, end + n);
}

/** Old, but the only way that keeps "undo" working. */
export function replace(input: HTMLTextAreaElement, start: number, end: number, text: string) {
  input.setSelectionRange(start, end);
  document.execCommand(text ? 'insertText' : 'delete', false, text);
}
