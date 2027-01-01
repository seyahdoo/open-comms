// Files in messages: picking them, uploading them and showing them.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { type Attachment, api, type SentFile, uploadFile } from './api';
import { Player } from './clip';
import { Icon } from './icons';
import { Spoiler } from './spoiler';
import * as store from './store';

const MAX_FILES = 10;

/** A file that has been added to a message but not sent yet. */
interface Pending {
  key: number;
  name: string;
  /** A picture to show while it is not sent. */
  preview: string | null;
  /** From 0 to 1. */
  progress: number;
  /** Null once it failed. */
  done: Promise<Attachment | null>;
  id: string | null;
  spoiler: boolean;
  cancel: () => void;
}

let nextKey = 0;

export function useUploads(channel: string) {
  const list = useSignal<Pending[]>([]);

  function patch(key: number, change: Partial<Pending>) {
    list.value = list.value.map((p) => (p.key === key ? { ...p, ...change } : p));
  }

  function forget(p: Pending) {
    if (p.preview) URL.revokeObjectURL(p.preview);
    list.value = list.value.filter((o) => o.key !== p.key);
  }

  function add(files: Iterable<File>) {
    for (const file of files) {
      if (list.value.length === MAX_FILES) {
        return store.notify(`A message can have up to ${MAX_FILES} files`);
      }
      if (file.size > store.maxUpload.value) {
        store.notify(`${file.name} is larger than ${readableSize(store.maxUpload.value)}`);
        continue;
      }
      const key = nextKey++;
      const stop = new AbortController();
      const done = (async () => {
        try {
          const size = await sizeOf(file);
          const sent = await uploadFile(channel, file, size, stop.signal, (progress) =>
            patch(key, { progress }),
          );
          patch(key, { progress: 1, id: sent.id });
          return sent;
        } catch (e) {
          if (stop.signal.aborted) return null;
          store.notify(e);
          remove(key);
          return null;
        }
      })();
      const preview = isPicture(file.type) ? URL.createObjectURL(file) : null;
      const cancel = () => stop.abort();
      const added = { key, name: file.name, preview, progress: 0, done, id: null, spoiler: false, cancel };
      list.value = [...list.value, added];
    }
  }

  function remove(key: number) {
    const p = list.value.find((p) => p.key === key);
    if (!p) return;
    p.cancel();
    if (p.id) void api.discardFile(p.id).catch(() => {});
    forget(p);
  }

  /** Waits for the uploads. Null when one failed, after which the others can still be sent. */
  async function finish(): Promise<SentFile[] | null> {
    const files = await Promise.all(list.value.map((p) => p.done));
    const hidden = new Set(list.value.filter((p) => p.spoiler).map((p) => p.id));
    return files.every((f) => f !== null) ? files.map(({ id }) => ({ id, spoiler: hidden.has(id) })) : null;
  }

  function clear() {
    list.value.forEach(forget);
  }

  // Leaving the channel or giving up a reply. What was sent is no longer in the list.
  useEffect(() => () => list.value.forEach((p) => remove(p.key)), []);

  const view = list.value.length > 0 && (
    <ul class="pending" aria-label="Files to send">
      {list.value.map((p) => (
        <li key={p.key} class={p.spoiler ? 'spoiler' : ''}>
          {p.preview ? <img src={p.preview} alt="" /> : <Icon name="file" />}
          <span class="name">{p.name}</span>
          {p.progress < 1 && <progress value={p.progress} aria-label={`Uploading ${p.name}`} />}
          <button
            type="button"
            class="icon-button"
            aria-label={`Spoiler: ${p.name}`}
            title="Hide until someone wants to see it"
            aria-pressed={p.spoiler}
            onClick={() => patch(p.key, { spoiler: !p.spoiler })}
          >
            <Icon name={p.spoiler ? 'eyeOff' : 'eye'} />
          </button>
          <button
            type="button"
            class="icon-button"
            aria-label={`Remove ${p.name}`}
            title="Remove"
            onClick={() => remove(p.key)}
          >
            <Icon name="close" />
          </button>
        </li>
      ))}
    </ul>
  );
  return { list, view, add, finish, clear };
}

