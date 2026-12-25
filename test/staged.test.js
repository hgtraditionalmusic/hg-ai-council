// Hai tầng: ChatGPT và Gemini bàn, các AI còn lại nghiệm thu, làm và kiểm tra.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { AGENTS, geminiByKey } from '../src/core/agents.js';
import { App } from '../src/core/app.js';
import { askGemini } from '../src/core/gemini.js';
import { resetAt, runAgent } from '../src/core/runner.js';
import { finished, setup } from './fake/setup.js';

const env = setup();
const TEAM = ['chatgpt', 'gemini', 'claude', 'codex', 'antigravity'];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  geminiByKey(false);
  for (const k of ['FAKE_AGREE', 'FAKE_REJECT', 'FAKE_QUOTA']) delete process.env[k];
});

async function ask(name, { text = 'tạo tệp', level = 'work', agents = TEAM, thinking, given, secrets, before = () => {} } = {}) {
  // gap 0: khoảng nghỉ giữa hai lần mở cùng một CLI chỉ cần cho CLI thật.
  const app = new App({ dataDir: path.join(env.data, name), workspaceDir: env.root, secrets, run: (o) => runAgent({ ...o, gap: 0 }) });
  await before(app);
  const { id } = app.createSession(env.project);
  app.setLevel(id, level);
  const from = fs.existsSync(process.env.FAKE_LOG) ? env.calls().length : 0;
  const f = finished(app);
  app.send(id, { text, mode: 'council', agents, given, thinking });
  const s = await f;
  const by = (phase) => s.messages.filter((m) => m.phase === phase).map((m) => m.agent);
  return { app, id, s, by, last: s.messages.at(-1), calls: env.calls().slice(from) };
}

test('chỉ ChatGPT và Gemini bàn, các AI còn lại nghiệm thu rồi làm', async () => {
  const { app, s, by, last } = await ask('hai-tang');
  assert.deepEqual([by('propose'), by('plan'), by('vote')], [['chatgpt', 'gemini'], ['chatgpt'], ['gemini']]);
  assert.deepEqual(by('accept'), ['claude', 'codex', 'antigravity']);
  assert.ok([...by('task'), ...by('review')].every((a) => AGENTS[a].worker));
  assert.equal(last.kind, 'report');
  assert.equal(last.ok, true);
  const order = s.messages.filter((m) => m.phase).map((m) => m.phase);
  assert.deepEqual(order.toSorted((a, b) => ['propose', 'plan', 'vote', 'accept', 'task', 'review'].indexOf(a) - ['propose', 'plan', 'vote', 'accept', 'task', 'review'].indexOf(b)), order);
  app.close();
});

test('hai AI bàn chưa đồng ý thì sửa phương án một lần rồi mới đưa nghiệm thu', async () => {
  process.env.FAKE_REJECT = 'Hãy biểu quyết';
  const { app, by, s, last } = await ask('ban-lai');
  assert.deepEqual([by('plan').length, by('vote').length, by('accept').length], [2, 2, 3]);
  assert.match(s.messages.find((m) => m.kind === 'plan').text, /đã sửa/);
  assert.equal(last.kind, 'report');
  app.close();
});

test('nghiệm thu bác bỏ thì nhóm bàn sửa một lần, vẫn bác bỏ thì chờ duyệt chứ không tự làm', async () => {
  process.env.FAKE_REJECT = 'Hãy nghiệm thu';
  const ok = await ask('nghiem-thu-1');
  assert.deepEqual([ok.by('plan').length, ok.by('accept').length, ok.last.kind], [2, 6, 'report']);
  ok.app.close();
  process.env.FAKE_AGREE = 'no';
  for (const level of ['work', 'full']) {
    const no = await ask(`nghiem-thu-2-${level}`, { level });
    assert.deepEqual([no.by('plan').length, no.by('accept').length, no.by('task').length, no.s.status], [3, 6, 0, 'waiting']);
    const f = finished(no.app);
    no.app.approve(no.id);
    assert.equal((await f).messages.at(-1).kind, 'report');
    no.app.close();
  }
});

test('câu hỏi hoặc phiên chỉ đọc thì không tốn lượt nghiệm thu', async () => {
  const q = await ask('hoi', { text: 'một câu hỏi' });
  assert.deepEqual([q.by('accept'), q.last.kind, q.s.status, q.calls.length], [[], 'plan', 'idle', 4]);
  q.app.close();
  const r = await ask('doc', { level: 'read' });
  assert.deepEqual([r.by('accept'), r.by('task'), r.s.status], [[], [], 'idle']);
  r.app.close();
});

