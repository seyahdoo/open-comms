// The channels of a guild in the sidebar, under the sections that the guild sorts them into.

import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { api, type Channel, type Guild, type GuildChannelKind, type Participant } from './api';
import { EventsButton } from './calendar';
import { ChannelIcon } from './channel';
import { ask } from './confirm';
import { ChannelEntry, dragsChannel, dropSection, Occupant } from './drag';
import { Icon } from './icons';
import { NewsCount } from './mention';
import { Avatar } from './profile';
import * as store from './store';

const FOLDED = 'folded';
/** What is folded on this device. Holds ids of sections, and `archive:` with the id of a guild. */
const folded = signal<ReadonlySet<string>>(new Set(JSON.parse(localStorage.getItem(FOLDED) ?? '[]')));

function setFolded(id: string, on: boolean) {
  const next = new Set(folded.value);
  if (on) next.add(id);
  else next.delete(id);
  folded.value = next;
  localStorage.setItem(FOLDED, JSON.stringify([...next]));
}

export function GuildChannels({ guild }: { guild: Guild }) {
  const all = store.inOrder(guild);
  const open = all.filter((c) => !c.archived);
  const loose = open.filter((c) => !store.sectionOf(guild, c));
  const archived = all.filter((c) => c.archived);
  // Empty sections only show while a channel can be dropped there.
  const showEmpty = dragsChannel();
  return (
    <>
      <EventsButton guild={guild} />
      {loose.length > 0 && <Entries channels={loose} section="" />}
      {!loose.length && showEmpty && <Empty id="" title="No section" />}
      {guild.sections.map((section) => {
        const own = open.filter((c) => store.sectionOf(guild, c) === section);
        if (own.length) return <Foldable key={section.id} id={section.id} title={section.name} channels={own} />;
        return showEmpty && <Empty key={section.id} id={section.id} title={section.name} />;
      })}
      {archived.length > 0 && <Archive guild={guild.id} channels={archived} />}
    </>
  );
}

/** Folded, it still shows the open channel and those with something new. */
const staysVisible = (channel: Channel) =>
  channel.id === store.selectedId.value ||
  store.unread.value.has(channel.id) ||
  !!store.rooms.value.get(channel.id)?.length;

function Foldable({ id, title, channels }: { id: string; title: string; channels: Channel[] }) {
  const closed = folded.value.has(id);
  return (
    <Fold title={title} closed={closed} onToggle={() => setFolded(id, !closed)} section={id}>
      <Entries channels={closed ? channels.filter(staysVisible) : channels} />
    </Fold>
  );
}

/** A section without channels, to drop one into. */
function Empty({ id, title }: { id: string; title: string }) {
  return (
    <section {...dropSection(id, true)}>
      <h2>{title}</h2>
    </section>
  );
}

/** Folded at first, unlike sections, so what is remembered is that it is not. */
function Archive({ guild, channels }: { guild: string; channels: Channel[] }) {
  const id = `archive:${guild}`;
  const closed = !folded.value.has(id);
  return (
    <Fold title="Archived" closed={closed} onToggle={() => setFolded(id, closed)}>
      <Entries channels={closed ? channels.filter(staysVisible) : channels} />
    </Fold>
  );
}

function Fold(props: {
  title: string;
  closed: boolean;
  onToggle: () => void;
  /** For those that channels can be dropped into. */
  section?: string;
  children: ComponentChildren;
}) {
  const { title, closed, onToggle, section, children } = props;
  return (
    <section aria-label={title} {...(section !== undefined && dropSection(section, closed))}>
      <h2>
        <button class="fold" aria-expanded={!closed} onClick={onToggle}>
          <Icon name="chevron" />
          <span class="name">{title}</span>
        </button>
      </h2>
      {children}
    </section>
  );
}

/** The `section` is for lists without a heading, which are not in a `Fold`. */
function Entries({ channels, section }: { channels: Channel[]; section?: string }) {
  return (
    <ul {...(section !== undefined && dropSection(section, false))}>
      {channels.map((c) => (
        <ChannelEntry key={c.id} channel={c}>
          <button
            class={`channel ${store.stateOf(c)}`}
            aria-current={c.id === store.shownId.value ? 'page' : undefined}
            onClick={() => store.select(c.id)}
          >
            <ChannelIcon channel={c} />
            <span class="name">{c.name}</span>
            {c.private && c.kind === 'voice' && <Icon name="lock" />}
            <NewsCount channel={c.id} />
          </button>
          {c.kind === 'voice' && <Occupants channel={c} people={store.rooms.value.get(c.id) ?? []} />}
        </ChannelEntry>
      ))}
    </ul>
  );
}

