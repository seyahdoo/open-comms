// The app for Windows, Macs and Linux. It shows the page of the server and does what a page cannot. What
// the two tell each other is in web/src/native.ts.

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  screen,
  session,
  Tray,
  type MediaAccessPermissionRequest,
} from 'electron';
import { join } from 'node:path';
import { showContextMenu } from './context-menu.js';
import { KeyWatcher } from './keys.js';
import { KeyPortal } from './keys-wayland.js';
import { addToMenu, forgetLibraries } from './linux.js';
import { setStartsAtLogin, startsAtLogin, wasOpenedAtLogin } from './login.js';
import * as notifications from './notifications.js';
import { mayRecord } from './permissions.js';
import { preparePicker } from './picker.js';
import * as pictures from './pictures.js';
import { isServer, openOutside, SERVER } from './server.js';
import { remember, state } from './state.js';
import { HIDDEN, ID, LINUX, MAC, NAME, QUIT, WAYLAND } from './system.js';
import * as updates from './updates.js';

type FromPage =
  | { type: 'ready' | 'call_ended' }
  | { type: 'theme'; color: string }
  | { type: 'call'; name: string }
  | ({ type: 'notify' } & notifications.Message)
  | { type: 'ringing'; calls: notifications.Call[] }
  | { type: 'pings'; count: number }
  | { type: 'watch_key'; code: string | null };

let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;

/** Whether the page is signed in and can open channels. */
let ready = false;
/** What the page should do once it is ready. */
let pending: object | undefined;
let inCall = false;
let pings = 0;
/** The page as it was when it was loaded, to notice a newer one. */
let version: string | undefined;

const tellKey = (down: boolean) => send({ type: 'key', down });
const keys = WAYLAND ? new KeyPortal(tellKey) : new KeyWatcher(() => window?.isFocused() ?? false, tellKey);

function send(message: object) {
  window?.webContents.send('app', JSON.stringify(message));
}

function sendWhenReady(message: object) {
  if (ready) send(message);
  else pending = message;
}

function show() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function open(channel: string) {
  show();
  sendWhenReady({ type: 'open', channel });
}

function receive(message: FromPage) {
  switch (message.type) {
    case 'ready':
      ready = true;
      if (pending) send(pending);
      pending = undefined;
      break;
    case 'theme':
      window?.setBackgroundColor(message.color);
      break;
    case 'call':
    case 'call_ended':
      inCall = message.type === 'call';
      updateTray();
      break;
    case 'notify':
      notifications.showMessage(message, () => open(message.channel));
      break;
    case 'ringing': {
      const inFront = window?.isFocused() ?? false;
      notifications.showCalls(message.calls, inFront, {
        open,
        answer: (channel) => {
          show();
          sendWhenReady({ type: 'answer', channel });
        },
        decline: (channel) => send({ type: 'decline', channel }),
      });
      window?.flashFrame(message.calls.length > 0 && !inFront);
      break;
    }
    case 'pings':
      pings = message.count;
      if (MAC) app.dock?.setBadge(pings ? String(pings) : '');
      else if (LINUX) app.setBadgeCount(pings);
      else window?.setOverlayIcon(pings ? pictures.dot : null, pings ? 'New messages for you' : '');
      updateTray();
      break;
    case 'watch_key':
      keys.watch(message.code);
      break;
  }
}

// The window

/** Undefined when it would be on a screen that is no longer there. */
function savedBounds() {
  const { bounds } = state;
  if (!bounds) return undefined;
  const { workArea } = screen.getDisplayMatching(bounds);
  const visible =
    bounds.x < workArea.x + workArea.width - 100 &&
    bounds.x + bounds.width > workArea.x + 100 &&
    bounds.y >= workArea.y - 20 &&
    bounds.y < workArea.y + workArea.height - 50;
  return visible ? bounds : undefined;
}

/** A Mac would keep an empty screen in place of a hidden window that was filling it. */
function hide(created: BrowserWindow) {
  if (!MAC || !created.isFullScreen()) return created.hide();
  created.once('leave-full-screen', () => created.hide());
  created.setFullScreen(false);
}