test('một AI bàn hết lượt thì AI kia bàn tiếp, AI làm hết lượt thì AI khác làm', async () => {
  process.env.FAKE_QUOTA = 'agy';
  const one = await ask('con-mot');
  // Antigravity ăn chung lượt với Gemini nên bị bỏ qua luôn, không mở CLI thêm lần nào.
  assert.deepEqual([one.by('propose'), one.by('vote'), one.by('accept'), one.last.kind], [['chatgpt', 'gemini'], [], ['claude', 'codex'], 'report']);
  assert.equal(one.calls.filter((c) => c.tool === 'agy').length, 1);
  assert.ok(one.app.agents().find((a) => a.id === 'antigravity').out);
  // Gọi thử được thì cả hai lại vào nhóm.
  delete process.env.FAKE_QUOTA;
  await one.app.test('gemini');
  assert.equal(one.app.agents().find((a) => a.id === 'antigravity').out, '');
  one.app.close();
});

test('cả hai AI bàn hết lượt thì AI nào còn lượt làm luôn, không gọi Hermes', async () => {
  process.env.FAKE_QUOTA = 'agy,codex';
  const none = await ask('het-ca-hai', { before: (a) => { a.settings.hermesReserve = true; } });
  assert.deepEqual([none.last.agent, none.last.status, none.s.status, none.by('plan')], ['claude', 'done', 'idle', []]);
  assert.ok(none.calls.every((c) => c.tool !== 'hermes'));
  // Lần sau biết trước ai hết lượt nên chỉ gọi đúng Claude.
  const before = env.calls().length;
  let f = finished(none.app);
  none.app.send(none.id, { text: 'tạo tệp', mode: 'council', agents: TEAM });
  await f;
  assert.deepEqual(env.calls().slice(before).map((c) => c.tool), ['claude']);
  // Còn hai AI làm việc thì hai AI đó tự chốt rồi làm.
  f = finished(none.app);
  none.app.send(none.id, { text: 'tạo tệp', mode: 'council', agents: [...TEAM, 'hermes'] });
  const s = await f;
  assert.equal(s.messages.at(-1).kind, 'report');
  // Không còn ai thì báo rõ.
  f = finished(none.app);
  none.app.send(none.id, { text: 'tạo tệp', mode: 'council', agents: ['chatgpt', 'gemini', 'codex'] });
  assert.match((await f).messages.at(-1).text, /cũng đã hết lượt/);
  none.app.close();
});

test('phương án mang từ web vào: không tốn lượt bàn, nghiệm thu rồi làm, AI hết lượt thì người khác nhận việc', async () => {
  const given = `# Phương án từ web\n${'chi tiết '.repeat(3000)}HẾT`;
  const w = await ask('tu-web', { given });
  assert.deepEqual([w.by('propose'), w.by('plan'), w.by('vote'), w.by('accept'), w.by('task').length, w.last.kind], [[], [], [], ['claude', 'codex', 'antigravity'], 1, 'report']);
  assert.ok(w.calls.filter((c) => /<viec_cua_ban/.test(c.prompt)).every((c) => c.prompt.includes('HẾT'))); // không bị cắt
  w.app.close();
  process.env.FAKE_QUOTA = 'claude,agy';
  const c = await ask('tu-web-2', { given });
  assert.deepEqual([c.by('task'), c.last.kind], [['codex'], 'report']);
  c.app.close();
  // Đa số bác bỏ mà không còn AI bàn nào để sửa: chờ người dùng, không tự làm.
  process.env.FAKE_QUOTA = 'codex,agy';
  process.env.FAKE_AGREE = 'no';
  const no = await ask('tu-web-3', { given });
  assert.deepEqual([no.by('task'), no.s.status], [[], 'waiting']);
  const f = finished(no.app);
  no.app.approve(no.id);
  assert.equal((await f).messages.at(-1).kind, 'report');
  assert.throws(() => no.app.send(no.id, { text: 'x', mode: 'council', agents: ['gemini'], given }), /AI làm được việc/);
  no.app.close();
});

test('đọc giờ có lượt lại', () => {
  assert.equal(resetAt('Individual quota reached. Resets in 94h38m32s.', 0), (94 * 3600 + 38 * 60 + 32) * 1000);
  assert.equal(resetAt('resets in 2d 3h', 0), 51 * 3600_000);
  assert.deepEqual([resetAt('out of credits'), resetAt('')], [0, 0]);
});

