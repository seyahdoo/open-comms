// Cleans up what the microphone hears, 10 milliseconds at a time. Runs in microphone-worklet.ts.
//
// RNNoise, a small neural network made for calls, takes out everything that is not a voice and
// says how sure it is that there was one. That also decides when the microphone opens.

export interface FilterOptions {
  /** Take out noise and typing, instead of only listening for a voice. */
  clean: boolean;
  /** Send nothing at all while nobody speaks. */
  gate: boolean;
}

/** What RNNoise works on: 10 milliseconds at 48,000 samples per second. */
export const FRAME = 480;

interface Exports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  malloc(size: number): number;
  rnnoise_create(model: number): number;
  rnnoise_process_frame(state: number, output: number, input: number): number;
}

/** How sure RNNoise has to be, for two frames in a row, to open the microphone. */
const OPEN_AT = 0.75;
/** And to keep it open. */
const STAY_AT = 0.4;
/** Pauses between words are shorter than this. In frames. */
const HOLD = 35;
/** The sound is held back this long, so that the start of a word is not lost. In frames. */
const AHEAD = 3;
/** How fast it closes, per frame. */
const FADE = 0.12;
/** Louder than the moment before by this factor, without a voice, is a key or something like it. */
const CLICK = 2.5;
/** What is left of it. */
const CLICK_GAIN = 0.08;
/** In frames. */
const CLICK_HOLD = 12;
/** After a key was pressed in our own window, a voice has to be clearer. In frames. */
const KEY_HOLD = 15;

export class Filter {
  private readonly wasm: Exports;
  private readonly state: number;
  private readonly buffer: number;
  private readonly waiting: Float32Array<ArrayBuffer>[] = [];
  private sure = 0;
  private open = 0;
  private click = 0;
  private key = 0;
  private usual = 0;
  private gain: number;

  constructor(
    code: BufferSource,
    public options: FilterOptions,
  ) {
    const module = new WebAssembly.Module(code);
    const wasm = new WebAssembly.Instance(module, {
      env: {
        // Returns nothing on purpose: an array would be turned into a number, by way of a string.
        emscripten_memcpy_big: (to: number, from: number, size: number) => {
          new Uint8Array(wasm.memory.buffer).copyWithin(to, from, from + size);
        },
        // It has all it needs from the start.
        emscripten_resize_heap: () => 0,
        __assert_fail: () => {
          throw new Error('RNNoise failed');
        },
      },
    }).exports as unknown as Exports;
    this.wasm = wasm;
    wasm.__wasm_call_ctors();
    this.state = wasm.rnnoise_create(0);
    this.buffer = wasm.malloc(FRAME * 4);
    this.gain = options.gate ? 0 : 1;
    for (let i = 0; i < AHEAD; i++) this.waiting.push(new Float32Array(FRAME));
  }

  /** Someone pressed a key in our window. */
  typed() {
    this.key = KEY_HOLD;
  }

  /** Takes a frame and returns an earlier one. */
  process(frame: Float32Array<ArrayBuffer>): Float32Array<ArrayBuffer> {
    const voice = this.clean(frame);
    this.watchClicks(frame, voice);
    this.watchVoice(voice);
    const { gate, clean } = this.options;
    let target = gate && this.open === 0 ? 0 : 1;
    if (clean && this.click > 0) target *= CLICK_GAIN;

    this.waiting.push(frame);
    const out = this.waiting.shift()!;
    const next = target > this.gain ? target : Math.max(target, this.gain - FADE);
    for (let i = 0; i < FRAME; i++) out[i]! *= this.gain + ((next - this.gain) * i) / FRAME;
    this.gain = next;
    return out;
  }

  /** Returns how likely there is a voice in it, from 0 to 1. */
  private clean(frame: Float32Array): number {
    // Made anew each time, because the memory may have been replaced by a larger one.
    const samples = new Float32Array(this.wasm.memory.buffer, this.buffer, FRAME);
    for (let i = 0; i < FRAME; i++) samples[i] = frame[i]! * 0x7fff;
    const voice = this.wasm.rnnoise_process_frame(this.state, this.buffer, this.buffer);
    if (this.options.clean) for (let i = 0; i < FRAME; i++) frame[i] = samples[i]! / 0x7fff;
    return voice;
  }

  private watchClicks(frame: Float32Array, voice: number) {
    let sum = 0;
    for (const s of frame) sum += s * s;
    const level = Math.sqrt(sum / FRAME);
    const jumps = level > 0.002 && level > this.usual * CLICK;
    this.usual += (level - this.usual) * 0.1;
    if (voice >= OPEN_AT) this.click = 0;
    else if (this.open === 0 && (jumps || this.key > 0)) this.click = CLICK_HOLD;
    else if (this.click > 0) this.click--;
  }

  private watchVoice(voice: number) {
    const needed = this.key > 0 ? 0.9 : OPEN_AT;
    if (this.key > 0) this.key--;
    this.sure = voice >= needed ? this.sure + 1 : 0;
    if (this.sure >= 2 || (this.open > 0 && voice >= STAY_AT)) this.open = HOLD;
    else if (this.open > 0) this.open--;
  }
}