function createWindow(hidden: boolean) {
  const created = new BrowserWindow({
    width: 1200,
    height: 800,
    ...savedBounds(),
    minWidth: 360,
    minHeight: 480,
    title: NAME,
    icon: pictures.icon,
    backgroundColor: '#0f766e',
    show: false,
    // Otherwise the page believes that it is on screen, and the server sends no notifications.
    paintWhenInitiallyHidden: !hidden,
    webPreferences: {
      preload: join(import.meta.dirname, 'bridge.cjs'),
      additionalArguments: [`--server=${SERVER}`],
      // For the ringing. The page has no other sounds that come unasked.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  window = created;
  if (!MAC) created.setMenuBarVisibility(false);
  if (!hidden) {
    if (state.maximized) created.maximize();
    created.show();
  }

  created.on('close', (e) => {
    remember({ bounds: created.getNormalBounds(), maximized: created.isMaximized() });
    if (quitting) return;
    e.preventDefault();
    hide(created);
    if (state.toldAboutTray) return;
    remember({ toldAboutTray: true });
    let how = 'Quit it with a right-click on its icon next to the clock.';
    if (MAC) how = 'Quit it with its icon in the menu bar.';
    // Not every desktop shows such icons.
    if (LINUX) how = 'Open it again to see it, and press Ctrl+Q there to quit it.';
    const body = `So that calls and messages reach you. ${how}`;
    notifications.showMessage({ title: 'Open Comms keeps running', body, channel: '', tag: 'tray' }, show);
  });
  created.on('query-session-end', () => (quitting = true));
  created.on('focus', () => {
    created.flashFrame(false);
    notifications.clearMessages();
  });
  created.on('blur', () => keys.leftWindow());

  const { webContents } = created;
  webContents.setWindowOpenHandler(({ url }) => {
    if (isServer(url)) void webContents.loadURL(url);
    else openOutside(url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (e) => {
    if (isServer(e.url)) return;
    e.preventDefault();
    openOutside(e.url);
  });
  webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    ready = false;
    inCall = false;
    keys.watch(null);
    updateTray();
  });
  webContents.on('did-fail-load', (_, code, reason, url, isMainFrame) => {
    const ABORTED = -3; // By a newer navigation, or because it became a download.
    if (isMainFrame && code !== ABORTED && isServer(url)) waitForServer(reason);
  });
  webContents.on('did-navigate', (_, url, status) => {
    if (!isServer(url)) return;
    if (status >= 500) waitForServer(`status ${status}`);
    else void fetchPage().then((page) => (version = page));
  });
  webContents.on('render-process-gone', (_, { reason }) => {
    console.warn('The page crashed:', reason);
    if (reason !== 'clean-exit') loadPage();
  });
  webContents.on('context-menu', (_, params) => showContextMenu(created, params));
  loadPage();
}

function loadPage() {
  // A failure is dealt with in `did-fail-load`.
  window?.loadURL(SERVER).catch(() => {});
}

const TRY_AGAIN = 5_000;
let waiting: NodeJS.Timeout | undefined;

/** For example when the computer has just started and is not in the network yet. */
function waitForServer(reason: string) {
  console.warn('Cannot reach the server:', reason);
  clearInterval(waiting);
  void window?.loadFile(join(import.meta.dirname, '../pages/problem.html'));
  waiting = setInterval(async () => {
    if ((await fetchPage()) === undefined) return;
    clearInterval(waiting);
    loadPage();
  }, TRY_AGAIN);
}

/** Undefined when the server cannot be reached. */
async function fetchPage(): Promise<string | undefined> {
  try {
    const response = await net.fetch(SERVER, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    return response.ok ? await response.text() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether nobody would notice if the page was loaded again now. */
async function isIdle(): Promise<boolean> {
  if (!window || window.isVisible() || inCall) return false;
  // Something may be half written.
  const busy = `[...document.querySelectorAll('textarea')].some((t) => t.value) || !!document.querySelector('dialog[open]')`;
  return !(await window.webContents.executeJavaScript(busy));
}

/** The app often runs for weeks, and should not stay behind the server or its own updates. */
async function keepUpToDate() {
  if (!(await isIdle())) return;
  if (updates.ready()) {
    remember({ stayHidden: true });
    return install();
  }
  const page = await fetchPage();
  if (page && version && page !== version && (await isIdle())) loadPage();
}

function install() {
  quitting = true;
  updates.install();
}

// The icon next to the clock, which is in the menu bar on a Mac

function updateTray() {
  if (!tray) return;
  if (MAC) tray.setTitle(pings ? String(pings) : '');
  else tray.setImage(pings ? pictures.trayIconWithDot : pictures.trayIcon);
  tray.setToolTip(pings ? `${NAME} (${pings} for you)` : NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open', click: show },
      { label: 'Leave call', visible: inCall, click: () => send({ type: 'hang_up' }) },
      { type: 'separator' },
      {
        label: MAC || LINUX ? 'Open at login' : 'Start with Windows',
        type: 'checkbox',
        checked: startsAtLogin(),
        click: ({ checked }) => setStartsAtLogin(checked),
      },
      { label: 'Restart to update', visible: updates.ready(), click: install },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
}

function createTray() {
  tray = new Tray(pictures.trayIcon);
  // On a Mac, a click opens the menu.
  if (!MAC) tray.on('click', show);
  updateTray();
}

// The start

function preparePermissions() {
  const allowed = ['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen', 'speaker-selection'];
  const { defaultSession } = session;
  defaultSession.setPermissionRequestHandler(async (contents, permission, answer, details) => {
    if (!isServer(contents.getURL()) || !allowed.includes(permission)) return answer(false);
    if (permission !== 'media') return answer(true);
    const { mediaTypes = [] } = details as MediaAccessPermissionRequest;
    if (mediaTypes.includes('audio') && !(await mayRecord('microphone'))) return answer(false);
    if (mediaTypes.includes('video') && !(await mayRecord('camera'))) return answer(false);
    answer(true);
  });
  defaultSession.setPermissionCheckHandler((_, permission, origin) => {
    return isServer(origin) && allowed.includes(permission);
  });
}

/** Only Macs show them, but their keys work everywhere. */
function prepareMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      // Without these, keys such as the one for copying would not work on a Mac.
      ...(MAC ? ([{ role: 'appMenu' }, { role: 'editMenu' }] as const) : []),
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'zoomIn' },
          { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false },
          { role: 'zoomOut' },
          { role: 'resetZoom' },
          { role: 'togglefullscreen' },
          { role: 'toggleDevTools' },
          ...(LINUX ? ([{ role: 'quit', accelerator: 'Ctrl+Q' }] as const) : []),
        ],
      },
      ...(MAC ? ([{ role: 'windowMenu' }] as const) : []),
    ]),
  );
}

