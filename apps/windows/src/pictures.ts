// The icon of the app, and the same with a dot for when there are messages for us.

import { app, nativeImage, type NativeImage } from 'electron';
import { join } from 'node:path';

const file = app.isPackaged
  ? join(process.resourcesPath, 'icon.png')
  : join(app.getAppPath(), '../../web/public/icon-192.png');

const SIZE = 32;

export const icon = nativeImage.createFromPath(file);
const small = icon.resize({ width: SIZE, height: SIZE, quality: 'best' });

/** Draws a red dot into the lower right corner. */
function withDot(pixels: Buffer, radius: number): NativeImage {
  const center = SIZE - radius - 0.5;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const cover = Math.min(1, Math.max(0, radius + 0.5 - Math.hypot(x - center, y - center)));
      const at = (y * SIZE + x) * 4;
      // Blue, green, red and how opaque it is.
      [0x3b, 0x3b, 0xe5, 0xff].forEach((value, i) => {
        pixels[at + i] = Math.round(pixels[at + i]! * (1 - cover) + value * cover);
      });
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: SIZE, height: SIZE });
}

export const trayIcon = small;
export const trayIconWithDot = withDot(Buffer.from(small.toBitmap()), 8);
/** Windows puts it on top of the icon in the taskbar. */
export const dot = withDot(Buffer.alloc(SIZE * SIZE * 4), 14);
