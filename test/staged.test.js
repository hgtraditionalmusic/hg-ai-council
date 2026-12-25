// Hai tầng: ChatGPT và Gemini bàn, các AI còn lại nghiệm thu, làm và kiểm tra.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { AGENTS, geminiByKey } from '../src/core/agents.js';
import { App } from '../src/core/app.js';
import { askGemini } from '../src/core/gemini.js';
import { runAgent } from '../src/core/runner.js';
import { finished, setup } from './fake/setup.js';

const env = setup();
const TEAM = ['chatgpt', 'gemini', 'claude', 'codex', 'antigravity'];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  geminiByKey(false);
  for (const k of ['FAKE_AGREE', 'FAKE_REJECT', 'FAKE_QUOTA']) delete process.env[k];
});

async function ask(name, { text = 'tạo tệp', level = 'work', agents = TEAM, thinking, secrets, before = () => {} } = {}) {
  // gap 0: khoảng nghỉ giữa hai lần mở cùng một CLI chỉ cần cho CLI thật.
  const app = new App({ dataDir: path.join(env.data, name), workspaceDir: env.root, secrets, run: (o) => runAgent({ ...o, gap: 0 }) });
  await before(app);
  const { id } = app.createSession(env.project);
  app.setLevel(id, level);
  const from = fs.existsSync(process.env.FAKE_LOG) ? env.calls().length : 0;
  const f = finished(app);
  app.send(id, { text, mode: 'council', agents, thinking });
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

test('một AI bàn hết lượt thì AI kia bàn tiếp, cả hai hết lượt thì các AI còn lại tự bàn', async () => {
  process.env.FAKE_QUOTA = 'agy';
  const one = await ask('con-mot');
  assert.deepEqual([one.by('propose'), one.by('vote'), one.last.kind], [['chatgpt', 'gemini'], [], 'report']);
  assert.ok(!one.by('propose').includes('hermes'));
  one.app.close();
  process.env.FAKE_QUOTA = 'agy,codex';
  const none = await ask('het-ca-hai', { agents: ['chatgpt', 'gemini', 'hermes', 'claude'] });
  assert.ok(none.s.messages.some((m) => /ChatGPT và Gemini đều không trả lời được/.test(m.text)));
  assert.equal(none.by('plan').at(-1), 'claude');
  assert.equal(none.last.kind, 'report', none.last.text);
  none.app.close();
});

test('AI nghiệm thu hết lượt cả thì Hermes vào thay và nhận việc', async () => {
  process.env.FAKE_QUOTA = 'claude';
  const { app, by, last } = await ask('hermes-thay', { agents: ['chatgpt', 'gemini', 'claude'] });
  assert.deepEqual(by('accept'), ['claude', 'hermes']);
  assert.ok(by('task').every((a) => a === 'hermes') && by('task').length);
  assert.equal(last.kind, 'report');
  app.close();
});

test('cài đặt bản cũ được thêm hai AI bàn đúng một lần', () => {
  const dir = path.join(env.data, 'cu');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ team: ['claude', 'codex'] }));
  const a = new App({ dataDir: dir });
  assert.deepEqual(a.settings.team, ['chatgpt', 'gemini', 'claude', 'codex']);
  a.settings.team = ['claude', 'codex'];
  a.store.saveSettings();
  a.close();
  const b = new App({ dataDir: dir });
  assert.deepEqual(b.settings.team, ['claude', 'codex']);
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
