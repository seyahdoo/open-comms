// Voice and video clips: recording them in the chat, and playing them.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { Icon } from './icons';
import * as store from './store';

type Kind = 'voice' | 'video';

const MAX_SECONDS = 5 * 60;
/** The first that the browser can record. Every browser plays MP4, so it goes before WebM. */
const FORMATS: Record<Kind, string[]> = {
  voice: ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/mp4'],
  video: ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/webm;codecs=vp8,opus', 'video/mp4'],
};
const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VIDEO = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { max: 30 }, facingMode: 'user' };

const canRecord = () => !!navigator.mediaDevices && 'MediaRecorder' in window;

interface ClipButtonProps {
  /** Whether the clip is sent right away, because there is nothing else in the message yet. */
  sends: () => boolean;
  /** False when it did not work, and the clip should not be lost. */
  onDone: (file: File, send: boolean) => Promise<boolean>;
}

export function ClipButton({ sends, onDone }: ClipButtonProps) {
  const open = useSignal(false);
  if (!canRecord()) return null;
  return (
    <>
      <button
        type="button"
        class="icon-button"
        aria-label="Record a clip"
        title="Record a voice or video clip"
        onClick={() => (open.value = true)}
      >
        <Icon name="mic" />
      </button>
      {open.value && <Recorder send={sends()} onDone={onDone} onClose={() => (open.value = false)} />}
    </>
  );
}

type Step = 'choosing' | 'starting' | 'ready' | 'recording' | 'review' | 'sending';

interface RecorderProps {
  send: boolean;
  onDone: ClipButtonProps['onDone'];
  onClose: () => void;
}

