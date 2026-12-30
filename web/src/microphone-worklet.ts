// Runs microphone-filter.ts on the browser's audio thread, where a busy page cannot interrupt it.

import { Filter, FRAME, type FilterOptions } from './microphone-filter';

/** Which TypeScript does not know, because they only exist on that thread. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: unknown): void;

export type Message = FilterOptions | 'typed';

class MicrophoneProcessor extends AudioWorkletProcessor {
  private readonly filter: Filter;
  /** The browser hands over 128 samples at a time, which is not a frame. */
  private frame = new Float32Array(FRAME);
  private filled = 0;
  /** What is ready to go out, starting at `sent` of the first one. */
  private readonly ready = [new Float32Array(FRAME)];
  private sent = 0;

  constructor({ processorOptions }: { processorOptions: { code: ArrayBuffer; options: FilterOptions } }) {
    super();
    this.filter = new Filter(processorOptions.code, processorOptions.options);
    this.port.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data === 'typed') this.filter.typed();
      else this.filter.options = data;
    };
  }

  process([input]: Float32Array<ArrayBuffer>[][], [output]: Float32Array<ArrayBuffer>[][]): boolean {
    const from = input?.[0];
    const to = output![0]!;
    for (let i = 0; i < to.length; i++) {
      this.frame[this.filled++] = from?.[i] ?? 0;
      if (this.filled === FRAME) {
        this.ready.push(this.filter.process(this.frame));
        this.frame = new Float32Array(FRAME);
        this.filled = 0;
      }
      to[i] = this.ready[0]![this.sent++]!;
      if (this.sent === FRAME) {
        this.ready.shift();
        this.sent = 0;
      }
    }
    return true;
  }
}

registerProcessor('microphone', MicrophoneProcessor);
