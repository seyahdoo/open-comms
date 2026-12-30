// Lets people choose what to share. Browsers have a dialog of their own for that, but apps do not.

import { BrowserWindow, desktopCapturer, type DesktopCapturerSource, type Session } from 'electron';
import { join } from 'node:path';
import { mayRecordScreen } from './permissions.js';
import { isServer } from './server.js';
import { remember, state } from './state.js';
import { LINUX, MAC, WAYLAND } from './system.js';

/** What picker-page.cts shows. */
export interface Choices {
  sources: { id: string; name: string; picture: string }[];
  /** Undefined where the sound cannot be shared. */
  sound?: boolean;
}

interface Choice {
  id: string;
  sound: boolean;
}

export function preparePicker(session: Session, window: () => BrowserWindow | undefined) {
  let open = false;
  session.setDisplayMediaRequestHandler(async (request, answer) => {
    const parent = window();
    if (open || !parent || !isServer(request.securityOrigin)) return answer(null as never);
    open = true;
    try {
      if (!(await mayRecordScreen())) return answer(null as never);
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
      });
      // The desktop has already let people choose, and tells us about nothing else.
      const choice = WAYLAND ? { id: sources[0]?.id, sound: false } : await choose(parent, sources);
      const video = sources.find((s) => s.id === choice?.id);
      if (!choice || !video) return answer(null as never);
      if (!LINUX) remember({ shareSound: choice.sound });
      // Without the sound of the app itself, because of `restrictOwnAudio` in voice.ts.
      answer({ video, ...(choice.sound && request.audioRequested && { audio: 'loopback' as const }) });
    } catch (e) {
      console.warn('Could not list the screens:', e);
      answer(null as never);
    } finally {
      open = false;
    }
  });
}

/** Returns undefined when the window is closed instead. */
function choose(parent: BrowserWindow, sources: DesktopCapturerSource[]): Promise<Choice | undefined> {
  const picker = new BrowserWindow({
    parent,
    modal: true,
    width: 760,
    height: 600,
    minimizable: false,
    maximizable: false,
    title: 'Share your screen',
    webPreferences: { preload: join(import.meta.dirname, 'picker-page.cjs') },
  });
  if (!MAC) picker.removeMenu();
  const { ipc } = picker.webContents;
  const choices: Choices = {
    sources: sources.map((s) => ({ id: s.id, name: s.name, picture: s.thumbnail.toDataURL() })),
    // On Linux it would include the call, so that the others would hear themselves.
    sound: LINUX ? undefined : (state.shareSound ?? true),
  };
  ipc.handle('choices', () => choices);
  return new Promise((resolve) => {
    ipc.once('choose', (_, choice: Choice) => {
      resolve(choice);
      picker.close();
    });
    picker.once('closed', () => resolve(undefined));
    void picker.loadFile(join(import.meta.dirname, '../pages/picker.html'));
  });
}
