// Chạy một lượt của một AI và trả về kết quả thống nhất, không bao giờ ném lỗi ra ngoài.
import { AGENTS, lineReader } from './agents.js';
import { askGemini } from './gemini.js';
import { childEnv, findExecutable, killTree, spawnTool } from './platform.js';

// Hai bản Codex khởi động cùng lúc giẫm chân nhau khi cài skill hệ thống trên Windows,
// nên các lượt dùng chung một CLI được mở cách nhau một khoảng.
const GAP_MS = 2500;
const nextStart = new Map();
export async function startGate(bin, signal, gap = GAP_MS) {
  const now = Date.now();
  const at = Math.max(now, nextStart.get(bin) || 0);
  nextStart.set(bin, at + gap);
  if (at === now || signal?.aborted) return;
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, at - now);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const HINTS = {
  missing: (a) => `Chưa tìm thấy lệnh "${a.cli.bin}" trên máy. Cài ${a.name} theo hướng dẫn: ${a.install}`,
  auth: (a) => `${a.name} chưa đăng nhập. Mở terminal, chạy "${a.login}" một lần rồi thử lại.`,
  quota: (a) => `${a.name} đã hết lượt dùng của gói.`,
};

export function classify(message) {
  const m = String(message || '');
  if (/not logged in|please run \/login|authentication required|unauthori[sz]ed|invalid api key|api key not valid|401\b|log ?in again|token.*(expired|revoked)/i.test(m)) return 'auth';
  if (/usage limit|rate.?limit|quota|limit reached|hit your .*limit|RESOURCE_EXHAUSTED|429\b|out of credits/i.test(m)) return 'quota';
  if (/unexpected argument|unrecognized (?:argument|option)|unknown (?:argument|option)|no such option/i.test(m)) return 'model'; // CLI đời cũ chưa có cờ này
  if (/model/i.test(m) && /not (?:found|supported|available|exist)|unsupported|unknown|invalid|no access|does not have access|không/i.test(m)) return 'model';
  if (/permission|denied/i.test(m)) return 'denied';
  return 'failed';
}

// Đọc giờ có lượt lại từ câu báo lỗi, dạng "Resets in 94h38m32s". Không ghi thì trả về 0.
export function resetAt(message, now = Date.now()) {
  const m = /resets? in ((?:\d+\s*[dhms]\s*)+)/i.exec(String(message || ''));
  if (!m) return 0;
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  const secs = [...m[1].matchAll(/(\d+)\s*([dhms])/gi)].reduce((t, [, v, u]) => t + v * unit[u.toLowerCase()], 0);
  return now + Math.min(secs, 31 * 86400) * 1000;
}

// Có CLI bị từ chối một quyền thì kết thúc luôn mà không trả lời. Nhắc lại đúng một lần trong cùng mạch,
// chứ không nới quyền.
export async function runAgent(options) {
  if (options.apiKey) return runByKey(options);
  const first = await runOnce(options);
  if (first.kind !== 'denied' || !first.sessionId) return first;
  const second = await runOnce({
    ...options, resume: first.sessionId,
    prompt: 'Thao tác vừa rồi không được cấp quyền và sẽ không được cấp. Đừng thử lại thao tác đó. Hãy làm tiếp yêu cầu trước bằng các công cụ còn dùng được, và nếu vẫn thiếu thì nói rõ thiếu gì.',
  });
  const add = (k) => (first.used?.[k] || 0) + (second.used?.[k] || 0);
  return { ...second, ms: first.ms + second.ms, used: first.used || second.used ? { input: add('input'), cached: add('cached'), output: add('output') } : null };
}

async function runByKey({ agent: id, apiKey, prompt, model, effort, signal, onEvent, timeoutMs = 30 * 60_000, fetchFn }) {
  const agent = AGENTS[id];
  const started = Date.now();
  const limit = AbortSignal.timeout(timeoutMs);
  const fail = (kind, error) => ({ ok: false, kind, error, text: '', ms: Date.now() - started, used: null });
  try {
    const { text, used } = await askGemini({ apiKey, prompt, model, effort: effort || undefined, onEvent, fetchFn, signal: signal ? AbortSignal.any([signal, limit]) : limit });
    return { ok: true, text, sessionId: '', ms: Date.now() - started, used };
  } catch (e) {
    if (signal?.aborted) return fail('cancelled', 'Đã dừng.');
    if (limit.aborted) return fail('timeout', `${agent.name} chạy quá ${Math.round(timeoutMs / 60_000)} phút nên đã bị dừng.`);
    const kind = classify(e.message);
    const hint = { auth: 'Khoá API Gemini không dùng được. Dán lại khoá trong Cài đặt.', quota: 'Khoá API Gemini đã hết lượt. Bậc miễn phí có lượt mới mỗi ngày.' }[kind];
    return fail(kind, hint ? `${hint}\n\nChi tiết: ${e.message}` : e.message);
  }
}

