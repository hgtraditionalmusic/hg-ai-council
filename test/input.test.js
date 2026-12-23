// Hàng chờ, tệp đính kèm, trang web dùng chung và giọng nói.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { App } from '../src/core/app.js';
import { describeFiles, kindOf, safeName, saveFile } from '../src/core/files.js';
import { findUrls, listing, Material } from '../src/core/material.js';
import { assertSafeArgs } from '../src/core/platform.js';
import { clean, fromInt16, RATE, Speech, louder, splitSpeech } from '../src/core/speech.js';
import { finished, setup } from './fake/setup.js';

const env = setup();
const tick = (ms = 20) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await tick(); assert.ok(ok()); };
// AI giả chạy trong bộ nhớ, trả lời khi được cho phép, để điều khiển đúng thứ tự.
function slow(dir, options = {}) {
  const calls = [];
  const run = ({ agent, prompt, dirs, signal }) => new Promise((resolve) => {
    const c = { agent, prompt, dirs, reply: (r = {}) => resolve({ ok: true, text: `${agent} xong`, sessionId: 's', ms: 1, ...r }) };
    signal.addEventListener('abort', () => resolve({ ok: false, kind: 'cancelled', error: 'Đã dừng.', ms: 1 }));
    calls.push(c);
  });
  const app = new App({ dataDir: path.join(env.root, dir), workspaceDir: path.join(env.root, 'ws'), run, ...options });
  return { app, calls, id: app.createSession(env.project).id };
}

test('gửi thêm khi đang chạy thì xếp hàng và chạy đúng thứ tự', async () => {
  const { app, calls, id } = slow('q1');
  assert.equal(app.send(id, { text: 'một', agents: ['claude'] }).queued, 0);
  assert.equal(app.send(id, { text: 'hai', agents: ['codex'] }).queued, 1);
  assert.equal(app.send(id, { text: 'ba', agents: ['claude'] }).queued, 2);
  app.send(id, { text: 'bỏ', agents: ['claude'] });
  app.unqueue(id, app.session(id).queue[2].id);
  await until(() => calls.length === 1);
  calls[0].reply();
  await until(() => calls.length === 2);
  assert.equal(calls[1].agent, 'codex');
  calls[1].reply();
  await until(() => calls.length === 3);
  calls[2].reply();
  await until(() => app.session(id).status === 'idle');
  assert.deepEqual(app.session(id).messages.filter((m) => m.role === 'user').map((m) => m.text), ['một', 'hai', 'ba']);
  app.close();
});

test('bấm dừng thì hàng chờ nằm yên tới khi người dùng cho chạy tiếp', async () => {
  const { app, calls, id } = slow('q2');
  app.send(id, { text: 'một', agents: ['claude'] });
  app.send(id, { text: 'hai', agents: ['claude'] });
  await until(() => calls.length === 1);
  app.stop(id);
  await until(() => app.session(id).status === 'idle');
  await tick();
  assert.equal(calls.length, 1);
  app.resumeQueue(id);
  await until(() => calls.length === 2);
  // AI hỏng thì không đốt tiếp các yêu cầu sau.
  app.send(id, { text: 'ba', agents: ['claude'] });
  calls[1].reply({ ok: false, kind: 'quota', error: 'hết lượt' });
  await until(() => app.session(id).paused);
  await tick();
  assert.equal(calls.length, 2);
  app.close();
});

test('hàng chờ không nhảy qua phương án đang chờ duyệt', async () => {
  const { app, calls, id } = slow('q3');
  const s = app.session(id);
  app.send(id, { text: 'một', agents: ['claude'] });
  app.send(id, { text: 'hai', agents: ['claude'] });
  await until(() => calls.length === 1);
  s.messages.push({ id: 'pa', role: 'result', kind: 'plan', text: 'x', agreed: false, tasks: [] });
  s.pending = { why: 'chờ', plan: { plan: 'x', tasks: [] }, team: ['claude'] };
  calls[0].reply();
  await until(() => s.status === 'waiting');
  await tick();
  assert.equal(calls.length, 1);
  assert.throws(() => app.resumeQueue(id), /duyệt/);
  app.reject(id);
  assert.equal(s.pending, null);
  assert.equal(s.messages.find((m) => m.id === 'pa').decision, 'bo');
  await until(() => calls.length === 2);
  app.close();
});

test('mở lại ứng dụng thì hàng chờ còn nguyên và không tự chạy', async () => {
  const { app, calls, id } = slow('q4');
  app.send(id, { text: 'một', agents: ['claude'] });
  app.send(id, { text: 'hai', agents: ['claude'] });
  await until(() => calls.length === 1);
  app.close();
  await tick(50);
  const again = slow('q4');
  const s = again.app.session(id);
  assert.equal(s.queue.length, 1);
  assert.equal(s.paused, true);
  assert.equal(again.calls.length, 0);
  again.app.close();
});

