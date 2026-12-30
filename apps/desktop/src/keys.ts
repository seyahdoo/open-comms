// Notices the key for push to talk while another window is in front.
//
// It asks the system about this one key only, and only while it is needed. So the app never gets to
// know what else is typed, and other programs get the key as always.

import * as mac from './keys-mac.js';
import * as windows from './keys-windows.js';
import * as x11 from './keys-x11.js';
import { WAYLAND } from './system.js';

export interface Keyboard {
  /** The number that the system has for a key. `code` is as in `KeyboardEvent.code`. */
  find(code: string): number | undefined;
  isPressed(key: number): boolean;
  /** Asks for the permission to notice keys, which only macOS wants. It shows the question only once. */
  ask?(): void;
}

function openKeyboard(): Keyboard | undefined {
  if (process.platform === 'win32') return windows.openKeyboard();
  if (process.platform === 'darwin') return mac.openKeyboard();
  return WAYLAND ? undefined : x11.openKeyboard();
}

const keyboard = openKeyboard();

const CHECK_EVERY = 20;

/** While our own window is in front, the page notices the key itself. */
export class KeyWatcher {
  private key: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private down = false;

  constructor(
    private readonly isInFront: () => boolean,
    private readonly tell: (down: boolean) => void,
  ) {}

  /** `code` is as in `KeyboardEvent.code`. */
  watch(code: string | null) {
    clearInterval(this.timer);
    if (this.down) this.set(false);
    this.key = code === null ? undefined : keyboard?.find(code);
    if (this.key === undefined) return;
    keyboard?.ask?.();
    this.timer = setInterval(() => this.check(), CHECK_EVERY);
  }

  /** The page does not hear any more of a key that is held right now. */
  leftWindow() {
    this.set(this.isPressed());
  }

  private check() {
    const pressed = this.isPressed();
    if (pressed === this.down || (pressed && this.isInFront())) return;
    this.set(pressed);
  }

  private set(down: boolean) {
    this.down = down;
    this.tell(down);
  }

  private isPressed(): boolean {
    return this.key !== undefined && keyboard !== undefined && keyboard.isPressed(this.key);
  }
}
