// Reads single keys on Linux desktops of the older kind, those with X11.

import koffi from 'koffi';
import type { Keyboard } from './keys.js';
import { SCAN_CODES } from './keys-windows.js';

/** The numbers that Linux has for the keys that are not in `SCAN_CODES`, where both count alike. */
const KEYS = new Map<string, number>(
  Object.entries({
    Escape: 1, Backspace: 14, Tab: 15, Enter: 28, ControlLeft: 29, ShiftLeft: 42, ShiftRight: 54,
    NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58, F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64,
    F7: 65, F8: 66, F9: 67, F10: 68, NumLock: 69, ScrollLock: 70, Numpad7: 71, Numpad8: 72, Numpad9: 73,
    NumpadSubtract: 74, Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78, Numpad1: 79, Numpad2: 80,
    Numpad3: 81, Numpad0: 82, NumpadDecimal: 83, F11: 87, F12: 88, NumpadEnter: 96, ControlRight: 97,
    NumpadDivide: 98, PrintScreen: 99, AltRight: 100, Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105,
    ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111, NumpadEqual: 117,
    Pause: 119, MetaLeft: 125, MetaRight: 126, ContextMenu: 127, F13: 183, F14: 184, F15: 185, F16: 186,
    F17: 187, F18: 188, F19: 189, F20: 190, F21: 191, F22: 192, F23: 193, F24: 194,
  }),
);
/** X11 counts from here. */
const FIRST = 8;

/** Undefined when there is no desktop, or no X11. */
export function openKeyboard(): Keyboard | undefined {
  try {
    const system = koffi.load('libX11.so.6');
    const open: (name: null) => unknown = system.func('void *XOpenDisplay(const char *name)');
    const query: (display: unknown, keys: Buffer) => number = system.func(
      'int XQueryKeymap(void *display, _Out_ uint8_t *keys)',
    );
    const display = open(null);
    if (!display) return undefined;
    const pressed = Buffer.alloc(32); // One bit for each key.
    return {
      find(code) {
        const key = SCAN_CODES.get(code) ?? KEYS.get(code);
        return key === undefined ? undefined : key + FIRST;
      },
      isPressed(key) {
        query(display, pressed);
        return (pressed[key >> 3]! & (1 << (key & 7))) !== 0;
      },
    };
  } catch (e) {
    console.warn('Cannot read keys:', e);
    return undefined;
  }
}
