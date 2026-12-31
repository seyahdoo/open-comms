// Someone on a computer whom the app in these tests talks to. The app signs in as `phone`.
// Run by itself, it joins a call and tells what it hears at http://localhost:9000, for tests that cannot use this file directly.
//
// Needs a new server at BASE_URL, and INVITE from `open-comms invite`.

import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

export const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
export const PASSWORD = 'correct horse battery';

async function register(context, name, invite) {
  const response = await context.request.post('/api/register', {
    data: { name, password: PASSWORD, invite },
  });
  if (response.status() !== 201) throw new Error(`${name}: ${await response.text()}`);
}

export async function meet() {
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL,
    executablePath: process.env.BROWSER_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const context = await browser.newContext({ baseURL: BASE });
  await context.addInitScript(() => {
    // The microphone of the test browser beeps, which would be taken out as noise.
    const settings = { mode: 'open', noise: 'basic', ducking: false, comfort: false };
    localStorage.setItem('sound-settings', JSON.stringify(settings));
    window.connections = [];
    const Original = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Original {
      constructor(config) {
        super(config);
        window.connections.push(this);
      }
    };
  });
  await register(context, 'friend', process.env.INVITE);
  const [guild] = await (await context.request.get('/api/guilds')).json();
  const { code } = await (await context.request.post(`/api/guilds/${guild.id}/invites`)).json();
  const phone = await browser.newContext({ baseURL: BASE });
  await register(phone, 'phone', code);
  const { id } = await (await phone.request.get('/api/me')).json();
  await phone.close();
  const channels = await (await context.request.get('/api/channels')).json();
  const general = channels.find((c) => c.name === 'general').id;
  const chat = await context.request.post('/api/chats', { data: { people: [id] } });
  const direct = (await chat.json()).id;

  const page = await context.newPage();
  await page.goto('/');

  return {
    browser,
    page,
    async join() {
      await page.getByRole('button', { name: 'Lounge', exact: true }).first().click();
      await page.getByRole('button', { name: 'Join voice' }).click();
      await page.locator('.voice-status strong', { hasText: /^Connected$/ }).waitFor();
    },
    write: (body) => context.request.post(`/api/channels/${general}/messages`, { data: { body } }),
    /** Calls the phone in a conversation of their own. */
    async call() {
      await page.goto(`/#channel=${direct}`);
      await page.reload();
      await page.getByRole('button', { name: 'Call', exact: true }).click();
    },
    hangUp: () => page.getByRole('button', { name: /^Leave/ }).first().click(),
    /** What has arrived so far from the phone. */
    heard: () =>
      page.evaluate(async () => {
        const sum = { packets: 0, energy: 0 };
        for (const pc of window.connections) {
          if (pc.connectionState === 'closed') continue;
          (await pc.getStats()).forEach((s) => {
            if (s.type !== 'inbound-rtp' || s.kind !== 'audio') return;
            sum.packets += s.packetsReceived;
            sum.energy += s.totalAudioEnergy ?? 0;
          });
        }
        return sum;
      }),
  };
}

if (process.argv[1] === import.meta.filename) {
  const friend = await meet();
  await friend.join();
  createServer(async (_, response) => response.end(JSON.stringify(await friend.heard()))).listen(9000);
  console.log('waiting for the phone');
}