test('AI nghiệm thu hết lượt cả: chỉ gọi Hermes khi người dùng tự bật', async () => {
  process.env.FAKE_QUOTA = 'claude';
  const agents = ['chatgpt', 'gemini', 'claude'];
  const off = await ask('hermes-tat', { agents });
  assert.deepEqual([off.by('accept'), off.by('task'), off.s.status], [['claude'], [], 'waiting']);
  off.app.close();
  const { app, by, last } = await ask('hermes-thay', { agents, before: (a) => { a.settings.hermesReserve = true; } });
  assert.deepEqual(by('accept'), ['claude', 'hermes']);
  assert.ok(by('task').every((a) => a === 'hermes') && by('task').length);
  assert.equal(last.kind, 'report');
  app.close();
});

test('cài đặt bản cũ được thêm hai AI bàn đúng một lần', () => {
  const dir = path.join(env.data, 'cu');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ team: ['claude', 'codex'], hermesReserve: true }));
  const a = new App({ dataDir: dir });
  assert.deepEqual(a.settings.team, ['chatgpt', 'gemini', 'claude', 'codex']);
  assert.equal(a.settings.hermesReserve, false); // Hermes không còn tự vào thay
  a.settings.team = ['claude', 'codex'];
  a.settings.hermesReserve = true;
  a.store.saveSettings();
  a.close();
  const b = new App({ dataDir: dir });
  assert.deepEqual([b.settings.team, b.settings.hermesReserve], [['claude', 'codex'], true]);
  b.close();
});

// ---------- Gemini bằng khoá API ----------

const KEY = 'AIza-khoa-gia-de-kiem-thu-000';
const json = (status, message, code = '') => new Response(JSON.stringify({ error: { code: status, status: code, message } }), { status });
const sse = (text) => {
  const parts = [{ thought: true, text: 'nghĩ thầm' }, { text }];
  const raw = `data: ${JSON.stringify({ candidates: [{ content: { parts } }] })}\r\n\r\ndata: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: ' ạ' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 7 } })}\r\n\r\n`;
  const bytes = new TextEncoder().encode(raw);
  // Cắt từng 7 byte để chữ tiếng Việt bị đứt giữa hai gói.
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } }));
};

test('Gemini: khoá không được tìm web thì hỏi lại không kèm tìm web, model hết lượt thì thử model kế', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    const search = !!JSON.parse(o.body).tools;
    const model = /models\/([^:]+):/.exec(url)[1];
    seen.push(`${model} ${search}`);
    assert.equal(o.headers['x-goog-api-key'], KEY);
    assert.ok(!url.includes(KEY));
    return search || model === 'gemini-3.8-flash' ? json(429, 'quota', 'RESOURCE_EXHAUSTED') : sse('Đề xuất đây');
  };
  const r = await askGemini({ apiKey: KEY, prompt: 'x', fetchFn });
  assert.deepEqual(r, { text: 'Đề xuất đây ạ', used: { input: 100, cached: 0, output: 12 } });
  assert.deepEqual(seen, ['gemini-3.8-flash true', 'gemini-3.8-flash false', 'gemini-3.6-flash true', 'gemini-3.6-flash false']);
  seen.length = 0;
  await askGemini({ apiKey: KEY, prompt: 'x', fetchFn });
  assert.deepEqual(seen, ['gemini-3.8-flash false', 'gemini-3.6-flash false']);
  await assert.rejects(askGemini({ apiKey: `${KEY}1`, prompt: 'x', fetchFn: async () => json(400, 'API key not valid. Please pass a valid API key.', 'INVALID_ARGUMENT') }), /not valid/);
});

test('có khoá thì Gemini bàn bằng khoá, không đụng tới Antigravity, và khoá không lọt ra ngoài', async () => {
  const kept = {};
  const secrets = { get: async (k) => kept[k] || '', set: async (k, v) => { kept[k] = v; } };
  globalThis.fetch = async (url, o) => {
    const { text } = JSON.parse(o.body).contents[0].parts[0];
    return sse(/Hãy biểu quyết/.test(text) ? '{"agree": true, "reason": "ổn"}' : 'Ý của Gemini');
  };
  const { app, by, s, calls } = await ask('khoa', { secrets, before: (a) => a.configureGemini(` ${KEY} `, async () => {}) });
  assert.deepEqual([by('propose'), by('vote')], [['chatgpt', 'gemini'], ['gemini']]);
  assert.ok(calls.filter((c) => c.tool === 'agy').every((c) => !/vòng đề xuất|Hãy biểu quyết/.test(c.prompt)));
  assert.equal(kept.gemini, KEY);
  assert.ok(!JSON.stringify([app.settings, s, app.agents()]).includes(KEY));
  await assert.rejects(app.configureGemini(KEY, async () => { throw new Error('sai'); }), /không nhận khoá/);
  await app.configureGemini('');
  assert.deepEqual([app.settings.geminiKey, app.geminiKey, AGENTS.gemini.cli.bin], [false, '', 'agy']);
  app.close();
});
