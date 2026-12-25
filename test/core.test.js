import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { codexSandbox, AGENTS, AGENT_IDS, lineReader } from '../src/core/agents.js';
import { App } from '../src/core/app.js';
import { overlaps, validatePlan } from '../src/core/council.js';
import { extractJson } from '../src/core/json.js';
import { assertSafeArgs, childEnv, findExecutable } from '../src/core/platform.js';
import { classify, runAgent } from '../src/core/runner.js';
import { finished, setup } from './fake/setup.js';

const env = setup();
const quick = (o) => runAgent({ ...o, gap: 0 });

test('kiểm thử chỉ gọi CLI giả, không bao giờ gọi AI thật', () => {
  for (const a of Object.values(AGENTS)) assert.ok(findExecutable(a.cli.bin).startsWith(env.bin), a.name);
});

test('AI bị từ chối quyền thì được nhắc lại một lần, không nới quyền', async () => {
  const r = await quick({ agent: 'antigravity', prompt: 'TỪ CHỐI', cwd: env.project });
  assert.ok(r.ok, r.error);
  const [a, b] = env.calls().slice(-2);
  assert.ok(b.args.includes('--conversation') && b.args.includes('plan') && a.args.includes('plan'));
});

test('lineReader ghép đúng chữ tiếng Việt dù bị cắt ở mọi vị trí', () => {
  const bytes = Buffer.from('{"a":"Đường về quê hương"}\n{"b":"ợ"}');
  for (let cut = 0; cut <= bytes.length; cut++) {
    const got = [];
    const r = lineReader((l) => got.push(l));
    r.push(bytes.subarray(0, cut)); r.push(bytes.subarray(cut)); r.end();
    assert.deepEqual(got, ['{"a":"Đường về quê hương"}', '{"b":"ợ"}']);
  }
});

test('extractJson tìm được JSON lẫn trong lời dẫn', () => {
  assert.deepEqual(extractJson('Xin {chào} ```json\n{"a":"} \\" {","b":{"c":1}}\n``` hết'), { a: '} " {', b: { c: 1 } });
  assert.equal(extractJson('không có { gì'), null);
  assert.equal(extractJson(''), null);
});

test('tham số lạ bị từ chối, không lọt vào dòng lệnh', () => {
  for (const bad of ['a b', 'a&b', '%PATH%', '"x"', 'a|b', '$(x)', '', 'a\nb', '^']) assert.throws(() => assertSafeArgs([bad]), bad);
  for (const id of AGENT_IDS) for (const level of ['read', 'work', 'full']) assertSafeArgs(AGENTS[id].cli.args({ level, model: 'gpt-6-astra', resume: 'abc-1' }));
});

test('khoá API trả phí không được chuyển cho CLI', () => {
  assert.equal(childEnv({ ANTHROPIC_API_KEY: 'x', openai_api_key: 'y', PATH: '/bin' }).ANTHROPIC_API_KEY, undefined);
  assert.equal(childEnv({ openai_api_key: 'y', PATH: '/bin' }).openai_api_key, undefined);
});

test('validatePlan bắt vòng lặp, việc trùng và AI không nhận việc', () => {
  const t = (id, deps = [], agent = 'claude') => ({ id, agent, instructions: 'x', depends_on: deps });
  const check = (tasks) => validatePlan({ plan: 'p', tasks }, ['claude']);
  assert.equal(check([t('a'), t('b', ['a'])]), '');
  assert.match(check([t('a', ['b']), t('b', ['a'])]), /vòng tròn/);
  assert.match(check([t('a'), t('a')]), /trùng/);
  assert.match(check([t('a', [], 'gemini')]), /không nhận/);
  assert.match(check([t('a', ['z'])]), /không có/);
  assert.match(validatePlan({ tasks: [] }, []), /plan/);
});

test('overlaps đối xứng và nhận ra thư mục cha', () => {
  const cases = [[['a/b.txt'], ['a'], true], [['a.txt'], ['b.txt'], false], [['src\\x'], ['src/x/y'], true], [[], ['b'], true], [['src/**'], ['src/k'], true], [['ab'], ['a'], false], [['.'], ['z'], true]];
  for (const [a, b, want] of cases) { assert.equal(overlaps(a, b), want, `${a} ${b}`); assert.equal(overlaps(b, a), want); }
});

test('phân loại lỗi', () => {
  assert.equal(classify("You've hit your weekly limit"), 'quota');
  assert.equal(classify('Not logged in. Run codex login'), 'auth');
  assert.equal(classify('boom'), 'failed');
});