function Occupants({ channel, people }: { channel: Channel; people: Participant[] }) {
  if (!people.length) return null;
  return (
    <ul class="occupants">
      {people.map((p) => (
        <Occupant key={p.session} channel={channel} person={p}>
          <Avatar name={p.name} speaking={store.speaking.value.has(p.session)} />
          <span class={`name ${store.tint(store.colorAt(channel.id, p.user_id))}`} title={p.name}>
            {store.calledAt(channel.id, p.user_id, p.name)}
          </span>
          {p.camera && <Icon name="camera" />}
          {p.sharing && <Icon name="screen" />}
          {(p.muted || p.silenced) && <Icon name="micOff" />}
          {p.deafened && <Icon name="headphonesOff" />}
        </Occupant>
      ))}
    </ul>
  );
}

interface Props {
  guild: Guild;
  /** Shows what goes wrong. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** In the window of the guild: adding channels, and adding, renaming, sorting and deleting sections. */
export function ManageChannels({ guild, run, onAdded }: Props & { onAdded: () => void }) {
  if (!store.allows(guild, store.me.value?.id, 'manage_channels')) return null;
  const { sections } = guild;

  function addChannel(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    void run(async () => {
      await store.createChannel({
        guild_id: guild.id,
        name: String(data.get('name')),
        kind: data.get('kind') as GuildChannelKind,
        section_id: String(data.get('section') ?? ''),
      });
      form.reset();
      onAdded();
    });
  }

  function add(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    void run(async () => {
      await api.addSection(guild.id, String(new FormData(form).get('name')));
      form.reset();
    });
  }

  function rename(id: string, input: HTMLInputElement) {
    const before = input.defaultValue;
    void run(async () => {
      try {
        await api.updateSection(guild.id, id, { name: input.value });
      } catch (e) {
        input.value = before;
        throw e;
      }
    });
  }

  async function remove(id: string, name: string) {
    if (!(await ask(`Delete the section ${name}? Its channels stay.`, 'Delete'))) return;
    void run(() => api.removeSection(guild.id, id));
  }

  return (
    <section class="groups">
      <h2>New channel</h2>
      <form class="new-channel" onSubmit={addChannel}>
        <input
          name="name"
          aria-label="Channel name"
          placeholder="Channel name"
          autocomplete="off"
          maxLength={40}
          required
        />
        <select name="kind" aria-label="Kind of channel">
          <option value="text">Text</option>
          <option value="voice">Voice</option>
          <option value="forum">Forum</option>
        </select>
        {sections.length > 0 && (
          <select name="section" aria-label="Section of the new channel">
            <option value="">No section</option>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        <button class="primary">Add channel</button>
      </form>
      <h2>Channel sections</h2>
      <p>
        <small>
          Drag channels in the list to sort them, also into another section. On a touch screen, rest the finger on one
          first. Empty sections only show while you drag.
        </small>
      </p>
      {sections.length > 0 && (
        <ul class="section-list" aria-label="Channel sections">
          {sections.map(({ id, name }, i) => (
            <li key={id}>
              <input
                aria-label={`Name of ${name}`}
                autocomplete="off"
                maxLength={40}
                key={name}
                defaultValue={name}
                onChange={(e) => rename(id, e.currentTarget)}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              />
              <button
                class="icon-button up"
                aria-label={`Move ${name} up`}
                title="Move up"
                disabled={i === 0}
                onClick={() => run(() => api.updateSection(guild.id, id, { place: i - 1 }))}
              >
                <Icon name="chevron" />
              </button>
              <button
                class="icon-button"
                aria-label={`Delete ${name}`}
                title="Delete"
                onClick={() => remove(id, name)}
              >
                <Icon name="trash" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form class="inline-form" onSubmit={add}>
        <input
          name="name"
          aria-label="Name of the new section"
          placeholder="Name"
          autocomplete="off"
          maxLength={40}
          required
        />
        <button class="primary">Add section</button>
      </form>
    </section>
  );
}
