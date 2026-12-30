// What people say about themselves: a short status, and when not to disturb them.

import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { api, type Hours, type QuietTimes } from './api';
import { Icon } from './icons';
import { askTime, when } from './later';
import * as store from './store';

/** Next to a name: the emoji of their status, and a moon while they are not to be disturbed. */
export function StatusSigns({ name, text = false }: { name: string; text?: boolean }) {
  const person = store.people.value.get(name);
  if (!person || !(person.status || person.quiet)) return null;
  const { status, quiet } = person;
  return (
    <span class="status">
      {status && (
        <span role="img" aria-label={`Status: ${status.text}`} title={describe(status)}>
          {status.emoji}
        </span>
      )}
      {status && text && (
        <span class="name" aria-hidden="true">
          {status.text}
        </span>
      )}
      {quiet && (
        <span role="img" aria-label="Do not disturb" title="Gets no notifications now">
          <Icon name="moon" />
        </span>
      )}
    </span>
  );
}

function describe(status: { text: string; until: number | null }): string {
  return status.until ? `${status.text} (until ${when(new Date(status.until))})` : status.text;
}

const EMOJI = [...'💬📅🎧🚌🤒🌴🏠🍕📚🎮🎉😴'];

const LASTS: [string, () => Date | null][] = [
  ['Until I clear it', () => null],
  ['For 30 minutes', () => new Date(Date.now() + 30 * 60_000)],
  ['For 1 hour', () => new Date(Date.now() + 60 * 60_000)],
  ['For 4 hours', () => new Date(Date.now() + 4 * 60 * 60_000)],
  ['Today', () => new Date(new Date().setHours(23, 59, 59, 0))],
];

export function StatusChoice() {
  const error = useSignal('');
  const status = store.people.value.get(store.me.value!.name)?.status;

  async function run(work: () => Promise<void>) {
    error.value = '';
    try {
      await work();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const until = LASTS[Number(data.get('lasts'))]![1]();
    void run(() => api.setStatus(String(data.get('emoji')), String(data.get('text')), until));
  }

  return (
    // Starts anew when the status changes, perhaps on another device.
    <form onSubmit={submit} key={status ? `${status.emoji} ${status.text}` : ''}>
      <h2>Status</h2>
      <div class="inline-form">
        <select name="emoji" aria-label="Emoji" defaultValue={status?.emoji}>
          {EMOJI.map((emoji) => (
            <option key={emoji} value={emoji} selected={emoji === status?.emoji}>
              {emoji}
            </option>
          ))}
        </select>
        <input
          name="text"
          aria-label="Status"
          placeholder="What are you up to?"
          autocomplete="off"
          maxLength={80}
          defaultValue={status?.text}
          required
        />
      </div>
      <select name="lasts" aria-label="How long">
        {LASTS.map(([label], i) => (
          <option key={label} value={i}>
            {label}
          </option>
        ))}
      </select>
      {status?.until && <small>Goes away {when(new Date(status.until))}</small>}
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
      <button class="primary">Set status</button>
      {status && (
        <button type="button" class="link" onClick={() => run(api.clearStatus)}>
          Clear status
        </button>
      )}
    </form>
  );
}

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const clock = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0')).join(':');

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(':');
  return Number(hours) * 60 + Number(minutes);
}

export function QuietChoice() {
  const times = useSignal<QuietTimes | null>(null);
  const error = useSignal('');

  async function load() {
    try {
      times.value = await api.quiet();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  // Again when it starts or ends, or is changed on another device.
  const now = store.people.value.get(store.me.value!.name)?.quiet;
  useEffect(() => void load(), [now]);

  async function change(next: Partial<QuietTimes>) {
    error.value = '';
    try {
      await api.setQuiet({ ...times.value!, ...next });
    } catch (e) {
      error.value = (e as Error).message;
      return;
    }
    await load();
  }

  async function pause() {
    const at = await askTime('Pause notifications until');
    if (at) await change({ until: at.getTime() });
  }

  function saveHours(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const time = (name: string) => minutesOf(String(data.get(name)));
    void change({ hours: { from: time('from'), to: time('to'), zone: zone() } });
  }

  if (!times.value) return null;
  const { until, hours } = times.value;
  return (
    <section class="quiet-choice">
      <h2>Do not disturb</h2>
      <p>
        <small>
          Your devices get no notifications then, and others see a moon next to your name. Reminders you
          set still arrive.
        </small>
      </p>
      {until ? (
        <p>
          Paused until {when(new Date(until))}{' '}
          <button class="link" onClick={() => change({ until: null })}>
            Resume
          </button>
        </p>
      ) : (
        <button class="link" onClick={pause}>
          Pause notifications…
        </button>
      )}
      <form onSubmit={saveHours} key={hours ? `${hours.from}-${hours.to}` : ''}>
        <div class="hours">
          <label>
            Every day from
            <input name="from" type="time" defaultValue={clock(hours?.from ?? 22 * 60)} required />
          </label>
          <label>
            to
            <input name="to" type="time" defaultValue={clock(hours?.to ?? 8 * 60)} required />
          </label>
        </div>
        {hours && hours.zone !== zone() && <small>In the time of {placeName(hours)}</small>}
        <div class="row">
          <button class="link">{hours ? 'Change hours' : 'Turn on hours'}</button>
          {hours && (
            <button type="button" class="link" onClick={() => change({ hours: null })}>
              Turn off hours
            </button>
          )}
        </div>
      </form>
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
    </section>
  );
}

const placeName = (hours: Hours) => hours.zone.split('/').pop()!.replaceAll('_', ' ');