test('gọi được cả sáu AI, prompt tiếng Việt đi nguyên vẹn', async () => {
  for (const agent of AGENT_IDS) {
    const prompt = 'Câu "khó" & %PATH% | `x`\nđường về';
    const r = await quick({ agent, prompt, cwd: env.project });
    assert.ok(r.ok, `${agent}: ${r.error}`);
    assert.ok(r.text.endsWith(prompt), r.text);
    assert.ok(r.sessionId);
  }
  assert.ok(env.calls().every((c) => c.paid === ''));
});

test('ChatGPT và Gemini không bao giờ chạy quá mức đọc', async () => {
  for (const agent of ['chatgpt', 'gemini']) await quick({ agent, prompt: 'x', cwd: env.project, level: 'full' });
  const [a, b] = env.calls().slice(-2);
  assert.ok(a.args.includes('read-only'));
  assert.ok(b.args.includes('plan') && !b.args.includes('--dangerously-skip-permissions'));
});

test('bấm dừng thì tiến trình thoát ngay', async () => {
  const c = new AbortController();
  const at = Date.now();
  setTimeout(() => c.abort(), 700);
  const r = await quick({ agent: 'claude', prompt: 'NGỦ', cwd: env.project, signal: c.signal });
  assert.equal(r.kind, 'cancelled');
  assert.ok(Date.now() - at < 8000);
});

test('thiếu CLI thì báo rõ, không ném lỗi', async () => {
  const r = await runAgent({ agent: 'codex', prompt: 'x', cwd: env.project, find: () => null });
  assert.equal(r.kind, 'missing');
});

const newApp = (name, more = {}) => new App({ ...more, dataDir: path.join(env.root, name), run: (o) => runAgent({ ...o, gap: 0 }) });

test('ra lệnh riêng giữ mạch trò chuyện và kể lại phần AI kia đã nói', async () => {
  const app = newApp('d1');
  const { id } = app.createSession(env.project);
  const ask = async (text, agents) => { const f = finished(app); app.send(id, { text, agents }); await f; };
  await ask('câu một', ['claude']);
  await ask('câu hai', ['codex']);
  await ask('câu ba', ['claude']);
  const [, second, third] = env.calls().slice(-3);
  assert.match(second.prompt, /Người dùng: câu một[\s\S]*Claude: claude trả lời[\s\S]*câu hai$/);
  assert.ok(third.args.includes('--resume') && third.args.includes('claude-1'));
  assert.match(third.prompt, /Codex: codex trả lời/);
  assert.doesNotMatch(third.prompt, /Người dùng: câu ba/);
  assert.equal(app.agents().find((a) => a.id === 'claude').usage.used, 0.94);
  app.close();
});

test('làm việc chung: thống nhất, chia việc, kiểm tra, hoàn tác', async () => {
  const app = newApp('d2');
  fs.writeFileSync(path.join(env.project, '0.txt'), 'bản gốc\n');
  const { id } = app.createSession(env.project);
  let f = finished(app);
  app.send(id, { text: 'hãy tạo hai tệp', mode: 'council', agents: ['claude', 'codex', 'antigravity'] });
  const s = await f;
  const report = s.messages.at(-1);
  assert.equal(report.kind, 'report', JSON.stringify(s.messages.slice(-3)));
  assert.equal(report.ok, true);
  assert.equal(report.reviewer, 'antigravity');
  assert.equal(report.independent, true);
  assert.deepEqual(report.files.map((x) => `${x.status} ${x.path}`), ['M 0.txt', 'A 1.txt']);
  // Trước khi thống nhất chỉ được đọc
  const early = s.messages.findIndex((m) => m.kind === 'plan');
  assert.ok(early > 0 && s.messages.slice(0, early).every((m) => m.phase !== 'task'));
  fs.writeFileSync(path.join(env.project, '1.txt'), 'anh sửa tiếp');
  await app.undo(id, report.id);
  assert.equal(fs.readFileSync(path.join(env.project, '0.txt'), 'utf8'), 'bản gốc\n');
  assert.equal(fs.readFileSync(path.join(env.project, '1.txt'), 'utf8'), 'anh sửa tiếp');
  assert.match(app.session(id).messages.at(-1).text, /Giữ nguyên 1 tệp/);
  app.close();
});

test('đa số phản đối, hoặc Toàn quyền mà còn phản đối, thì không tự làm, duyệt rồi mới làm', async () => {
  for (const [name, agents, level] of [['d3', ['claude', 'codex', 'antigravity'], 'work'], ['d3b', ['claude', 'codex'], 'full']]) {
    const app = newApp(name);
    const { id } = app.createSession(env.project);
    app.setLevel(id, level);
    process.env.FAKE_AGREE = 'no';
    let f = finished(app);
    app.send(id, { text: 'tạo tệp', mode: 'council', agents });
    let s = await f;
    delete process.env.FAKE_AGREE;
    assert.equal(s.status, 'waiting');
    assert.ok(s.messages.every((m) => m.phase !== 'task'));
    f = finished(app);
    app.approve(id);
    s = await f;
    assert.equal(s.messages.at(-1).kind, 'report');
    assert.equal(s.pending, null);
    app.close();
  }
});