async function runOnce({ agent: id, prompt, cwd, level = 'read', model = '', effort = '', lean = false, resume = '', dirs = [], signal, onEvent = () => {}, timeoutMs = 30 * 60_000, find = findExecutable, gap }) {
  const agent = AGENTS[id];
  const started = Date.now();
  // ChatGPT và Gemini chỉ tư vấn, nên không bao giờ được chạy cao hơn mức đọc.
  const safeLevel = agent.worker ? level : 'read';
  let used = null; // token đã dùng, null khi CLI không cho biết
  const fail = (kind, message, extra = {}) => ({ ok: false, kind, error: message, text: '', ms: Date.now() - started, used, ...extra });

  if (signal?.aborted) return fail('cancelled', 'Đã dừng.');
  const file = find(agent.cli.bin);
  if (!file) return fail('missing', HINTS.missing(agent));
  await startGate(agent.cli.bin, signal, gap);
  if (signal?.aborted) return fail('cancelled', 'Đã dừng.');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnTool(file, agent.cli.args({ level: safeLevel, model, effort, lean, resume, dirs }), { cwd, env: childEnv() });
    } catch (e) {
      resolve(fail('failed', e.message));
      return;
    }

    let sessionId = resume || '';
    let live = '';
    let liveStep;
    let block = null;
    let final = null;
    let error = null;
    let warning = '';
    let stray = '';
    let stderr = '';
    let stopped = null;
    let settled = false;

    const handle = (ev) => {
      if (ev.type === 'session' && ev.id) sessionId = ev.id;
      else if (ev.type === 'delta') {
        // Mỗi bước trả lời là một đoạn riêng. Chỉ đoạn cuối là câu trả lời.
        if (ev.step !== undefined && ev.step !== liveStep) { live = ''; liveStep = ev.step; }
        live += ev.text;
        onEvent({ type: 'live', text: live });
      } else if (ev.type === 'block') { block = ev.text; onEvent({ type: 'live', text: block }); }
      else if (ev.type === 'tool') { live = ''; onEvent({ type: 'tool', text: ev.text }); }
      else if (ev.type === 'final') final = ev.text ?? block ?? '';
      else if (ev.type === 'error') error = ev.message;
      else if (ev.type === 'usage') onEvent(ev);
      else if (ev.type === 'tokens') { if (ev.input + ev.output) used = { input: (used?.input || 0) + ev.input, cached: (used?.cached || 0) + ev.cached, output: (used?.output || 0) + ev.output }; }
      else if (ev.type === 'warning') warning = ev.message;
    };

    const out = lineReader((line) => {
      let e;
      try { e = JSON.parse(line); } catch { stray = `${stray}\n${line}`.slice(-2000); return; }
      if (e && typeof e === 'object') agent.cli.parse(e).forEach(handle);
    });

    const stop = (why) => { if (!stopped) { stopped = why; killTree(child); } };
    const onAbort = () => stop('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stop('timeout'), timeoutMs);

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      out.end();
      if (stopped === 'cancelled') return resolve(fail('cancelled', 'Đã dừng.', { sessionId }));
      if (stopped === 'timeout') return resolve(fail('timeout', `${agent.name} chạy quá ${Math.round(timeoutMs / 60_000)} phút nên đã bị dừng.`, { sessionId }));
      if (final !== null && !error && final.trim()) {
        return resolve({ ok: true, text: final.trim(), sessionId, ms: Date.now() - started, used });
      }
      const detail = (error || warning || stderr.trim() || stray.trim() || (code === 0 ? 'Không có câu trả lời.' : `Thoát với mã ${code}.`)).slice(-1200);
      const kind = classify(detail);
      const hint = HINTS[kind]?.(agent);
      return resolve(fail(kind, hint ? `${hint}\n\nChi tiết: ${detail}` : detail, { sessionId }));
    };

    child.on('error', (e) => { stderr += e.message; finish(-1); });
    child.on('close', finish);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
    child.stdin.on('error', () => { /* CLI thoát sớm, lỗi thật sẽ nằm ở stderr */ });
    child.stdin.end(agent.cli.stdin(prompt, safeLevel));
  });
}
