// Tries the app for Android on an emulator (or a phone for testing) that `adb` can reach, with the
// debug build installed that was made with `-PserverUrl=http://localhost:8080`. See friend.mjs.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android } from '@playwright/test';
import { meet, PASSWORD } from './friend.mjs';

const APP = 'com.seyahdoo.opencomms';
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 1e8 });
const shell = (command) => adb('shell', command);
mkdirSync('results', { recursive: true });

async function until(what, check, seconds = 30) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const found = await check();
    if (found) return found;
    await sleep(1000);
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

const shot = async (name) => device.screenshot({ path: `results/android-${name}.png` });
const notifications = () => shell('dumpsys notification --noredact');
/** 3 is `RING_ID`. */
const isRinging = () => /NotificationRecord\(\w+: pkg=com\.seyahdoo\.opencomms .*\bid=3 /.test(notifications());

/** Presses something outside of the page, such as a button of a notification. */
async function tap(text) {
  let screen = '';
  const find = () => {
    shell('uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; true');
    screen = shell('cat /sdcard/ui.xml');
    const node = screen.match(/<node [^>]*>/g)?.find((n) => {
      // The buttons of notifications also have a picture and invisible marks in their text.
      return n.match(/text="([^"]*)"/)?.[1].replace(/[^a-z ]/gi, '').trim().toLowerCase() === text.toLowerCase();
    });
    const [, left, top, right, bottom] = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) ?? [];
    return node && [(+left + +right) >> 1, (+top + +bottom) >> 1];
  };
  const [x, y] = await until(`"${text}" on the screen`, find).catch((e) => {
    e.message += `, but ${screen.match(/text="[^"]+"/g)}`;
    throw e;
  });
  shell(`input tap ${x} ${y}`);
}

/** The phone is heard all the time, and not only what was still on its way. */
async function expectSound(friend, seconds) {
  const before = await friend.heard();
  await sleep(seconds * 1000);
  const { packets } = await friend.heard();
  const each = (packets - before.packets) / seconds;
  console.log(`     ${each.toFixed(1)} packets a second`);
  assert.ok(each > 20, 'the call is silent');
}

const friend = await meet();
await friend.join();
const [device] = await _android.devices();
device.setDefaultTimeout(60_000);
// Emulators are slow at first, and say so on top of everything.
shell('settings put global hide_error_dialogs 1');
adb('reverse', 'tcp:8080', 'tcp:8080');
for (const name of ['RECORD_AUDIO', 'CAMERA', 'BLUETOOTH_CONNECT', 'POST_NOTIFICATIONS']) {
  shell(`pm grant ${APP} android.permission.${name}`);
}

