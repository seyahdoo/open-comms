// Joins a call and tells what it hears of the iPhone there, at http://localhost:9000. The test of
// the app for iPhones is in apps/ios/Tests, which cannot use friend.mjs directly.

import { createServer } from 'node:http';
import { BASE, meet, PASSWORD } from './friend.mjs';

const friend = await meet();
await friend.join();
const phone = await friend.browser.newContext({ baseURL: BASE });
const answer = await phone.request.post('/api/login', { data: { name: 'phone', password: PASSWORD } });
const session = answer.headers()['set-cookie'];
createServer(async (_, response) => {
  const people = await friend.page.locator('.people li').count();
  response.end(JSON.stringify({ session, people, ...(await friend.heard()) }));
}).listen(9000);
console.log('waiting for the phone');
