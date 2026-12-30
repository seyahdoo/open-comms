// What we can do with someone else in a call: how loud we hear them and, for moderators, more.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Channel, type Participant } from './api';
import { canModerate } from './groups';
import * as store from './store';
import * as voice from './voice';

const guildOf = (channel: Channel) => store.guilds.value.find((g) => g.id === channel.guild_id);

function moderates(channel: Channel, person: Participant): boolean {
  const guild = guildOf(channel);
  return !!guild && canModerate(guild, person.user_id);
}

/** Whether there is anything to choose. */
export const usesOptions = (channel: Channel, person: Participant, joined: boolean) =>
  joined || moderates(channel, person);

interface Props {
  channel: Channel;
  person: Participant;
  /** Whether we are in the same call. */
  joined: boolean;
  onClose: () => void;
}

export function PersonOptions({ channel, person, joined, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');
  const guild = guildOf(channel);
  const { user_id: id, name } = person;
  const others = store.channels.value.filter(
    (c) => c.guild_id === channel.guild_id && c.kind === 'voice' && !c.archived && c.id !== channel.id,
  );

  useEffect(() => {
    dialog.current!.showModal();
    return onClose; // Also when the person leaves, so that it does not open again with them.
  }, []);

  async function run(action: () => Promise<void>, closes = false) {
    error.value = '';
    try {
      await action();
      if (closes) dialog.current?.close();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  function move(e: SubmitEvent) {
    e.preventDefault();
    const to = String(new FormData(e.currentTarget as HTMLFormElement).get('channel'));
    void run(() => api.moveInCalls(guild!.id, id, to), true);
  }

  return (
    <dialog ref={dialog} aria-label={name} onClose={onClose}>
      <div class="forms person">
        <h1>{name}</h1>
        {joined && (
          <section>
            <Volume whose={id} label="Volume" />
            {person.sharing && <Volume whose={`screen:${id}`} label="Volume of the shared screen" />}
            <small>Only for you, on this device.</small>
          </section>
        )}
        {moderates(channel, person) && (
          <section>
            <h2>For everyone</h2>
            <button onClick={() => run(() => api.silence(guild!.id, id, !person.silenced))}>
              {person.silenced ? 'Let them speak again' : 'Mute for everyone'}
            </button>
            {others.length > 0 && (
              <form class="inline-form" onSubmit={move}>
                <select name="channel" aria-label="Channel to move to">
                  {others.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <button class="primary">Move</button>
              </form>
            )}
            <button class="error" onClick={() => run(() => api.disconnect(guild!.id, id), true)}>
              Disconnect
            </button>
          </section>
        )}
        {error.value && (
          <p class="error" role="alert">
            {error.value}
          </p>
        )}
        <button class="link" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}

/** Twice as loud at most, which is on the right end. */
export function Volume({ whose, label }: { whose: string; label: string }) {
  const percent = Math.round(voice.volumeOf(whose) * 100);
  return (
    <label class="volume">
      {label}
      <span>
        <input
          type="range"
          aria-label={label}
          min={0}
          max={200}
          step={5}
          value={percent}
          aria-valuetext={`${percent}%`}
          onInput={(e) => voice.setVolume(whose, Number(e.currentTarget.value) / 100)}
        />
        <output>{percent}%</output>
      </span>
    </label>
  );
}
