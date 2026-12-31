// A button that has to be held, for what should not happen by accident.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import * as notes from './notes';

/** The animation in style.css takes as long. */
const HOLD = 600;
const NOTE_EVERY = 100;
/** Moving further than this, in pixels, is a change of mind. */
const AWAY = 48;
/** How long a second tap counts, for those who cannot hold it. */
const AGAIN = 4000;

interface Props {
  /** What it does, for screen readers. */
  label: string;
  onDone: () => void;
}

/**
 * Does its work once it is let go, because browsers only allow sound right after that. The
 * keyboard needs no holding: nobody presses Enter there by accident.
 */
export function HoldButton({ label, onDone }: Props) {
  const state = useSignal<'idle' | 'holding' | 'full' | 'again'>('idle');
  /** Whether this press is the second tap. */
  const second = useRef(false);
  /** Where the press began. The button itself can move, when someone else joins meanwhile. */
  const from = useRef({ x: 0, y: 0 });
  const timers = useRef<number[]>([]);

  function stop() {
    timers.current.forEach((t) => (clearTimeout(t), clearInterval(t)));
    timers.current = [];
  }
  useEffect(() => stop, []);

  function start() {
    stop();
    second.current = state.value === 'again';
    state.value = 'holding';
    let step = 0;
    notes.play(step);
    timers.current = [
      window.setInterval(() => notes.play(++step), NOTE_EVERY),
      window.setTimeout(() => {
        stop();
        state.value = 'full';
      }, HOLD),
    ];
  }

  function cancel() {
    if (state.value !== 'holding' && state.value !== 'full') return;
    stop();
    state.value = 'idle';
  }

  function finish() {
    if (state.value !== 'holding' && state.value !== 'full') return;
    const done = state.value === 'full' || second.current;
    stop();
    if (done) {
      state.value = 'idle';
      onDone();
      return;
    }
    state.value = 'again';
    timers.current = [window.setTimeout(() => (state.value = 'idle'), AGAIN)];
  }

  const text = { idle: 'Hold to join', holding: 'Hold to join', full: 'Let go', again: 'Hold, or tap again' };
  return (
    <button
      class={`primary hold ${state.value}`}
      aria-label={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        from.current = { x: e.clientX, y: e.clientY };
        start();
      }}
      onPointerMove={(e) => {
        const { x, y } = from.current;
        if (Math.hypot(e.clientX - x, e.clientY - y) > AWAY) cancel();
      }}
      onPointerUp={(e) => e.pointerType !== 'touch' && finish()}
      onPointerCancel={cancel}
      // On iPhones, only this counts as something that the user did.
      onTouchEnd={finish}
      onClick={(e) => e.detail === 0 && onDone()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span>{text[state.value]}</span>
    </button>
  );
}
