// What a guild has planned: who is coming, and reminders before it starts.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Every, type Guild, type GuildEvent, type Repeat } from './api';
import { ask } from './confirm';
import { Icon } from './icons';
import { PageTop, SubPage } from './menu';
import { inputValue, when } from './later';
import * as store from './store';

/** Minutes before the start. */
const REMINDERS: [number | null, string][] = [
  [null, 'No reminder'],
  [0, 'Remind me at the start'],
  [15, 'Remind me 15 minutes before'],
  [60, 'Remind me 1 hour before'],
  [24 * 60, 'Remind me 1 day before'],
];
const USUAL_REMINDER = 15;

const EVERY: [Every, string][] = [
  ['day', 'Every day'],
  ['weekday', 'From Monday to Friday'],
  ['week', 'Every week'],
  ['two_weeks', 'Every 2 weeks'],
  ['month', 'Every month'],
];

function describe({ every, until }: Repeat): string {
  const often = EVERY.find(([e]) => e === every)?.[1] ?? '';
  if (!until) return often;
  return `${often} until ${new Date(until).toLocaleDateString([], { dateStyle: 'medium' })}`;
}

/** On top of the channels. */
export function EventsButton({ guild }: { guild: Guild }) {
  const dialog = useRef<HTMLDialogElement>(null);
  /** The event that is being changed, or `new`. */
  const editing = useSignal<GuildEvent | 'new' | null>(null);
  const events = store.events.value.filter((e) => e.guild_id === guild.id);
  const mayPlan = store.allows(guild, store.me.value?.id, 'write');
  if (!events.length && !mayPlan) return null;
  const close = () => dialog.current?.close();
  const title = editing.value === null ? 'Events' : editing.value === 'new' ? 'New event' : 'Change event';
  const form = editing.value !== null && (
    <EventForm
      key={editing.value === 'new' ? 'new' : editing.value.id}
      guild={guild}
      event={editing.value === 'new' ? null : editing.value}
      onDone={() => (editing.value = null)}
    />
  );

  return (
    <>
      <button
        class="channel events-button"
        aria-label={`Events: ${events.length}`}
        onClick={() => {
          editing.value = null;
          dialog.current?.showModal();
        }}
      >
        <Icon name="calendar" />
        <span class="name">Events</span>
        {events.length > 0 && <small>{events.length}</small>}
      </button>
      <dialog class="wide page" ref={dialog} aria-label="Events">
        <PageTop title="Events" />
        {store.phone.value && editing.value !== null && (
          <SubPage title={title} onClose={() => (editing.value = null)}>
            {form}
          </SubPage>
        )}
        <div class="forms">
          <h1>{title}</h1>
          {editing.value !== null && !store.phone.value ? (
            form
          ) : (
            <>
              {events.length > 0 ? (
                <ul class="events">
                  {events.map((e) => (
                    <EventView
                      key={e.id}
                      guild={guild}
                      event={e}
                      onEdit={() => (editing.value = e)}
                      onLeave={close}
                    />
                  ))}
                </ul>
              ) : (
                <p>Nothing is planned.</p>
              )}
              {mayPlan && (
                <button class="primary" onClick={() => (editing.value = 'new')}>
                  New event
                </button>
              )}
              <button class="link close" onClick={close}>
                Close
              </button>
            </>
          )}
        </div>
      </dialog>
    </>
  );
}

interface ViewProps {
  guild: Guild;
  event: GuildEvent;
  onEdit: () => void;
  /** Runs before a channel is opened. */
  onLeave: () => void;
}

