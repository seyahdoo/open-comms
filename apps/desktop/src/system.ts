// Which system the app runs on, and what it is called there.

export const NAME = 'Open Comms';
export const ID = 'com.seyahdoo.opencomms';

export const MAC = process.platform === 'darwin';
export const LINUX = process.platform === 'linux';
/** The newer kind of Linux desktop, where programs cannot see keys or screens without its permission. */
export const WAYLAND = LINUX && !!process.env.WAYLAND_DISPLAY;

/** The app is started with this when someone signs in, except on a Mac, which tells us instead. */
export const HIDDEN = '--hidden';
/** Ends the app that is already running. */
export const QUIT = '--quit';