export function AttachButton({ onAdd }: { onAdd: (files: Iterable<File>) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        class="icon-button"
        aria-label="Attach files"
        title="Attach files"
        onClick={() => input.current?.click()}
      >
        <Icon name="attach" />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onAdd([...e.currentTarget.files!]);
          e.currentTarget.value = ''; // So that the same file can be chosen again.
        }}
      />
    </>
  );
}

/** Takes files that are dropped anywhere on the page. */
export function DropArea({ onAdd }: { onAdd: (files: Iterable<File>) => void }) {
  const over = useSignal(false);
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      !!e.dataTransfer?.types.includes('Files') && !document.querySelector('dialog[open]');
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault(); // Otherwise the browser would leave the app to open the file.
      over.value = hasFiles(e);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget) over.value = false;
    };
    const onDrop = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      over.value = false;
      if (hasFiles(e)) onAdd([...e.dataTransfer.files]);
    };
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('dragleave', onDragLeave);
      document.removeEventListener('drop', onDrop);
    };
  }, []);
  return over.value ? <div class="drop-area">Drop to add to your message</div> : null;
}

const PICTURES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'];
const isPicture = (kind: string) => PICTURES.includes(kind);

/** So that others can keep its place free while it loads. */
async function sizeOf(file: File): Promise<{ width: number; height: number } | null> {
  if (!isPicture(file.type)) return null;
  try {
    const picture = await createImageBitmap(file);
    const { width, height } = picture;
    picture.close();
    return { width, height };
  } catch {
    return null; // Not a picture after all.
  }
}

export function readableSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size < 10 ? Number(size.toFixed(1)) : Math.round(size)} ${units[unit]}`;
}

const addressOf = (file: Attachment) => `/api/files/${file.id}`;

/** The files of a message. */
export function Files({ files }: { files: Attachment[] }) {
  return (
    <div class="files">
      {files.map((file) =>
        file.spoiler ? (
          <Spoiler key={file.id} block>
            <FileView file={file} />
          </Spoiler>
        ) : (
          <FileView key={file.id} file={file} />
        ),
      )}
    </div>
  );
}

function FileView({ file }: { file: Attachment }) {
  const broken = useSignal(false);
  const address = addressOf(file);
  if (!broken.value && isPicture(file.kind)) {
    return <Picture file={file} onError={() => (broken.value = true)} />;
  }
  const [type] = file.kind.split('/');
  if (!broken.value && (type === 'video' || type === 'audio')) {
    return (
      <figure>
        <Player
          video={type === 'video'}
          src={address}
          label={file.name}
          onError={() => (broken.value = true)}
        />
        <figcaption>
          <FileLink file={file} />
        </figcaption>
      </figure>
    );
  }
  return (
    <div class="file">
      <Icon name="file" />
      <FileLink file={file} />
    </div>
  );
}

function FileLink({ file }: { file: Attachment }) {
  return (
    <>
      <a class="name" href={`${addressOf(file)}?save=true`} download={file.name} title={file.name}>
        {file.name}
      </a>
      <small>{readableSize(file.size)}</small>
    </>
  );
}

/** Opens large on a click. */
function Picture({ file, onError }: { file: Attachment; onError: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const address = addressOf(file);
  const { width, height } = file;
  return (
    <>
      <button class="picture-button" aria-label={`Open ${file.name}`} onClick={() => dialog.current?.showModal()}>
        <img
          src={address}
          alt={file.name}
          loading="lazy"
          width={width ?? undefined}
          height={height ?? undefined}
          // Fits into a box of 420 by 320 with its own proportions.
          style={width && height ? { maxWidth: `min(100%, ${Math.round(Math.min(420, (320 * width) / height))}px)` } : {}}
          onError={onError}
        />
      </button>
      <dialog
        class="viewer"
        ref={dialog}
        aria-label={file.name}
        onClick={(e) => (e.target as Element).tagName !== 'A' && dialog.current?.close()}
      >
        <img
          src={address}
          alt={file.name}
          loading="lazy"
          // Phones know with this how large it will be, before it is there.
          style={width && height ? { '--width': `${width}px`, '--ratio': width / height } : {}}
        />
        <div class="viewer-bar">
          <FileLink file={file} />
          <button class="icon-button" aria-label="Close" title="Close">
            <Icon name="close" />
          </button>
        </div>
      </dialog>
    </>
  );
}