test('bình thường: bàn một vòng, biểu quyết một lần, ý phản đối giao kèm, model nhẹ, có số token', async () => {
  const app = newApp('d3c');
  const { id } = app.createSession(env.project);
  process.env.FAKE_AGREE = 'no';
  const from = env.calls().length;
  const f = finished(app);
  app.send(id, { text: 'tạo tệp', mode: 'council', agents: ['claude', 'codex'] });
  const s = await f;
  delete process.env.FAKE_AGREE;
  const plan = s.messages.find((m) => m.kind === 'plan');
  assert.deepEqual([plan.agreed, /phản đối vì lý do/.test(plan.notes), s.messages.at(-1).kind], [true, true, 'report']);
  const phases = Object.groupBy(s.messages.filter((m) => m.role === 'agent'), (m) => m.phase);
  assert.deepEqual([phases.propose.length, phases.critique, phases.plan.length, phases.vote.length], [2, undefined, 1, 1]);
  const calls = env.calls().slice(from);
  assert.ok(calls.filter((c) => c.prompt.includes('<viec_cua_ban')).every((c) => c.prompt.includes('phản đối vì lý do')));
  const light = calls.filter((c) => /vòng đề xuất/.test(c.prompt)).map((c) => c.args.join(' '));
  assert.ok(light.some((a) => /--model haiku --effort low/.test(a)) && light.some((a) => /--model gpt-6-luna .*model_reasoning_effort=low/.test(a)), light.join('\n'));
  assert.match(s.messages.at(-1).bill, /^Đã gọi 7 lượt \(Claude \d, Codex \d\)\. 7\.140 token mới, 6\.300 token đọc lại/);
  // Chuyên sâu: có phản biện, dùng model mặc định, vẫn biểu quyết một lần.
  const at = env.calls().length;
  const g = finished(app);
  app.send(id, { text: 'một câu hỏi', mode: 'council', agents: ['claude', 'codex'], thinking: 'sau' });
  await g;
  const deep = env.calls().slice(at);
  assert.deepEqual([deep.length, deep.some((c) => c.args.includes('--model'))], [6, false]);
  // Người dùng tự ghi model thì luôn dùng model đó.
  app.settings.models.claude = 'opus';
  const h2 = finished(app);
  app.send(id, { text: 'chào', agents: ['claude'] });
  await h2;
  const own = env.calls().at(-1).args;
  assert.ok(own.join(' ').includes('--model opus') && !own.includes('--effort'));
  app.close();
});

test('Codex bỏ cấu hình người dùng thì vẫn giữ sandbox của Windows', () => {
  const dir = fs.mkdtempSync(path.join(env.root, 'codex-'));
  assert.equal(codexSandbox('win32', dir), null);
  fs.writeFileSync(path.join(dir, 'config.toml'), 'sandbox_mode = "danger-full-access"\r\n[windows]\r\n# ghi chú\r\nsandbox = "unelevated"\r\n[features]\r\nsandbox = "sai"\r\n');
  assert.deepEqual(codexSandbox('win32', dir), ['-c', 'windows.sandbox=unelevated']);
  fs.writeFileSync(path.join(dir, 'config.toml'), '[windows]\n[features]\nsandbox = "sai"\n');
  assert.equal(codexSandbox('win32', dir), null);
  assert.deepEqual(codexSandbox('linux', dir), []);
});

test('Hermes chạy với nguồn oneshot để tự dừng khi ứng dụng dừng', () => {
  const a = AGENTS.hermes.cli.args({ level: 'read' });
  assert.equal(a[a.indexOf('--source') + 1], 'oneshot');
});

test('Hermes: đổi mức thì mở phiên mới, nối tiếp thì tính riêng token của lượt đó', async () => {
  const app = newApp('d3e');
  const { id } = app.createSession(env.project);
  const from = env.calls().length;
  for (const thinking of ['thuong', 'thuong', 'sau']) { const f = finished(app); app.send(id, { text: 'chào', agents: ['hermes'], thinking }); await f; }
  assert.deepEqual(env.calls().slice(from).map((c) => c.args.includes('--resume')), [false, true, false]);
  assert.deepEqual(app.session(id).messages.filter((m) => m.role === 'agent').map((m) => m.used.input), [100, 100, 100]);
  app.close();
});

