// What we keep for later: saved messages, reminders and scheduled messages.

import { signal, useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { Later } from './api';
import { ask } from './confirm';
import { plain } from './format';
import { FoundMessage } from './found';
import { Icon } from './icons';
import * as store from './store';

/** The question that is on screen. */
const question = signal<{ title: string; answer: (at: Date | null) => void } | null>(null);

/** Asks for a time in the future. */
export function askTime(title: string): Promise<Date | null> {
  return new Promise((answer) => (question.value = { title, answer }));
}

export async function remind(messageId: string) {
  const at = await askTime('Remind me');
  if (at && (await store.saveForLater(messageId, at))) store.notify(`You will be reminded ${when(at)}`);
}

/** Such as "today at 14:30". */
export function when(at: Date): string {
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = new Date();
  if (at.toDateString() === day.toDateString()) return `today at ${time}`;
  day.setDate(day.getDate() + 1);
  if (at.toDateString() === day.toDateString()) return `tomorrow at ${time}`;
  const date = at.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  return `on ${date} at ${time}`;
}

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);

/** Nine o'clock in the morning, some days from now. */
function morning(days: number): Date {
  const at = new Date();
  at.setDate(at.getDate() + days);
  at.setHours(9, 0, 0, 0);
  return at;
}

function choices(): [string, Date][] {
  const untilMonday = (8 - new Date().getDay()) % 7 || 7;
  return [
    ['In 20 minutes', inMinutes(20)],
    ['In 1 hour', inMinutes(60)],
    ['In 3 hours', inMinutes(180)],
    ['Tomorrow at 9:00', morning(1)],
    ...(untilMonday > 1 ? [['Monday at 9:00', morning(untilMonday)] as [string, Date]] : []),
  ];
}

/** What the input for times understands, which is the local time without a zone. */
export function inputValue(at: Date): string {
  return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Is there once, for everything that needs a time. */
export function TimeDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');
  const asked = question.value;

  useEffect(() => {
    error.value = '';
    if (asked) dialog.current?.showModal();
  }, [asked]);

  function answer(at: Date | null) {
    // First, so that it still has its content while it moves away.
    dialog.current?.close();
    question.value = null;
    asked?.answer(at);
  }

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const at = new Date(String(new FormData(e.currentTarget as HTMLFormElement).get('at')));
    if (at.getTime() > Date.now()) answer(at);
    else error.value = 'That time has passed';
  }

  return (
    // Escape closes it as well.
    <dialog ref={dialog} aria-label={asked?.title} onClose={() => question.value && answer(null)}>
      {asked && (
        <form onSubmit={submit}>
          <h1>{asked.title}</h1>
          <div class="times">
            {choices().map(([label, at]) => (
              <button key={label} type="button" onClick={() => answer(at)}>
                {label}
              </button>
            ))}
          </div>
          <label>
            Another time
            <input name="at" type="datetime-local" defaultValue={inputValue(inMinutes(60))} required />
          </label>
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <button class="primary">Set time</button>
          <button type="button" class="link" onClick={() => answer(null)}>
            Cancel
          </button>
        </form>
      )}
    </dialog>
  );
}

/** Messages that were saved without a time. */
export const savedOnly = () => store.later.value.saved.filter((s) => s.remind_at === null);

/** Reminders and scheduled messages: first what needs us now, then by time. */
export function timed() {
  const { saved, scheduled } = store.later.value;
  return [
    ...saved.flatMap((s) => (s.remind_at === null ? [] : [{ at: s.remind_at, now: s.due, saved: s }])),
    ...scheduled.map((s) => ({ at: s.send_at, now: !!s.failed, scheduled: s })),
  ].sort((a, b) => Number(b.now) - Number(a.now) || a.at - b.at);
}

export function SavedMessages() {
  const saved = savedOnly();
  if (!saved.length) return <p>Save a message with “Save for later” in its menu, and it waits for you here.</p>;
  return (
    <ul class="found">
      {saved.map((s) => (
        <SavedMessage key={s.message.id} saved={s} />
      ))}
    </ul>
  );
}

export function Reminders() {
  const all = timed();
  if (!all.length) return <p>Reminders and messages that you schedule wait for you here.</p>;
  return (
    <ul class="found">
      {all.map((entry) =>
        'saved' in entry ? (
          <SavedMessage key={entry.saved.message.id} saved={entry.saved} />
        ) : (
          <ScheduledMessage key={entry.scheduled.id} message={entry.scheduled} />
        ),
      )}
    </ul>
  );
}

function SavedMessage({ saved: { message, remind_at, due } }: { saved: Later['saved'][number] }) {
  return (
    <li class={`later ${due ? 'due' : ''}`}>
      {remind_at !== null && (
        <small>
          <Icon name="clock" />
          Reminder {when(new Date(remind_at))}
          {due && <b>Now</b>}
        </small>
      )}
      <FoundMessage message={message} place />
      <div class="row">
        <button class="small-key" onClick={() => store.unsave(message.id)}>
          Done
        </button>
        <button class="link" onClick={() => remind(message.id)}>
          {remind_at !== null ? 'Change reminder' : 'Remind me'}
        </button>
      </div>
    </li>
  );
}

function ScheduledMessage({ message: s }: { message: Later['scheduled'][number] }) {
  return (
    <li class="later">
      <small class={s.failed ? 'error' : ''}>
        {store.placeOf(s.channel_id)}
        {s.failed ? ` · Not sent: ${s.failed}` : ` · Will be sent ${when(new Date(s.send_at))}`}
      </small>
      <p class="body">{plain(s.body)}</p>
      <div class="row">
        <button class="small-key" onClick={() => store.reschedule(s.id, new Date())}>
          Send now
        </button>
        <button
          class="link"
          onClick={async () => {
            const at = await askTime('Send later');
            if (at) await store.reschedule(s.id, at);
          }}
        >
          Change time
        </button>
        <button
          class="link error"
          onClick={async () =>
            (await ask('Delete this message without sending it?', 'Delete')) && store.unschedule(s.id)
          }
        >
          Delete
        </button>
      </div>
    </li>
  );
}