function EventView({ guild, event, onEdit, onLeave }: ViewProps) {
  const own = store.me.value?.id ?? '';
  const going = event.going.includes(own);
  const timedOut = !!store.timedOut(guild, own);
  const changes = !timedOut && (event.created_by === own || store.allows(guild, own, 'manage_guild'));
  const channel = store.channels.value.find((c) => c.id === event.channel_id);
  const start = new Date(event.starts_at);
  const running = event.starts_at <= Date.now();
  const end = event.ends_at === null ? '' : `, ${endOf(start, new Date(event.ends_at))}`;

  async function cancel() {
    const all = event.repeat ? ' It does not take place again. To leave out only the next time, use “Skip once”.' : '';
    if (!(await ask(`Cancel ${event.title}? Everyone who is coming is told.${all}`, 'Cancel event'))) return;
    void store.attempt(() => api.cancelEvent(event.id));
  }

  async function skip() {
    const next = when(start).replace(/^on /, '');
    if (!(await ask(`Leave out ${event.title} ${next}? Everyone who is coming is told.`, 'Skip once'))) return;
    void store.attempt(() => api.skipEvent(event.id));
  }

  return (
    <li aria-label={event.title}>
      <small class={running ? 'running' : ''}>
        <Icon name="clock" />
        {running ? 'Now, since ' : ''}
        {when(start).replace(/^on /, '')}
        {end}
      </small>
      <strong>{event.title}</strong>
      {event.repeat && (
        <small>
          <Icon name="repeat" />
          {describe(event.repeat)}
        </small>
      )}
      {channel && (
        <button
          class="link"
          onClick={() => {
            onLeave();
            void store.select(channel.id);
          }}
        >
          <Icon name="speaker" />
          {channel.name}
        </button>
      )}
      {event.place && <span>{event.place}</span>}
      {event.about && <p>{event.about}</p>}
      <small>
        {event.going.length ? `Coming: ${event.going.map((id) => store.calledIn(guild, id, store.nameOf(id))).join(', ')}` : 'Nobody has said yet that they are coming'}
      </small>
      <div class="row">
        <button
          class={going ? 'coming' : 'primary'}
          aria-pressed={going}
          disabled={timedOut && !going}
          onClick={() =>
            store.attempt(() => (going ? api.stayAway(event.id) : api.goToEvent(event.id, USUAL_REMINDER)))
          }
        >
          {going && <Icon name="check" />}
          I’m coming
        </button>
        {going && !running && (
          <select
            aria-label="Reminder"
            value={String(event.remind)}
            onChange={(e) => {
              const { value } = e.currentTarget;
              void store.attempt(() => api.goToEvent(event.id, value === 'null' ? null : Number(value)));
            }}
          >
            {REMINDERS.map(([minutes, label]) => (
              <option key={label} value={String(minutes)}>
                {label}
              </option>
            ))}
          </select>
        )}
        {changes && (
          <>
            <button class="link" onClick={onEdit}>
              Change
            </button>
            {event.repeat && (
              <button class="link" onClick={skip}>
                Skip once
              </button>
            )}
            <button class="link error" onClick={cancel}>
              Cancel event
            </button>
          </>
        )}
      </div>
    </li>
  );
}

function endOf(start: Date, end: Date): string {
  const time = end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return start.toDateString() === end.toDateString() ? `until ${time}` : `until ${when(end).replace(/^on /, '')}`;
}

/** Eight o'clock in the evening, tomorrow. */
function tomorrow(): Date {
  const at = new Date();
  at.setDate(at.getDate() + 1);
  at.setHours(20, 0, 0, 0);
  return at;
}

function EventForm({ guild, event, onDone }: { guild: Guild; event: GuildEvent | null; onDone: () => void }) {
  const error = useSignal('');
  const busy = useSignal(false);
  const channelId = useSignal(event?.channel_id ?? '');
  const every = useSignal<Every | ''>(event?.repeat?.every ?? '');
  const calls = store.channels.value.filter(
    (c) => c.guild_id === guild.id && c.kind === 'voice' && (!c.archived || c.id === channelId.value),
  );

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const text = (name: string) => String(data.get(name) ?? '');
    const change = {
      title: text('title'),
      about: text('about').replaceAll('\r\n', '\n'),
      place: text('place'),
      channel_id: channelId.value || null,
      starts_at: new Date(text('start')).getTime(),
      ends_at: text('end') ? new Date(text('end')).getTime() : null,
      repeat: every.value
        ? {
            every: every.value,
            // The whole of the last day counts.
            until: text('until') ? new Date(`${text('until')}T23:59:59`).getTime() : null,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }
        : null,
    };
    busy.value = true;
    error.value = '';
    try {
      if (event) await api.updateEvent(event.id, change);
      else await api.createEvent(guild.id, change);
      onDone();
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  return (
    <form class="event-form" onSubmit={submit}>
      <label>
        Title
        <input name="title" autocomplete="off" maxLength={100} defaultValue={event?.title} required />
      </label>
      <label>
        Start
        <input
          name="start"
          type="datetime-local"
          defaultValue={inputValue(event ? new Date(event.starts_at) : tomorrow())}
          required
        />
      </label>
      <label>
        End <small>Can be left empty</small>
        <input
          name="end"
          type="datetime-local"
          defaultValue={event?.ends_at ? inputValue(new Date(event.ends_at)) : ''}
        />
      </label>
      <label>
        Repeat
        <select value={every.value} onChange={(e) => (every.value = e.currentTarget.value as Every | '')}>
          <option value="">Never</option>
          {EVERY.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {every.value && <small>Whoever says that they are coming is coming every time.</small>}
      </label>
      {every.value && (
        <label>
          Last day <small>Can be left empty</small>
          <input
            name="until"
            type="date"
            defaultValue={event?.repeat?.until ? inputValue(new Date(event.repeat.until)).slice(0, 10) : ''}
          />
        </label>
      )}
      <label>
        Where
        <select value={channelId.value} onChange={(e) => (channelId.value = e.currentTarget.value)}>
          <option value="">Somewhere else</option>
          {calls.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {!channelId.value && (
        <label>
          Place
          <input
            name="place"
            autocomplete="off"
            maxLength={100}
            placeholder="An address or a link (optional)"
            defaultValue={event?.place}
          />
        </label>
      )}
      <label>
        Description
        <textarea name="about" rows={3} maxLength={1000} defaultValue={event?.about} />
      </label>
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
      <button class="primary" disabled={busy.value}>
        {event ? 'Save' : 'Plan event'}
      </button>
      <button type="button" class="link close" onClick={onDone}>
        Back
      </button>
    </form>
  );
}