test('gói không có model nhẹ thì chuyển về model mặc định, chỉ thử một lần', async () => {
  const app = newApp('d3d');
  const { id } = app.createSession(env.project);
  process.env.FAKE_NOMODEL = 'gpt-6';
  const from = env.calls().length;
  for (const text of ['một', 'hai']) { const f = finished(app); app.send(id, { text, agents: ['codex'] }); await f; }
  delete process.env.FAKE_NOMODEL;
  const calls = env.calls().slice(from);
  assert.deepEqual(calls.map((c) => c.args.includes('--model')), [true, false, false]);
  assert.equal(app.session(id).messages.filter((m) => m.role === 'agent' && m.status === 'done').length, 2);
  app.close();
});

test('câu hỏi thì chỉ trả lời, không chia việc', async () => {
  const app = newApp('d4');
  const { id } = app.createSession(env.project);
  const f = finished(app);
  app.send(id, { text: 'một câu hỏi', mode: 'council', agents: ['claude', 'codex'] });
  const s = await f;
  assert.equal(s.messages.at(-1).kind, 'plan');
  assert.equal(s.status, 'idle');
  app.close();
});

test('AI hết lượt thì Hermes vào thay, chủ trì chuyển cho người khác', async () => {
  const app = newApp('d5');
  app.settings.hermesReserve = true;
  const { id } = app.createSession(env.project);
  process.env.FAKE_QUOTA = 'claude';
  const f = finished(app);
  app.send(id, { text: 'tạo tệp', mode: 'council', agents: ['claude', 'codex'] });
  const s = await f;
  assert.ok(s.messages.some((m) => m.agent === 'hermes' && m.status === 'done'));
  assert.equal(s.messages.at(-1).kind, 'report', s.messages.at(-1).text);
  // Mọi AI đều hỏng thì báo lỗi chứ không treo
  process.env.FAKE_QUOTA = 'claude,codex,agy';
  app.settings.hermesReserve = false;
  const g = finished(app);
  app.send(id, { text: 'tạo tệp', mode: 'council', agents: ['claude', 'codex'] });
  const t = await g;
  delete process.env.FAKE_QUOTA;
  assert.match(t.messages.at(-1).text, /Không AI nào trả lời/);
  assert.equal(t.status, 'idle');
  app.close();
});

test('AI quá chậm thì nhóm đi tiếp, nhưng vẫn được hỏi khi biểu quyết', async () => {
  const app = newApp('cham', { patience: 300 });
  const { id } = app.createSession(env.project);
  process.env.FAKE_SLOW = 'claude';
  const f = finished(app);
  app.send(id, { text: 'câu hỏi: nên chọn gì?', mode: 'council', agents: ['claude', 'codex'] });
  const s = await f;
  delete process.env.FAKE_SLOW;
  const by = (agent, phase) => s.messages.filter((m) => m.agent === agent && m.phase === phase);
  assert.match(by('claude', 'propose')[0].error, /Quá chậm/);
  assert.equal(by('codex', 'plan').length, 1); // chủ trì chuyển từ Claude sang Codex
  assert.equal(by('claude', 'vote')[0].status, 'done');
  assert.equal(s.messages.at(-1).agreed, true);
  assert.ok(!s.messages.some((m) => m.agent === 'hermes'));
  app.close();
});

test('hai phiên không cùng sửa một thư mục, lệnh từ xa không có toàn quyền', async () => {
  const app = newApp('d6');
  const a = app.createSession(env.project).id;
  fs.mkdirSync(path.join(env.project, 'con'), { recursive: true });
  const b = app.createSession(path.join(env.project, 'con')).id;
  const f = finished(app);
  app.send(a, { text: 'NGỦ', agents: ['claude'] });
  assert.throws(() => app.send(b, { text: 'x', agents: ['codex'] }), /Một phiên khác/);
  app.stop(a);
  await f;
  app.setLevel(b, 'full');
  const g = finished(app);
  app.send(b, { text: 'x', agents: ['claude'], remote: true });
  await g;
  assert.ok(!env.calls().at(-1).args.includes('bypassPermissions'));
  app.close();
});

test('mở lại ứng dụng thì phiên còn nguyên, việc dở được đánh dấu', async () => {
  const app = newApp('d7');
  const { id } = app.createSession(env.project);
  app.send(id, { text: 'NGỦ', agents: ['claude'] });
  await new Promise((r) => { setTimeout(r, 300); });
  app.store.flush();
  const again = newApp('d7');
  const s = again.session(id);
  assert.equal(s.status, 'idle');
  assert.match(s.messages.at(-1).error, /Bị ngắt/);
  app.close(); again.close();
});
