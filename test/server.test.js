import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { App } from '../src/core/app.js';
import { Pairing, Server } from '../src/core/server.js';
import { Telegram } from '../src/core/telegram.js';
import { finished, setup } from './fake/setup.js';

const env = setup();
const run = async ({ agent, prompt }) => ({ ok: true, text: `${agent}: ${prompt}`, sessionId: 's', ms: 1 });
const app = new App({ dataDir: path.join(env.root, 'srv'), run, workspaceDir: path.join(env.root, 'ws') });
const server = new Server(app, { port: 0 });
await server.start();
after(() => { app.close(); server.stop(); });

const call = (method, url, { cookie, headers = {}, data } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: server.port, method, path: url, headers: { ...(cookie ? { Cookie: `hg=${cookie}` } : {}), ...headers } }, (res) => {
    let b = '';
    res.on('data', (d) => { b += d; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: () => JSON.parse(b), text: b }));
  });
  req.on('error', reject);
  req.end(data ? JSON.stringify(data) : undefined);
});
const local = (m, u, data) => call(m, u, { cookie: server.token, data });

test('không có khoá thì không đọc được gì', async () => {
  for (const u of ['/api/state', '/api/events', '/api/sessions/x']) assert.equal((await call('GET', u)).status, 401);
  assert.equal((await call('GET', '/api/state', { cookie: 'a'.repeat(64) })).status, 401);
  assert.equal((await local('GET', '/api/state')).status, 200);
});

test('chặn trang lạ và tên miền lạ', async () => {
  assert.equal((await call('GET', '/api/state', { cookie: server.token, headers: { Host: 'evil.com' } })).status, 403);
  assert.equal((await call('POST', '/api/sessions', { cookie: server.token, headers: { Origin: 'https://evil.com' }, data: {} })).status, 403);
});

test('không đọc được tệp ngoài thư mục giao diện', async () => {
  for (const u of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/src/cli.js', '/style.css/..%5c..%5cpackage.json']) assert.notEqual((await call('GET', u)).status, 200, u);
  assert.equal((await call('GET', '/')).status, 200);
});

test('mã ghép đôi dùng một lần, sai năm lần thì huỷ', () => {
  const p = new Pairing();
  assert.equal(p.redeem(undefined), false);
  let code = p.create();
  assert.ok(p.redeem(code.toLowerCase()));
  assert.ok(!p.redeem(code));
  code = p.create();
  for (let i = 0; i < 5; i++) assert.ok(!p.redeem('SAI'));
  assert.ok(!p.redeem(code));
});

test('điện thoại ghép đôi rồi ra lệnh được nhưng không đổi được cài đặt', async () => {
  app.settings.remote.enabled = true;
  const code = server.pairing.create();
  const paired = await call('POST', '/api/pair', { data: { code, name: 'iPhone' } });
  assert.equal(paired.status, 200);
  const cookie = /hg=([0-9a-f]+)/.exec(paired.headers['set-cookie'][0])[1];
  const phone = (m, u, data) => call(m, u, { cookie, data });
  const st = (await phone('GET', '/api/state')).json();
  assert.equal(st.local, false);
  assert.equal(st.settings.devices, undefined);
  assert.equal((await phone('POST', '/api/settings', { autoExecute: false })).status, 400);
  assert.equal((await phone('POST', '/api/pair-code', {})).status, 400);
  assert.equal((await phone('POST', '/api/telegram', { enabled: true })).status, 400);
  assert.equal((await phone('POST', '/api/sessions', { folder: env.project })).status, 400);
  const { id } = (await phone('POST', '/api/sessions', {})).json();
  assert.equal((await phone('POST', `/api/sessions/${id}/level`, { level: 'full' })).status, 400);
  const f = finished(app);
  assert.equal((await phone('POST', `/api/sessions/${id}/send`, { text: 'chào', agents: ['claude'] })).status, 200);
  await f;
  assert.equal((await phone('GET', `/api/sessions/${id}`)).json().messages.at(-1).text, 'claude: chào');
  // Gỡ thiết bị hoặc tắt điều khiển từ xa thì mất quyền ngay
  app.settings.remote.enabled = false;
  assert.equal((await phone('GET', '/api/state')).status, 401);
  app.settings.remote.enabled = true;
  await local('POST', `/api/devices/${app.settings.devices[0].id}/remove`, {});
  assert.equal((await phone('GET', '/api/state')).status, 401);
  app.settings.remote.enabled = false;
});

test('tên model lạ bị từ chối', async () => {
  assert.equal((await local('POST', '/api/settings', { models: { codex: 'x & calc' } })).status, 400);
  assert.equal((await local('POST', '/api/settings', { models: { codex: 'gpt-6-astra' } })).status, 200);
});

test('Telegram: người lạ không được trả lời, người đã ghép thì ra lệnh được', async () => {
  const sent = [];
  const fetchFn = async (url, o) => { sent.push(JSON.parse(o.body)); return { json: async () => ({ ok: true, result: [] }) }; };
  const tg = new Telegram(app, { secrets: { get: async () => 't', set: async () => {} }, fetchFn });
  const msg = (id, text, extra = {}) => tg.handle({ chat: { id, type: 'private' }, text, date: Date.now() / 1000, ...extra });
  await msg(1, '/claude xoá hết');
  await msg(1, '/ghep SAISAI');
  assert.equal(sent.length, 0);
  await msg(7, `/ghep ${tg.pairing.create()}`);
  assert.match(sent.at(-1).text, /Đã ghép đôi/);
  assert.equal(tg.pairing.redeem('x'), false);
  await msg(8, `/start ${tg.pairing.create()}`); // bấm Start từ liên kết hoặc mã QR
  assert.deepEqual([sent.at(-1).chat_id, /Đã ghép đôi/.test(sent.at(-1).text)], [8, true]);
  await msg(9, '/start');
  assert.equal(sent.at(-1).chat_id, 8);
  await msg(7, '/claude cũ', { date: 1 });
  assert.match(sent.at(-1).text, /máy đang tắt/);
  const f = finished(app);
  await msg(7, '/codex việc mới');
  await f;
  await new Promise((r) => { setTimeout(r, 50); });
  assert.ok(sent.some((s) => s.chat_id === 7 && /codex: việc mới/.test(s.text)), JSON.stringify(sent));
});
