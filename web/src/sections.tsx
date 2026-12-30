// The channels of a guild in the sidebar, under the sections that the guild sorts them into.

import { signal, useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { api, type Channel, type Guild, type Participant } from './api';
import { ChannelIcon } from './channel';
import { Icon } from './icons';
import { PingCount } from './mention';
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

const managesChannels = (guild: Guild) => store.allows(guild, store.me.value?.id, 'manage_channels');

/** The section of a channel. Null also when it has just been deleted. */
export const sectionOf = (guild: Guild, channel: Channel) =>
  guild.sections.find((s) => s.id === channel.section_id) ?? null;

export function GuildChannels({ guild }: { guild: Guild }) {
  const all = store.channels.value.filter((c) => c.guild_id === guild.id);
  const open = all.filter((c) => !c.archived);
  const loose = open.filter((c) => !sectionOf(guild, c));
  const archived = all.filter((c) => c.archived);
  const manages = managesChannels(guild);
  // An empty heading is only of use to those who can add something to it.
  const has = (kind: string) => manages || loose.some((c) => c.kind === kind);
  return (
    <>
      {has('text') && <Kind guild={guild.id} kind="text" title="Text" channels={loose} manages={manages} />}
      {has('voice') && <Kind guild={guild.id} kind="voice" title="Voice" channels={loose} manages={manages} />}
      {guild.sections.map((section) => {
        const own = open.filter((c) => sectionOf(guild, c) === section);
        // Text first, like outside of sections.
        const sorted = [...own.filter((c) => c.kind === 'text'), ...own.filter((c) => c.kind === 'voice')];
        if (!own.length) return null;
        return <Foldable key={section.id} id={section.id} title={section.name} channels={sorted} />;
      })}
      {archived.length > 0 && <Archive guild={guild.id} channels={archived} />}
    </>
  );
}

function Kind(props: {
  guild: string;
  kind: 'text' | 'voice';
  title: string;
  channels: Channel[];
  manages: boolean;
}) {
  const { guild, kind, title, channels, manages } = props;
  const adding = useSignal(false);

  async function add(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    if (await store.createChannel(guild, String(data.get('name')), kind)) {
      adding.value = false;
    }
  }

  return (
    <section>
      <h2>
        {title}
        {manages && (
          <button
            class="icon-button"
            aria-label={`Add ${kind} channel`}
            aria-expanded={adding.value}
            onClick={() => (adding.value = !adding.value)}
          >
            <Icon name="plus" />
          </button>
        )}
      </h2>
      {manages && adding.value && (
        <form class="add-channel" onSubmit={add}>
          <input
            name="name"
            aria-label="Channel name"
            placeholder="Channel name"
            maxLength={40}
            required
            ref={(el) => el?.focus()}
            onKeyDown={(e) => e.key === 'Escape' && (adding.value = false)}
          />
          <button class="primary">Add</button>
        </form>
      )}
      <Entries channels={channels.filter((c) => c.kind === kind)} />
    </section>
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
    <Fold title={title} closed={closed} onToggle={() => setFolded(id, !closed)}>
      <Entries channels={closed ? channels.filter(staysVisible) : channels} />
    </Fold>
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

function Fold(props: { title: string; closed: boolean; onToggle: () => void; children: ComponentChildren }) {
  const { title, closed, onToggle, children } = props;
  return (
    <section aria-label={title}>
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

function Entries({ channels }: { channels: Channel[] }) {
  return (
    <ul>
      {channels.map((c) => (
        <li key={c.id}>
          <button
            class={`channel ${store.stateOf(c)}`}
            aria-current={c.id === store.selectedId.value ? 'page' : undefined}
            onClick={() => store.select(c.id)}
          >
            <ChannelIcon channel={c} />
            <span class="name">{c.name}</span>
            {c.private && c.kind === 'voice' && <Icon name="lock" />}
            <PingCount count={store.pings.value.get(c.id) ?? 0} />
          </button>
          {c.kind === 'voice' && <Occupants people={store.rooms.value.get(c.id) ?? []} />}
        </li>
      ))}
    </ul>
  );
}

function Occupants({ people }: { people: Participant[] }) {
  if (!people.length) return null;
  return (
    <ul class="occupants">
      {people.map((p) => (
        <li key={p.session}>
          <Avatar name={p.name} speaking={store.speaking.value.has(p.session)} />
          <span class="name">{p.name}</span>
          {p.camera && <Icon name="camera" />}
          {p.sharing && <Icon name="screen" />}
          {p.muted && <Icon name="micOff" />}
        </li>
      ))}
    </ul>
  );
}

interface Props {
  guild: Guild;
  /** Shows what goes wrong. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** In the window of the guild: adding, renaming, sorting and deleting sections. */
export function Sections({ guild, run }: Props) {
  if (!managesChannels(guild)) return null;
  const { sections } = guild;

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

  function remove(id: string, name: string) {
    if (!confirm(`Delete the section ${name}? Its channels stay.`)) return;
    void run(() => api.removeSection(guild.id, id));
  }

  return (
    <section class="groups">
      <h2>Channel sections</h2>
      <p>
        <small>Which one a channel is in is chosen in the settings of the channel. Empty ones do not show.</small>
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
