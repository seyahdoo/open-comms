// Reads single keys on Windows.

import koffi from 'koffi';
import type { Keyboard } from './keys.js';

/** Where the keys whose meaning depends on the layout are on the keyboard. */
const ROWS: [first: number, codes: string][] = [
  [0x02, 'Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal'],
  [0x10, 'KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight'],
  [0x1e, 'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote'],
  [0x2b, 'Backslash KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash'],
  [0x56, 'IntlBackslash'],
];
export const SCAN_CODES = new Map(ROWS.flatMap(([first, codes]) => codes.split(' ').map((c, i) => [c, first + i])));

/** The numbers that Windows has for all others. */
const VIRTUAL_KEYS = new Map<string, number>([
  ...Object.entries({
    Backspace: 0x08, Tab: 0x09, Enter: 0x0d, NumpadEnter: 0x0d, Pause: 0x13, CapsLock: 0x14, Escape: 0x1b,
    Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24, ArrowLeft: 0x25, ArrowUp: 0x26,
    ArrowRight: 0x27, ArrowDown: 0x28, PrintScreen: 0x2c, Insert: 0x2d, Delete: 0x2e, MetaLeft: 0x5b,
    MetaRight: 0x5c, ContextMenu: 0x5d, NumpadMultiply: 0x6a, NumpadAdd: 0x6b, NumpadSubtract: 0x6d,
    NumpadDecimal: 0x6e, NumpadDivide: 0x6f, NumLock: 0x90, ScrollLock: 0x91, ShiftLeft: 0xa0,
    ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3, AltLeft: 0xa4, AltRight: 0xa5,
  }),
  ...Array.from({ length: 10 }, (_, i) => [`Numpad${i}`, 0x60 + i] as const),
  ...Array.from({ length: 24 }, (_, i) => [`F${i + 1}`, 0x70 + i] as const),
]);

const SCAN_CODE_TO_KEY = 3;

export function openKeyboard(): Keyboard {
  const system = koffi.load('user32.dll');
  const stateOf: (key: number) => number = system.func('int16 __stdcall GetAsyncKeyState(int key)');
  const translate: (code: number, kind: number) => number = system.func(
    'uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 kind)',
  );
  return {
    find(code) {
      const scan = SCAN_CODES.get(code);
      // 0 when there is no such key.
      return (scan ? translate(scan, SCAN_CODE_TO_KEY) : VIRTUAL_KEYS.get(code)) || undefined;
    },
    isPressed: (key) => (stateOf(key) & 0x8000) !== 0,
  };
}
