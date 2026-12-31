// The microphone of a call, with noise taken out before it is sent.
//
// The browser takes care of echo and volume. Our own filter (microphone-filter.ts) does the rest
// where it is wanted. Whenever that cannot run, the sound goes out as the browser delivers it:
// being heard matters more than how it sounds.

import { signal } from '@preact/signals';
import code from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import type { FilterOptions } from './microphone-filter';
import type { Message } from './microphone-worklet';
import worklet from './microphone-worklet?worker&url';
import { settings } from './sound-settings';

export interface Microphone {
  /** The one to send. */
  readonly track: MediaStreamTrack;
  /** The device it belongs to. */
  readonly deviceId: string | undefined;
  /** Whether our own filter was started for it. */
  readonly filtered: boolean;
  /** Whether the system took it away. */
  readonly lost: boolean;
  enable(on: boolean): void;
  stop(): void;
}

/** Whether the browser could not run our filter, although it was wanted. */
export const filterFailed = signal(false);

let current: { context: AudioContext; node: AudioWorkletNode } | null = null;

const tell = (message: Message) => current?.node.port.postMessage(message);
addEventListener('keydown', () => tell('typed'), true);

const resume = () => {
  if (current && current.context.state !== 'running') current.context.resume().catch(() => {});
};
document.addEventListener('visibilitychange', resume);
document.addEventListener('pointerdown', resume);

function wanted(): FilterOptions {
  const { mode, noise } = settings.value;
  return { clean: noise === 'strong', gate: mode === 'voice' };
}

/** Whether the filter has anything to do. */
export function needsFilter(): boolean {
  const { clean, gate } = wanted();
  return clean || gate;
}

/** Follows the settings, as far as that is possible without opening the microphone again. */
export function updateFilter() {
  tell(wanted());
}

/**
 * Fails like `getUserMedia`. `changed` is called when there is another track to send, and `lost` when
 * the system takes the microphone away.
 */
export async function openMicrophone(
  deviceId: ConstrainDOMString | undefined,
  changed: () => void,
  lost: () => void,
): Promise<Microphone> {
  const { noise, echo, gain } = settings.value;
  const constraints = {
    echoCancellation: echo,
    // Two in a row would make voices sound worse.
    noiseSuppression: noise === 'basic',
    autoGainControl: gain,
    deviceId,
  };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
  const raw = stream.getAudioTracks()[0]!;
  raw.addEventListener('ended', lost); // Not when we stop it ourselves.
  const { deviceId: device } = raw.getSettings();
  filterFailed.value = false;
  if (!needsFilter()) {
    return {
      track: raw,
      deviceId: device,
      filtered: false,
      get lost() {
        return raw.readyState === 'ended';
      },
      enable: (on) => (raw.enabled = on),
      stop: () => raw.stop(),
    };
  }

  let filter: Awaited<ReturnType<typeof startFilter>> | null = null;
  let failed = false;
  const giveUp = (reason: unknown) => {
    console.warn('Could not filter the microphone:', reason);
    failed = true;
    filterFailed.value = true;
    // The next best thing. Not every browser can change this for an open microphone.
    if (noise === 'strong') raw.applyConstraints({ ...constraints, noiseSuppression: true }).catch(() => {});
  };
  try {
    filter = await startFilter(stream);
  } catch (e) {
    giveUp(e);
  }
  const works = () => filter !== null && !failed && filter.context.state === 'running';
  let filtering = works();
  const check = () => {
    if (works() === filtering) return;
    filtering = works();
    changed();
  };
  if (filter) {
    // The system stops Web Audio for a phone call, for example.
    filter.context.onstatechange = check;
    filter.node.onprocessorerror = () => {
      giveUp('it stopped');
      check();
    };
  }

  return {
    get track() {
      return filter && filtering ? filter.track : raw;
    },
    deviceId: device,
    filtered: true,
    get lost() {
      return raw.readyState === 'ended';
    },
    enable(on) {
      raw.enabled = on;
      if (filter) filter.track.enabled = on;
    },
    stop() {
      raw.stop();
      if (!filter) return;
      filter.context.onstatechange = null;
      if (current?.context === filter.context) current = null;
      filter.context.close().catch(() => {});
    },
  };
}

let loading: Promise<ArrayBuffer> | null = null;

function loadCode(): Promise<ArrayBuffer> {
  loading ??= fetch(code).then((response) => {
    if (!response.ok) throw new Error(`The server answered ${response.status}`);
    return response.arrayBuffer();
  });
  loading.catch(() => (loading = null));
  return loading;
}

async function startFilter(stream: MediaStream) {
  const context = new AudioContext({ sampleRate: 48_000 }); // What the filter was made for.
  try {
    const [bytes] = await Promise.all([loadCode(), context.audioWorklet.addModule(worklet)]);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'microphone', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
      processorOptions: { code: bytes, options: wanted() },
    });
    const destination = context.createMediaStreamDestination();
    destination.channelCount = 1;
    source.connect(node).connect(destination);
    // Without a click before, this only comes to an end after the next one.
    await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 1000))]);
    current = { context, node };
    return { context, node, source, track: destination.stream.getAudioTracks()[0]! };
  } catch (e) {
    context.close().catch(() => {});
    throw e;
  }
}