try {
  const phone = await step('opens the page', async () => {
    shell(`am start -n ${APP}/.MainActivity`);
    const page = await (await device.webView({ pkg: APP })).page();
    await page.getByLabel('Name').fill('phone');
    await page.getByLabel('Password').fill(PASSWORD);
    await shot('sign-in');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Channels', exact: true }).waitFor();
    return page;
  });
  const menu = phone.getByRole('button', { name: 'Channels', exact: true });

  // The app must not stop its service while the system is still starting it.
  await step('survives calls that end right away', async () => {
    const before = shell(`pidof ${APP}`);
    await phone.evaluate(async () => {
      for (let i = 0; i < 60; i++) {
        openCommsApp.postMessage(JSON.stringify({ type: 'call', name: 'Short', microphone: true, earpiece: false }));
        await new Promise((resolve) => setTimeout(resolve, i % 20));
        openCommsApp.postMessage(JSON.stringify({ type: 'call_ended' }));
        await new Promise((resolve) => setTimeout(resolve, (i * 7) % 50));
      }
    });
    await sleep(3000);
    assert.equal(shell(`pidof ${APP}`), before);
    assert.doesNotMatch(shell(`dumpsys activity services ${APP}`), /isForeground=true/);
  });

  await step('goes back to the list of channels', async () => {
    await menu.waitFor();
    shell('input keyevent KEYCODE_BACK');
    await menu.waitFor({ state: 'hidden' });
    await phone.getByRole('button', { name: 'Lounge', exact: true }).first().waitFor();
    await shot('list');
  });

  await step('joins a call', async () => {
    if (await menu.isVisible()) await menu.click();
    await phone.getByRole('button', { name: 'Lounge', exact: true }).first().click();
    await phone.getByRole('button', { name: 'Join voice' }).click({ delay: 800 });
    await until('sound', async () => (await friend.heard()).packets > 0);
    await expectSound(friend, 5);
    await shot('call');
  });

  await step('goes on in the background with the screen off', async () => {
    shell('input keyevent KEYCODE_HOME');
    await sleep(3000);
    shell('input keyevent KEYCODE_SLEEP');
    await sleep(60_000);
    await expectSound(friend, 10);
    // 0x80 is the microphone. Without it, Android would only let silence through.
    const service = shell(`dumpsys activity services ${APP}`);
    assert.match(service, /isForeground=true.*types=0x0*80\b/);
  });

  await step('hangs up from the notification', async () => {
    shell('input keyevent KEYCODE_WAKEUP');
    shell('wm dismiss-keyguard');
    shell('cmd statusbar expand-notifications');
    await sleep(2000);
    await shot('call-notification');
    await tap('Hang Up');
    await until('the end of the call', () => !/isForeground=true/.test(shell(`dumpsys activity services ${APP}`)));
    shell('cmd statusbar collapse');
  });

  await step('turns on notifications', async () => {
    shell(`am start -n ${APP}/.MainActivity`);
    if (await menu.isVisible()) await menu.click();
    await phone.getByRole('button', { name: 'Turn on notifications' }).click();
    const done = phone.getByRole('dialog', { name: 'Notifications' }).getByRole('button', { name: 'Done' });
    await done.or(phone.locator('.toast')).waitFor();
    if (!(await done.isVisible())) throw new Error(await phone.locator('.toast').textContent());
    await done.click();
  });

  await step('shows a message while it is closed', async () => {
    shell('input keyevent KEYCODE_HOME');
    // While these tests are connected to the page, it thinks that it is on screen. So the system
    // ends the app, like it does when it needs the memory.
    await until('the end of the app', () => {
      shell(`am kill ${APP}`);
      return !shell(`pidof ${APP}; true`).trim();
    });
    await sleep(3000);
    await friend.write('Hello phone');
    await until('the notification', () => notifications().includes('Hello phone'), 60);
    shell('cmd statusbar expand-notifications');
    await sleep(1000);
    await shot('message');
    shell('cmd statusbar collapse');
  });

  await step('rings, and declines', async () => {
    await friend.call();
    await until('the ringing', isRinging);
    await sleep(2000);
    await shot('ringing');
    // The notification on top of other apps is a window that `tap` does not see.
    await device.tap({ text: /Decline/ }, { timeout: 10_000 }).catch((e) => {
      console.log(`     by place, because ${e.message.split('\n')[0]}`);
      shell('input tap 306 435');
    });
    await friend.page.getByText('phone declined').waitFor();
    await until('silence', () => !isRinging());
    await friend.hangUp();
  });

  await step('rings on a locked screen, and answers', async () => {
    shell('input keyevent KEYCODE_SLEEP');
    await sleep(6000); // The server counts a caller who is back sooner as the same call.
    await friend.call();
    await until('the ringing', isRinging);
    await sleep(3000);
    await shot('ringing-locked');
    const before = (await friend.heard()).packets;
    await tap('Answer');
    await until('sound', async () => (await friend.heard()).packets > before + 100);
    await sleep(2000);
    await shot('answered');
  });
} catch (e) {
  await shot('problem').catch(() => {});
  console.log(adb('logcat', '-d', '-t', '1500').split('\n').filter((l) => /OpenComms|UP-|AndroidRuntime|FirebaseReceiver|chromium|C2m/.test(l)).slice(-80).join('\n'));
  throw e;
} finally {
  await friend.browser.close();
  await device.close();
}