/** From elsewhere, such as the window that it was downloaded in, it could not replace itself with newer versions. */
async function moveToApplications(): Promise<boolean> {
  if (!MAC || !app.isPackaged || app.isInApplicationsFolder()) return false;
  const { response } = await dialog.showMessageBox({
    message: `Move ${NAME} to the Applications folder?`,
    detail: 'It can only keep itself up to date from there.',
    buttons: ['Move', 'Not now'],
    cancelId: 1,
  });
  try {
    return response === 0 && app.moveToApplicationsFolder();
  } catch (e) {
    console.warn('Could not move the app:', e);
    return false;
  }
}

async function start() {
  await app.whenReady();
  if (await moveToApplications()) return; // It starts again from there.
  if (LINUX && app.isPackaged) {
    forgetLibraries();
    addToMenu();
  }
  const { defaultSession } = session;
  // The list of signed-in devices recognizes the app by this.
  const agent = defaultSession.getUserAgent().replace(/ (Electron|open-comms|OpenComms)\/\S+/gi, '');
  defaultSession.setUserAgent(`${agent} OpenComms/${app.getVersion()}`);
  preparePermissions();
  preparePicker(defaultSession, () => window);
  prepareMenu();
  ipcMain.on('page', (event, text: string) => {
    const frame = event.senderFrame;
    if (frame && frame === window?.webContents.mainFrame && isServer(frame.url)) receive(JSON.parse(text));
  });

  if (app.isPackaged && !state.startsWithWindows) {
    setStartsAtLogin(true);
    remember({ startsWithWindows: true });
  }
  const hidden = wasOpenedAtLogin() || state.stayHidden === true;
  if (state.stayHidden) remember({ stayHidden: false });
  createTray();
  createWindow(hidden);
  updates.prepare(() => {
    updateTray();
    void keepUpToDate();
  });
  setInterval(() => void keepUpToDate(), 10 * 60_000);
}

app.setAppUserModelId(ID); // For Windows.
if (LINUX) app.setDesktopName(`${ID}.desktop`);
if (app.requestSingleInstanceLock() && !process.argv.includes(QUIT)) {
  app.on('second-instance', (_, args) => {
    if (args.includes(QUIT)) app.quit();
    else if (!args.includes(HIDDEN)) show();
  });
  // A click on the icon in the Dock.
  app.on('activate', show);
  app.on('before-quit', () => (quitting = true));
  // These would no longer lead anywhere.
  app.on('will-quit', notifications.clearAll);
  void start();
} else {
  app.quit();
}
