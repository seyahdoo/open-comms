// What people see of each other: pictures, who is there and who is writing.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Presence } from './api';
import { Problem, useAction } from './confirm';
import * as store from './store';

/** A stable color per name. */
export function hueOf(name: string): number {
  let hue = 0;
  for (const c of name) hue = (hue * 31 + c.codePointAt(0)!) % 360;
  return hue;
}

interface AvatarProps {
  name: string;
  speaking?: boolean;
  /** Whether to show if they are there. */
  presence?: boolean;
}

/** The picture of someone, or their first letter. Names are unique and stay the same. */
export function Avatar({ name, speaking, presence }: AvatarProps) {
  const person = store.people.value.get(name);
  return (
    <span class={`avatar ${speaking ? 'speaking' : ''}`} style={{ '--hue': String(hueOf(name)) }}>
      {person?.picture ? (
        <img src={`/api/pictures/${person.picture}`} alt="" draggable={false} />
      ) : (
        <span aria-hidden="true">{[...name][0]?.toUpperCase()}</span>
      )}
      {presence && person && <PresenceDot presence={person.presence} />}
    </span>
  );
}

const PRESENCE: Record<Presence, string> = { online: 'Online', away: 'Away', offline: 'Offline' };

function PresenceDot({ presence }: { presence: Presence }) {
  const label = PRESENCE[presence];
  return <span class={`presence ${presence}`} role="img" aria-label={label} title={label} />;
}

/** Below the input, in a place that is always there so that nothing moves. */
export function Typing({ channel }: { channel: string }) {
  const names = [...(store.typing.value.get(channel) ?? [])].map((name) =>
    store.calledAt(channel, store.people.value.get(name)?.id ?? '', name),
  );
  let text = '';
  if (names.length === 1) text = `${names[0]} is typing…`;
  else if (names.length === 2) text = `${names[0]} and ${names[1]} are typing…`;
  else if (names.length) text = 'Several people are typing…';
  return (
    <p class="typing" role="status">
      {text}
    </p>
  );
}

/** Cuts a square out of the middle and makes it small. Only PNG keeps what is transparent. */
export async function makeSquare(file: File, size: number, type: 'image/jpeg' | 'image/png'): Promise<Blob> {
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('Your browser cannot read that picture');
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d')!;
  if (type === 'image/jpeg') {
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size, size);
  }
  context.imageSmoothingQuality = 'high';
  const side = Math.min(image.width, image.height);
  const left = (image.width - side) / 2;
  const top = (image.height - side) / 2;
  context.drawImage(image, left, top, side, side, 0, 0, size, size);
  image.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('That picture could not be changed'))),
      type,
      0.85,
    );
  });
}

/** Lets us choose our own picture. */
export function PictureChoice() {
  const input = useRef<HTMLInputElement>(null);
  const error = useSignal('');
  const busy = useSignal(false);
  const { name } = store.me.value!;

  async function run(work: () => Promise<void>) {
    error.value = '';
    busy.value = true;
    try {
      await work();
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  return (
    <section class="picture-choice">
      <Avatar name={name} />
      <div>
        <strong>{name}</strong>
        <div class="row">
          <button class="link" disabled={busy.value} onClick={() => input.current?.click()}>
            Change picture
          </button>
          {store.people.value.get(name)?.picture && (
            <button class="link" disabled={busy.value} onClick={() => run(api.removePicture)}>
              Remove picture
            </button>
          )}
        </div>
        {error.value && (
          <p class="error" role="alert">
            {error.value}
          </p>
        )}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label="Picture"
        hidden
        onChange={(e) => {
          const file = e.currentTarget.files![0];
          e.currentTarget.value = '';
          if (file) void run(async () => api.setPicture(await makeSquare(file, 256, 'image/jpeg')));
        }}
      />
    </section>
  );
}

/** What others see when they click our name. */
export function BioChoice() {
  const { error, busy, run } = useAction();
  const bio = store.people.value.get(store.me.value!.name)?.bio ?? '';

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const text = String(new FormData(e.currentTarget as HTMLFormElement).get('bio'));
    void run(async () => {
      await api.setBio(text.replaceAll('\r\n', '\n'));
      store.notify('Saved');
    });
  }

  return (
    // Starts anew when it changes, perhaps on another device.
    <form class="bio-choice" onSubmit={submit} key={bio}>
      <label>
        About you
        <textarea
          name="bio"
          rows={3}
          maxLength={300}
          placeholder="Others see this when they click your name"
          defaultValue={bio}
        />
      </label>
      <Problem text={error.value} />
      <button class="link" disabled={busy.value}>
        Save
      </button>
    </form>
  );
}
