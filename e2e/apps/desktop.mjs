// Tries the app for Windows, Macs and Linux. See friend.mjs for what it needs.
//
// APP is the installed program. Without it, this uses what `npm run build` made in apps/desktop.
// On Linux, start it with `xvfb-run -a dbus-run-session`, or inside Wayland. It also needs xdotool.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from '@playwright/test';
import { BASE, meet, PASSWORD } from './friend.mjs';
import { startDesktop } from './linux-desktop.mjs';

const { APP } = process.env;
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const linux = process.platform === 'linux';
const wayland = linux && !!process.env.WAYLAND_DISPLAY;
const source = join(import.meta.dirname, '../../apps/desktop');
mkdirSync('results', { recursive: true });

async function until(what, check, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`Waited in vain: ${what}`);
}

async function step(name, action) {
  try {
    const result = await action();
    console.log(`ok   ${name}`);
    return result;
  } catch (e) {
    console.log(`FAIL ${name}`);
    throw e;
  }
}

const powershell = (script) =>
  execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });

const program = APP ?? createRequire(join(source, 'package.json'))('electron');

const options = (server, ...args) => ({
  args: [
    ...(APP ? [] : [source]),
    ...(linux && process.getuid() === 0 ? ['--no-sandbox'] : []),
    `--user-data-dir=${mkdtempSync(join(tmpdir(), 'open-comms-'))}`,
    '--use-fake-device-for-media-stream',
    ...args,
  ],
  env: { ...process.env, OPEN_COMMS_SERVER: server },
});

async function start(server) {
  const app = await _electron.launch({ executablePath: program, ...options(server) });
  app.process().stderr.on('data', (text) => process.env.VERBOSE && process.stderr.write(text));
  // Remembers the notifications, because there is no other way to click them.
  await app.evaluate(({ Notification }) => {
    globalThis.shown = [];
    const { show } = Notification.prototype;
    Notification.prototype.show = function () {
      globalThis.shown.push(this);
      show.call(this);
    };
  });
  return app;
}

await step('waits for the server when it cannot be reached', async () => {
  const app = await start('http://localhost:8099');
  const page = await app.firstWindow();
  await page.getByText('cannot be reached').waitFor();
  const server = createServer((_, answer) => answer.end('<p>Here I am</p>')).listen(8099);
  await page.getByText('Here I am').waitFor();
  await app.close();
  server.closeAllConnections();
  server.close();
});

// Not with Playwright, under which every page believes that it is on screen.
await step('starts hidden with the computer', async () => {
  const asked = [];
  const server = createServer((request, answer) => {
    asked.push(request.url);
    answer.end(`<script>setTimeout(() => fetch('/' + document.visibilityState), 1000)</script>`);
  }).listen(8099);
  const { args, env } = options('http://localhost:8099', '--hidden');
  const app = spawn(program, args, { env });
  await until('the page', () => asked.some((url) => /visible|hidden/.test(url)));
  assert.ok(asked.includes('/hidden'), 'it believes that it is on screen');
  app.kill();
  server.closeAllConnections();
  server.close();
});

const desktop = linux ? await startDesktop() : undefined;
const friend = await meet();
await friend.join();
const app = await start(BASE);
const page = await app.firstWindow();
page.setDefaultTimeout(10_000);
const shot = (name) => page.screenshot({ path: `results/desktop-${name}.png` });
const isVisible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
/** Tells the page what it would notice by itself without Playwright. */
const setHidden = (hidden) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
const closeWindow = async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await isVisible(), false);
  await setHidden(true);
};
/** What the last notifications say. */
const shown = () => app.evaluate(() => globalThis.shown.map((n) => `${n.title}: ${n.body}`));
/** Does what happens when someone uses the last notification. */
const use = (event, details = {}) => {
  // The real way, which the other systems offer to nobody.
  if (desktop) return desktop.click(event === 'action' ? ['Answer', 'Decline'][details.actionIndex] : undefined);
  return app.evaluate((_, [event, details]) => globalThis.shown.at(-1).emit(event, details), [event, details]);
};
/** What the system itself shows. */
const inSystem = () => {
  if (desktop) return desktop.notifications().map((n) => `${n.title}: ${n.body} ${n.actions}`).join('\n');
  if (mac) {
    return app.evaluate(async ({ Notification }) => {
      const all = await Notification.getHistory();
      return all.map((n) => `${n.title}: ${n.body}`).join('\n');
    });
  }
  return powershell(`
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('com.seyahdoo.opencomms') |
      ForEach-Object { $_.Content.GetXml() }`);
};
/** Presses or releases the key for push to talk, without the app in front. */
const press = (down) => {
  if (wayland) return desktop.press(down);
  if (linux) return execFileSync('xdotool', [down ? 'keydown' : 'keyup', 'grave']);
  if (mac) {
    return execFileSync('osascript', ['-l', 'JavaScript', '-e', `
      ObjC.import('CoreGraphics');
      $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent($(), 0x32, ${down}));`]);
  }
  return powershell(`
    Add-Type -Name Keys -Namespace Native -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra); [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint code, uint kind);'
    [Native.Keys]::keybd_event([Native.Keys]::MapVirtualKeyW(0x29, 3), 0x29, ${down ? 0 : 2}, [UIntPtr]::Zero)`);
};
/** Uses a button of the window that asks what to share, which closes it. */
const choose = (picker, name) =>
  Promise.all([
    picker.waitForEvent('close'),
    // The window can be gone before Playwright is done with the click.
    picker.getByRole('button', { name }).click().catch((e) => {
      if (!/has been closed/.test(e.message)) throw e;
    }),
  ]);
/** The test microphone beeps once a second. Everything below is as good as silent. */
const QUIET = 0.0001;
/** How loud the app is for the friend. */
const energy = async () => {
  const before = await friend.heard();
  await sleep(2000);
  return (await friend.heard()).energy - before.energy;
};