test('tệp đính kèm tới được AI, video có khung hình và lời nói', async () => {
  const openMedia = async (_f, { video }) => ({ seconds: 65, frames: video ? [{ at: 5, data: Buffer.from('jpg') }] : [], samples: new Float32Array(RATE), note: '' });
  const { app, calls, id } = slow('f1', { openMedia });
  Object.defineProperty(app.speech, 'ready', { value: true });
  app.speech.transcribe = async () => 'xin chào anh';
  const img = await app.attach(id, '../../ảnh lớp.png', Readable.from([Buffer.from('x')]));
  const vid = await app.attach(id, 'buổi học.mp4', Readable.from([Buffer.from('y')]));
  app.send(id, { text: '', files: [img.id, vid.id, 'lạ', '__proto__'], agents: ['claude'] });
  await until(() => calls.length === 1);
  const { prompt, dirs } = calls[0];
  assert.match(prompt, /ảnh lớp\.png \(ảnh/);
  assert.match(prompt, /Dài 1:05[\s\S]*0:05 .*khung-1\.jpg[\s\S]*xin chào anh/);
  assert.equal(dirs.length, 1);
  assert.ok(app.session(id).files[img.id].path.startsWith(dirs[0] + path.sep));
  calls[0].reply();
  await until(() => app.session(id).status === 'idle');
  app.deleteSession(id);
  assert.ok(!fs.existsSync(dirs[0]));
  app.close();
});

test('tên tệp lạ được làm sạch, tệp quá lớn bị bỏ', async () => {
  for (const [a, b] of [['..\\..\\x.txt', 'x.txt'], ['a%PATH%&b".md', 'a_PATH__b_.md'], ['', 'tep'], ['..', 'tep']]) assert.equal(safeName(a), b);
  assert.ok(safeName(`${'a'.repeat(300)}.mp4`).length < 100);
  assert.deepEqual(['a.MOV', 'b.jpeg', 'c.m4a', 'd.docx'].map(kindOf), ['video', 'image', 'audio', 'file']);
  const dir = path.join(env.root, 'big');
  await assert.rejects(saveFile(dir, 'x', Readable.from([Buffer.alloc(20)]), 10), /2 GB/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(describeFiles([]), '');
});

test('nhận ra địa chỉ web nhưng không nhầm tên tệp và email', () => {
  assert.deepEqual(findUrls('xem hgmas.vn, rồi https://hgmas.vn/bang-gia/. Và www.a.com/x?y=1!'), ['https://hgmas.vn/', 'https://hgmas.vn/bang-gia/', 'https://www.a.com/x?y=1']);
  assert.deepEqual(findUrls('sửa README.md, app.js, src/main.py và gửi a@hgmas.vn, bản 1.2.3'), []);
});

const fakeView = (log) => async (url, { index }) => {
  log.push(url);
  return { url, title: `T${index}`, description: '', text: 'chữ', images: [`/x/${index}.jpg`], problems: [], links: ['https://hgmas.vn/a', 'https://hgmas.vn/a/#top', 'https://hgmas.vn/b.pdf', 'https://evil.com/', 'https://hgmas.vn/c'] };
};

test('mở trang người dùng nhắc và trang cùng website, không đi theo liên kết ra ngoài', async () => {
  const log = [];
  const m = new Material({ folder: env.project, dir: path.join(env.root, 'web1'), view: fakeView(log) });
  await m.open('Xem hgmas.vn giúp tôi');
  assert.deepEqual(log, ['https://hgmas.vn/', 'https://hgmas.vn/a', 'https://hgmas.vn/c']);
  const got = await m.more(['CAN_XEM: https://hgmas.vn/d\nCAN_XEM: https://evil.com/x\nCAN_XEM: http://127.0.0.1:4717/', 'CAN_XEM: https://hgmas.vn/d/']);
  assert.deepEqual(got.map((p) => p.url), ['https://hgmas.vn/d']);
  assert.match(m.text('claude'), /\[4\] https:\/\/hgmas\.vn\/d/);
});

test('AI không đọc được tệp thì được gửi kèm nội dung, không lộ tệp bí mật', () => {
  const dir = path.join(env.root, 'lộ');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.md'), 'nội dung a');
  fs.writeFileSync(path.join(dir, '.env'), 'KHOA=1');
  const m = new Material({ folder: dir, dir: path.join(env.root, 'w') });
  assert.equal(listing(dir), 'a.md');
  assert.match(m.text('hermes'), /nội dung a/);
  assert.ok(!m.text('claude').includes('nội dung a'));
  assert.ok(!m.text('hermes').includes('KHOA'));
});

test('cả nhóm cùng nhận trang web, biết quyền của nhau, và lời nhắc được giao kèm', async () => {
  const log = [];
  process.env.FAKE_LOOK = 'https://hgmas.vn/them';
  const app = new App({ dataDir: path.join(env.root, 'c1'), viewPage: fakeView(log) });
  const { id } = app.createSession(env.project);
  const f = finished(app);
  app.send(id, { text: 'sửa theo hgmas.vn', mode: 'council', agents: ['codex', 'hermes'] });
  const s = await f;
  delete process.env.FAKE_LOOK;
  assert.equal(s.messages.at(-1).kind, 'report', s.messages.at(-1).text);
  assert.ok(log.includes('https://hgmas.vn/them'));
  const calls = env.calls();
  assert.ok(calls.every((c) => c.prompt.includes('<kha_nang>') && (c.prompt.includes('<trang_web>') || /Hãy biểu quyết/.test(c.prompt))));
  const tasks = calls.filter((c) => c.prompt.includes('<viec_cua_ban'));
  assert.ok(tasks.length && tasks.every((c) => c.prompt.includes('nhắc từ')));
  assert.ok(tasks.find((c) => c.tool === 'codex').args.includes('sandbox_workspace_write.network_access=true'));
  app.close();
});

test('chỉ đường dẫn sau --add-dir mới được có khoảng trắng', () => {
  assertSafeArgs(['--add-dir', path.resolve('/tmp/HG Hoi Dong AI/tệp')]);
  for (const bad of [['--model', '/a b'], ['--add-dir', 'a b'], ['--add-dir', path.resolve('/x&calc')], ['--add-dir', path.resolve('/x"y')]]) assert.throws(() => assertSafeArgs(bad));
});

test('cắt tiếng nói: không mất tiếng, không đoạn nào quá 30 giây, bỏ khoảng lặng', () => {
  const x = new Float32Array(RATE * 100);
  for (let i = 0; i < x.length; i++) { const t = i / RATE; if (t > 5 && t < 90 && t % 7 > 0.6) x[i] = Math.sin(i) * 0.2; }
  const parts = splitSpeech(x);
  assert.ok(parts.every(([a, b]) => b > a && b - a <= RATE * 30));
  const covered = (i) => parts.some(([a, b]) => i >= a && i < b);
  for (let i = 0; i < x.length; i += 100) if (Math.abs(x[i]) > 0.1) assert.ok(covered(i), `mất tiếng ở ${i / RATE}`);
  assert.deepEqual(splitSpeech(new Float32Array(RATE * 40)), []);
  assert.equal(clean('HG Music lan tỏa đam mê. HG Music lan tỏa đam mê.'), 'HG Music lan tỏa đam mê.');
  assert.deepEqual([...fromInt16(Buffer.from([0, 128, 0, 64]))], [-1, 0.5]);
});

test('bộ nhận giọng: tệp sai mã kiểm tra bị bỏ, đúng thì dùng được', async () => {
  const good = Buffer.from('bộ nhận giọng');
  const model = [{ name: 'm.onnx', size: good.length, sha256: crypto.createHash('sha256').update(good).digest('hex') }];
  let data = Buffer.from('bộ nhận giọnX');
  const seen = [];
  const start = () => { let f; return { send: (m) => queueMicrotask(() => f({ id: m.id, text: ' chào ' })), onMessage: (x) => { f = x; }, onExit() {}, kill() {} }; };
  const sp = new Speech({ dir: path.join(env.root, 'giọng'), model, start, onChange: () => seen.push(sp.progress), fetchFn: async () => new Response(gzipSync(data)) });
  await sp.install();
  assert.match(sp.error, /mã kiểm tra/);
  assert.equal(sp.ready, false);
  data = good;
  await sp.install();
  assert.equal(sp.ready, true);
  assert.ok(seen.includes(100));
  assert.equal(await sp.transcribe(new Float32Array(RATE).fill(0.1)), 'chào');
  sp.close();
});

test('nói nhỏ được nâng tiếng, nói to giữ nguyên, im lặng không bị khuếch đại vô hạn', () => {
  const tone = (a) => Float32Array.from({ length: 16000 }, (_, i) => a * Math.sin(i / 5));
  const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak(louder(tone(0.01))) > 0.1);
  assert.equal(peak(louder(tone(0.5))), peak(tone(0.5)));
  assert.equal(peak(louder(new Float32Array(16000))), 0);
  assert.ok(peak(louder(Float32Array.from([...tone(0.01), 1]))) <= 1);
});