function Recorder({ send, onDone, onClose }: RecorderProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const closed = useRef(false);
  const step = useSignal<Step>('choosing');
  const kind = useSignal<Kind>('voice');
  const seconds = useSignal(0);
  const clip = useSignal<{ file: File; address: string } | null>(null);
  const error = useSignal('');

  function release() {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  }

  function forgetClip() {
    if (clip.value) URL.revokeObjectURL(clip.value.address);
    clip.value = null;
  }

  useEffect(() => {
    dialog.current!.showModal();
    return () => {
      closed.current = true;
      release();
      forgetClip();
    };
  }, []);

  useEffect(() => {
    if (preview.current) preview.current.srcObject = stream.current;
  }, [step.value]);

  useEffect(() => {
    if (step.value !== 'recording') return;
    const start = performance.now();
    const timer = setInterval(() => {
      seconds.value = Math.floor((performance.now() - start) / 1000);
      if (seconds.value >= MAX_SECONDS) stop();
    }, 200);
    return () => clearInterval(timer);
  }, [step.value]);

  async function choose(what: Kind) {
    kind.value = what;
    error.value = '';
    step.value = 'starting';
    forgetClip();
    try {
      const got = await navigator.mediaDevices.getUserMedia({
        audio: AUDIO,
        video: what === 'video' && VIDEO,
      });
      stream.current = got;
      if (closed.current) return release();
    } catch (e) {
      const devices = what === 'video' ? 'camera or microphone' : 'microphone';
      const { name } = e as DOMException;
      error.value =
        name === 'NotAllowedError'
          ? `The ${devices} is blocked for this site`
          : name === 'NotFoundError'
            ? `No ${devices} was found`
            : `The ${devices} could not be started. Maybe another app is using it.`;
      step.value = 'choosing';
      return;
    }
    // With a camera, people want to see themselves before it starts.
    if (what === 'video') step.value = 'ready';
    else record();
  }

  function record() {
    const what = kind.value;
    const mimeType = FORMATS[what].find((f) => MediaRecorder.isTypeSupported(f));
    const parts: Blob[] = [];
    let size = 0;
    try {
      const r = new MediaRecorder(stream.current!, {
        mimeType,
        audioBitsPerSecond: 64_000,
        videoBitsPerSecond: 1_000_000,
      });
      r.ondataavailable = (e) => {
        parts.push(e.data);
        size += e.data.size;
        // Stops before the clip gets too large to send.
        const limit = store.maxUpload.value;
        if (limit && size > limit - 1_000_000) stop();
      };
      // Also when the browser stops by itself, such as when the microphone is unplugged.
      r.onstop = () => {
        release();
        if (closed.current) return;
        if (!size) {
          error.value = 'Nothing was recorded';
          step.value = 'choosing';
          return;
        }
        const type = (r.mimeType || mimeType || parts[0]!.type).split(';')[0]!;
        const name = `${what === 'video' ? 'Video' : 'Voice'} clip.${type.endsWith('/mp4') ? 'mp4' : 'webm'}`;
        const file = new File(parts, name, { type });
        clip.value = { file, address: URL.createObjectURL(file) };
        step.value = 'review';
      };
      r.start(1000);
      recorder.current = r;
      seconds.value = 0;
      step.value = 'recording';
    } catch {
      release();
      error.value = 'This browser cannot record that';
      step.value = 'choosing';
    }
  }

  function stop() {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }

  async function finish() {
    step.value = 'sending';
    if (await onDone(clip.value!.file, send)) dialog.current?.close();
    else step.value = 'review';
  }

  const video = kind.value === 'video';
  const now = step.value;
  return (
    <dialog
      class="clip"
      ref={dialog}
      aria-label="Record a clip"
      onCancel={(e) => {
        // Escape should not throw a recording away.
        if (now !== 'choosing' && now !== 'starting' && now !== 'ready') e.preventDefault();
      }}
      onClose={onClose}
    >
      <h1>{now === 'choosing' ? 'Record a clip' : video ? 'Video clip' : 'Voice clip'}</h1>
      {now === 'choosing' && (
        <div class="clip-kinds">
          <button type="button" onClick={() => choose('voice')}>
            <Icon name="mic" />
            Voice
          </button>
          <button type="button" onClick={() => choose('video')}>
            <Icon name="camera" />
            Video
          </button>
        </div>
      )}
      {now === 'starting' && <p>Starting…</p>}
      {(now === 'ready' || (now === 'recording' && video)) && (
        <video class="mirror" ref={preview} autoPlay muted playsInline aria-label="Your camera" />
      )}
      {now === 'recording' && (
        <p class="clip-time" role="timer">
          <span class="recording-dot" aria-hidden="true" />
          {clock(seconds.value)} <small>of {clock(MAX_SECONDS)}</small>
        </p>
      )}
      {clip.value && <Player video={video} src={clip.value.address} label="Your clip" />}
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
      {now === 'ready' && (
        <button type="button" class="primary" onClick={record}>
          Start recording
        </button>
      )}
      {now === 'recording' && (
        <button type="button" class="primary" onClick={stop}>
          Stop
        </button>
      )}
      {(now === 'review' || now === 'sending') && (
        <button type="button" class="primary" disabled={now === 'sending'} onClick={finish}>
          {now === 'sending' ? 'Uploading…' : send ? 'Send' : 'Add to message'}
        </button>
      )}
      <div class="dialog-end">
        <button type="button" class="link" disabled={now === 'sending'} onClick={() => dialog.current?.close()}>
          {now === 'recording' || clip.value ? 'Discard' : 'Cancel'}
        </button>
        {now === 'review' && (
          <button type="button" class="link" onClick={() => choose(kind.value)}>
            Record again
          </button>
        )}
      </div>
    </dialog>
  );
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

interface PlayerProps {
  video: boolean;
  src: string;
  label: string;
  onError?: () => void;
}

export function Player({ video, src, label, onError }: PlayerProps) {
  const measuring = useRef(false);
  const props = {
    controls: true,
    preload: 'metadata',
    src,
    'aria-label': label,
    onError,
    // Recordings do not say how long they are. Browsers find out by going to the end.
    onLoadedMetadata: (e: Event) => {
      const player = e.currentTarget as HTMLMediaElement;
      if (player.duration !== Infinity) return;
      measuring.current = true;
      player.currentTime = Number.MAX_SAFE_INTEGER;
    },
    onDurationChange: (e: Event) => {
      const player = e.currentTarget as HTMLMediaElement;
      if (!measuring.current || !Number.isFinite(player.duration)) return;
      measuring.current = false;
      player.currentTime = 0;
    },
  } as const;
  return video ? <video {...props} playsInline /> : <audio {...props} />;
}
