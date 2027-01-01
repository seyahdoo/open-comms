// Asking a question with answers to choose from, and voting.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Message, type NewMessage, type Poll } from './api';
import { ask } from './confirm';
import { Icon } from './icons';
import { when } from './later';
import * as store from './store';

const MAX_OPTIONS = 10;
const HOUR = 60 * 60 * 1000;

const ENDS: [string, number][] = [
  ['When I end it', 0],
  ['In 1 hour', HOUR],
  ['In 1 day', 24 * HOUR],
  ['In 3 days', 72 * HOUR],
  ['In 1 week', 168 * HOUR],
];

export function PollButton({ onPost }: { onPost: (input: NewMessage) => Promise<boolean> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const question = useSignal('');
  const options = useSignal(['', '']);
  const multiple = useSignal(false);
  const lasts = useSignal(0);
  const busy = useSignal(false);

  function setOption(n: number, text: string) {
    const next = options.value.map((o, i) => (i === n ? text : o));
    // There is always room for one more.
    if (next.every((o) => o.trim()) && next.length < MAX_OPTIONS) next.push('');
    options.value = next;
  }

  async function submit() {
    busy.value = true;
    const sent = await onPost({
      body: question.value,
      poll: {
        options: options.value.filter((o) => o.trim()),
        multiple: multiple.value,
        closes_at: lasts.value ? Date.now() + lasts.value : null,
      },
    });
    busy.value = false;
    if (!sent) return;
    question.value = '';
    options.value = ['', ''];
    multiple.value = false;
    lasts.value = 0;
    dialog.current?.close();
  }

  return (
    <>
      <button
        type="button"
        class="icon-button"
        aria-label="Poll"
        title="Start a poll"
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="poll" />
      </button>
      {/* Not a form, because it is inside the one for messages. */}
      <dialog ref={dialog} aria-label="Poll" class="form-dialog">
        <div class="forms">
          <h1>Start a poll</h1>
          <label>
            Question
            <input
              autocomplete="off"
              maxLength={300}
              value={question.value}
              onInput={(e) => (question.value = e.currentTarget.value)}
              onKeyDown={noSubmit}
            />
          </label>
          <div class="poll-options" role="group" aria-label="Answers">
            {options.value.map((option, n) => (
              <input
                key={n}
                aria-label={`Answer ${n + 1}`}
                placeholder={`Answer ${n + 1}`}
                autocomplete="off"
                maxLength={100}
                value={option}
                onInput={(e) => setOption(n, e.currentTarget.value)}
                onKeyDown={noSubmit}
              />
            ))}
          </div>
          <label class="choice">
            <input
              type="checkbox"
              checked={multiple.value}
              onChange={(e) => (multiple.value = e.currentTarget.checked)}
            />
            People can choose several answers
          </label>
          <label>
            Ends
            <select value={lasts.value} onChange={(e) => (lasts.value = Number(e.currentTarget.value))}>
              {ENDS.map(([label, time]) => (
                <option key={time} value={time}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" class="primary" disabled={busy.value} onClick={submit}>
            Start poll
          </button>
          <button type="button" class="link" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </div>
      </dialog>
    </>
  );
}

/** Enter would send the message that is being written. */
export function noSubmit(e: KeyboardEvent) {
  if (e.key === 'Enter') e.preventDefault();
}

export function PollView({ message, poll, canVote }: { message: Message; poll: Poll; canVote: boolean }) {
  const names = useSignal(false);
  /** Changes when the poll ends, to show it then. */
  const now = useSignal(Date.now());
  const own = store.me.value?.id ?? '';
  const called = (id: string) => store.calledAt(message.channel_id, id, store.nameOf(id));
  const ended = poll.closes_at !== null && poll.closes_at <= now.value;
  const chosen = poll.options.flatMap((o, n) => (o.user_ids.includes(own) ? [n] : []));
  const voters = new Set(poll.options.flatMap((o) => o.user_ids)).size;
  const open = canVote && !ended;

  useEffect(() => {
    now.value = Date.now();
    const left = (poll.closes_at ?? 0) - Date.now();
    // Browsers cannot wait longer than 24 days.
    if (left <= 0 || left > 24 * 24 * HOUR) return;
    const timer = setTimeout(() => (now.value = Date.now()), left + 50);
    return () => clearTimeout(timer);
  }, [poll.closes_at]);

  function choose(n: number) {
    const others = poll.multiple ? chosen.filter((c) => c !== n) : [];
    const next = chosen.includes(n) ? others : [...others, n];
    void store.attempt(() => api.vote(message.id, next));
  }

  return (
    <div class="poll" role="group" aria-label="Poll">
      {poll.options.map((option, n) => {
        const count = option.user_ids.length;
        const share = voters ? Math.round((100 * count) / voters) : 0;
        return (
          <div key={n}>
            <button
              class="poll-option"
              aria-pressed={chosen.includes(n)}
              aria-label={`${option.text}: ${count} ${count === 1 ? 'vote' : 'votes'}`}
              disabled={!open}
              style={{ '--share': `${share}%` }}
              onClick={() => choose(n)}
            >
              <span class={`mark ${poll.multiple ? 'square' : ''}`}>
                {chosen.includes(n) && <Icon name="check" />}
              </span>
              <span class="text">{option.text}</span>
              <span class="count">{voters > 0 && `${count} · ${share}%`}</span>
            </button>
            {names.value && count > 0 && (
              <small class="voters">{option.user_ids.map(called).join(', ')}</small>
            )}
          </div>
        );
      })}
      <div class="poll-end">
        <small>
          {voters} {voters === 1 ? 'person' : 'people'} voted
          {poll.multiple && open && ' · Choose as many as you like'}
          {ended && ' · Ended'}
          {!ended && poll.closes_at !== null && ` · Ends ${when(new Date(poll.closes_at))}`}
        </small>
        {voters > 0 && (
          <button class="link" aria-expanded={names.value} onClick={() => (names.value = !names.value)}>
            {names.value ? 'Hide names' : 'Show names'}
          </button>
        )}
        {open && message.author_id === own && (
          <button
            class="link"
            onClick={async () =>
              (await ask('End this poll now? Nobody can vote any more.', 'End poll')) &&
              store.attempt(() => api.endPoll(message.id))
            }
          >
            End poll
          </button>
        )}
      </div>
    </div>
  );
}