try {
  await step('signs in', async () => {
    await page.evaluate(() => {
      // The test microphone would be taken out as noise, or as an echo of the friend's.
      const settings = { mode: 'open', noise: 'off', echo: false, gain: false, ducking: false, comfort: false };
      localStorage.setItem('sound-settings', JSON.stringify(settings));
    });
    await page.reload();
    await page.getByLabel('Name').fill('phone');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Notification settings' }).waitFor();
    await shot('chat');
  });

  await step('joins a call', async () => {
    await page.getByRole('button', { name: 'Lounge', exact: true }).first().click();
    await page.getByRole('button', { name: 'Join voice' }).click({ delay: 800 });
    await until('sound', async () => (await energy()) > QUIET);
  });

  // With Wayland, the desktop itself asks what to share.
  if (!wayland) await step('shares a screen', async () => {
    const opened = app.waitForEvent('window');
    await page.getByRole('button', { name: 'Share screen' }).first().click();
    const picker = await opened;
    await picker.locator('section label').first().waitFor();
    await picker.screenshot({ path: 'results/desktop-picker.png' });
    // Computers without a sound card, such as those of GitHub, have nothing to listen to.
    if (linux) assert.equal(await picker.locator('#sound').isVisible(), false);
    else if (!process.env.SOUND) await picker.locator('#sound').uncheck();
    await choose(picker, 'Share');
    await page.getByRole('button', { name: 'Stop sharing' }).first().waitFor();
    const video = friend.page.getByLabel(/phone.*screen/i).first();
    await video.waitFor();
    await until('a picture', () => video.evaluate((v) => v.videoWidth > 100));
    await shot('sharing');
    await page.getByRole('button', { name: 'Stop sharing' }).first().click();
  });

  if (!wayland) await step('does not share when the choice is cancelled', async () => {
    const opened = app.waitForEvent('window');
    await page.getByRole('button', { name: 'Share screen' }).first().click();
    const picker = await opened;
    await picker.locator('section label').first().waitFor();
    await choose(picker, 'Cancel');
    await sleep(500);
    assert.equal(await page.getByRole('button', { name: 'Stop sharing' }).count(), 0);
  });

  await step('goes on when the window is closed', async () => {
    await closeWindow();
    assert.match((await shown()).at(-1), /keeps running/);
    await sleep(5000);
    assert.ok((await energy()) > QUIET, 'the call is silent');
  });

  await step('hears the key for push to talk from another window', async () => {
    await page.evaluate(() => document.querySelector('button[aria-label="Sound settings"]').click());
    await page.evaluate(() => {
      [...document.querySelectorAll('input[name=mode]')].at(-1).click();
    });
    await sleep(1500);
    if (wayland) assert.equal(desktop.key(), 'grave');
    const silent = await energy();
    press(true);
    await sleep(500);
    const loud = await energy();
    press(false);
    console.log(`     ${silent} before, ${loud} while held`);
    assert.ok(silent < QUIET && loud > QUIET);
    // The end of a beep can still be on its way to the friend.
    await until('silence', async () => (await energy()) < QUIET, 5);
    await page.evaluate(() => {
      document.querySelectorAll('input[name=mode]')[0].click();
      document.querySelector('dialog[open]').close();
    });
  });

  await step('shows a message, which opens the window', async () => {
    await friend.write('Hello computer');
    await until('the notification', async () => /Hello computer/.test((await shown()).at(-1)));
    if (APP || desktop) await until('the notification in the system', async () => /Hello computer/.test(await inSystem()));
    await use('click');
    await until('the window', isVisible);
    await setHidden(false);
    await page.getByText('Hello computer').first().waitFor();
    const before = (await shown()).length;
    await friend.write('Seen anyway');
    await page.getByText('Seen anyway').first().waitFor();
    await sleep(1000);
    assert.equal((await shown()).length, before);
  });

  await page.getByRole('button', { name: /^Leave/ }).first().click();
  await closeWindow();

  await step('rings, and declines', async () => {
    await friend.call();
    await until('the call', async () => /friend is calling/.test((await shown()).at(-1)));
    // On a Mac, Electron does not say which buttons it has.
    const call = mac ? /friend is calling/ : /friend is calling[^]*Decline/;
    if (APP || desktop) await until('the call in the system', async () => call.test(await inSystem()));
    const file = join(process.cwd(), 'results/desktop-ringing.png');
    if (mac) execFileSync('screencapture', [file]);
    if (windows) {
      powershell(`
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $all = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $picture = New-Object System.Drawing.Bitmap $all.Width, $all.Height
        [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($all.Location, [System.Drawing.Point]::Empty, $all.Size)
        $picture.Save('${file}')`);
    }
    await use('action', { actionIndex: 1 });
    await friend.page.getByText('phone declined').waitFor();
    assert.equal(await isVisible(), false);
    await friend.hangUp();
  });

  await step('rings, and answers', async () => {
    await sleep(6000); // The server counts a caller who is back sooner as the same call.
    const before = (await shown()).length;
    await friend.call();
    await until('the call', async () => (await shown()).slice(before).some((n) => /friend is calling/.test(n)));
    await use('action', { actionIndex: 0 });
    await until('the window', isVisible);
    await setHidden(false);
    await until('sound', async () => (await energy()) > QUIET);
    await shot('answered');
    if (mac) execFileSync('screencapture', ['results/desktop-screen.png']);
  });
} catch (e) {
  await shot('problem').catch(() => {});
  console.log(await shown().catch(() => 'The app has ended'));
  if (APP || desktop) console.log(await inSystem());
  throw e;
} finally {
  await friend.browser.close();
  await app.close();
  desktop?.close();
}
