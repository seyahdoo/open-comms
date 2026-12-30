// What macOS asks people before an app may do it. Windows does not ask.

import { app, desktopCapturer, dialog, shell, systemPreferences } from 'electron';
import { MAC } from './system.js';
import { remember, state } from './state.js';

const PAGES = { microphone: 'Privacy_Microphone', camera: 'Privacy_Camera', screen: 'Privacy_ScreenCapture' };
const NAMES = { microphone: 'use the microphone', camera: 'use the camera', screen: 'record the screen' };

/** macOS asks only once. After that, only its settings can change the answer. */
async function explain(what: keyof typeof PAGES) {
  const restart = what === 'screen' ? ' Then quit the app and open it again.' : '';
  const { response } = await dialog.showMessageBox({
    message: `${app.name} is not allowed to ${NAMES[what]}`,
    detail: `Turn it on in the system settings, under "Privacy & Security".${restart}`,
    buttons: ['Open settings', 'Cancel'],
    cancelId: 1,
  });
  if (response !== 0) return;
  await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${PAGES[what]}`);
}

export async function mayRecord(what: 'microphone' | 'camera'): Promise<boolean> {
  if (!MAC) return true;
  const asked = systemPreferences.getMediaAccessStatus(what) !== 'not-determined';
  if (await systemPreferences.askForMediaAccess(what)) return true;
  // Not in the way of the page, which goes on without it.
  if (asked) void explain(what);
  return false;
}

export async function mayRecordScreen(): Promise<boolean> {
  if (!MAC || systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
  // This makes macOS ask, and puts the app into the list in its settings.
  await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
  if (state.askedForScreen) void explain('screen');
  remember({ askedForScreen: true });
  return false;
}
