// Phần điều phối trung tâm: nhận lệnh từ giao diện, điện thoại hoặc Telegram rồi gọi AI.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, AGENT_IDS } from './agents.js';
import { Cancelled, Council } from './council.js';
import { findExecutable } from './platform.js';
import { runAgent } from './runner.js';
import { Snapshots } from './snapshot.js';
import { Store } from './store.js';

export class UserError extends Error {}

const LEVELS = ['read', 'work', 'full'];

export class App extends EventEmitter {
  constructor({ dataDir, run = runAgent, workspaceDir = path.join(os.homedir(), 'Documents', 'HG Hoi Dong AI') }) {
    super();
    this.setMaxListeners(100);
    this.store = new Store(dataDir);
    this.run = run;
    this.workspaceDir = workspaceDir;
    this.snapshots = new Snapshots(path.join(dataDir, 'snapshots'), findExecutable('git'));
    this.jobs = new Map();   // sessionId -> AbortController
    this.locks = new Map();  // sessionId -> thư mục đang được sửa
    this.health = {};
    this.usage = {};         // hạn mức mà CLI tự báo, hiện chỉ Claude có
  }

  get settings() { return this.store.settings; }

  session(id) {
    const s = this.store.sessions.get(id);
    if (!s) throw new UserError('Không tìm thấy phiên này.');
    return s;
  }

  list() {
    return [...this.store.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title, folder, status, updatedAt }) => ({ id, title, folder, status, updatedAt }));
  }

  createSession(folder) {
    let dir = folder;
    if (dir) {
      if (!path.isAbsolute(dir) || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError('Thư mục không tồn tại.');
      dir = path.resolve(dir);
      this.settings.folders = [dir, ...this.settings.folders.filter((f) => f !== dir)].slice(0, 12);
      this.store.saveSettings();
    } else {
      dir = path.join(this.workspaceDir, new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-'));
      fs.mkdirSync(dir, { recursive: true });
    }
    const s = this.store.create(dir);
    this.#changed(s);
    return s;
  }

  deleteSession(id) {
    const s = this.session(id);
    if (this.jobs.has(id)) throw new UserError('Phiên đang chạy, hãy dừng trước khi xoá.');
    this.store.remove(s.id);
    this.emit('event', { type: 'removed', id });
  }

  setLevel(id, level) {
    if (!LEVELS.includes(level)) throw new UserError('Mức quyền không hợp lệ.');
    const s = this.session(id);
    s.level = level;
    this.#changed(s);
  }

  #changed(s) {
    s.updatedAt = Date.now();
    this.store.save(s);
    this.emit('event', { type: 'session', session: publicSession(s, false) });
  }

  #message(s, m) {
    const msg = { id: crypto.randomUUID(), at: Date.now(), status: 'done', text: '', ...m };
    s.messages.push(msg);
    this.#update(s, msg);
    return msg;
  }

  #update(s, msg) {
    this.store.save(s);
    this.emit('event', { type: 'message', sessionId: s.id, message: msg });
  }

  #note(s, text) { this.#message(s, { role: 'system', text }); }

  // remote: lệnh đến từ điện thoại không bao giờ chạy ở mức toàn quyền.
  send(id, { text, mode = 'solo', agents = [], remote = false }) {
    const s = this.session(id);
    const body = String(text || '').trim();
    if (!body) throw new UserError('Chưa có nội dung.');
    if (body.length > 200_000) throw new UserError('Nội dung quá dài.');
    const picked = [...new Set(agents)].filter((a) => AGENT_IDS.includes(a));
    if (!picked.length) throw new UserError('Hãy chọn ít nhất một AI.');
    if (mode === 'council' && picked.length < 2) throw new UserError('Làm việc chung cần ít nhất hai AI.');
    const level = remote && s.level === 'full' ? 'work' : s.level;
    const writes = level !== 'read' && picked.some((a) => AGENTS[a].worker);
    const signal = this.#begin(s, writes);
    s.pending = null;
    if (!s.messages.length) s.title = body.split('\n')[0].slice(0, 70);
    const context = this.#history(s);
    const asked = this.#message(s, { role: 'user', text: body, to: picked, mode });
    this.#finish(s, mode === 'council'
      ? this.#council(s, { request: body, context, team: picked, level, signal })
      : this.#solo(s, { asked, agents: picked, level, signal }));
  }

  stop(id) {
    this.session(id);
    this.jobs.get(id)?.abort();
  }

  approve(id, { remote = false } = {}) {
    const s = this.session(id);
    if (!s.pending) throw new UserError('Không có phương án nào đang chờ duyệt.');
    const p = s.pending;
    if (s.level === 'read') throw new UserError('Phiên đang ở mức chỉ đọc. Đổi mức quyền rồi duyệt lại.');
    const level = remote && s.level === 'full' ? 'work' : s.level;
    const signal = this.#begin(s, true);
    s.pending = null;
    this.#note(s, 'Anh đã duyệt phương án. Nhóm bắt đầu làm.');
    const council = this.#makeCouncil(s, { ...p, level, signal });
    this.#finish(s, this.#execute(s, council, p.plan));
  }

  reject(id) {
    const s = this.session(id);
    if (!s.pending) return;
    s.pending = null;
    s.status = 'idle';
    this.#note(s, 'Đã bỏ phương án này.');
    this.#changed(s);
  }

  #begin(s, writes) {
    if (this.jobs.has(s.id)) throw new UserError('Phiên này đang chạy. Chờ xong hoặc bấm Dừng.');
    if (writes) {
      for (const dir of this.locks.values()) {
        if (inside(dir, s.folder) || inside(s.folder, dir)) throw new UserError('Một phiên khác đang làm việc trong thư mục này. Chờ phiên đó xong rồi gửi lại.');
      }
      this.locks.set(s.id, s.folder);
    }
    const ctl = new AbortController();
    this.jobs.set(s.id, ctl);
    s.status = 'running';
    this.#changed(s);
    this.emit('busy', this.jobs.size);
    return ctl.signal;
  }

  async #finish(s, work) {
    try {
      await work;
    } catch (e) {
      this.#note(s, e instanceof Cancelled ? 'Đã dừng.' : `Không hoàn tất được: ${e.message}`);
    } finally {
      this.jobs.delete(s.id);
      this.locks.delete(s.id);
      s.status = s.pending ? 'waiting' : 'idle';
      this.#changed(s);
      this.emit('busy', this.jobs.size);
      this.emit('finished', s);
    }
  }

  async #call(s, agent, prompt, { phase = '', title = '', level, resume = '', signal }) {
    const msg = this.#message(s, { role: 'agent', agent, phase, title, status: 'running', tools: [] });
    let last = 0;
    const res = await this.run({
      agent, prompt, level, resume, signal, cwd: s.folder, model: this.settings.models[agent] || '',
      onEvent: (ev) => {
        if (ev.type === 'usage') { this.usage[agent] = { used: ev.used, period: ev.period }; this.emit('event', { type: 'agents' }); return; }
        if (ev.type === 'live') msg.text = ev.text;
        if (ev.type === 'tool') msg.tools = [...msg.tools, ev.text].slice(-40);
        const now = Date.now();
        if (ev.type === 'tool' || now - last > 150) { last = now; this.#update(s, msg); }
      },
    });
    msg.status = res.ok ? 'done' : res.kind === 'cancelled' ? 'cancelled' : 'error';
    if (res.ok) msg.text = res.text;
    else msg.error = res.error;
    msg.ms = res.ms;
    this.#update(s, msg);
    return res;
  }

  // Ra lệnh riêng: mỗi AI giữ mạch trò chuyện của chính nó, và được bổ sung những gì nó chưa thấy.
  async #solo(s, { asked, agents, level, signal }) {
    const start = s.messages.indexOf(asked);
    const one = async (agent) => {
      const seen = s.native[agent];
      const persona = AGENTS[agent].persona ? `${AGENTS[agent].persona}\n\n` : '';
      const build = (from, intro) => {
        const missed = this.#history(s, from, { agent, asked });
        return `${intro}${missed ? `<da_trao_doi>\n${missed}\n</da_trao_doi>\n\n` : ''}${asked.text}`;
      };
      let res = seen?.sid
        ? await this.#call(s, agent, build(seen.upto, ''), { level, signal, resume: seen.sid })
        : await this.#call(s, agent, build(0, persona), { level, signal });
      if (!res.ok && res.kind === 'failed' && seen?.sid && /session|conversation|thread|not found|no such/i.test(res.error)) {
        // Phiên gốc của CLI đã mất: mở phiên mới và kể lại toàn bộ.
        res = await this.#call(s, agent, build(0, persona), { level, signal });
      }
      if (res.ok) s.native[agent] = { sid: res.sessionId, upto: start + 1 };
      if (res.kind === 'cancelled') throw new Cancelled();
    };
    // Nhiều AI cùng được phép sửa thì chạy lần lượt, chỉ đọc thì chạy song song.
    if (level === 'read' || agents.filter((a) => AGENTS[a].worker).length < 2) {
      const all = await Promise.allSettled(agents.map(one));
      const bad = all.find((r) => r.status === 'rejected');
      if (bad) throw bad.reason;
    } else for (const a of agents) await one(a);
  }

  // Bỏ câu đang hỏi và những gì chính AI đó đã nói, vì nó tự nhớ được.
  #history(s, from = 0, { agent = '', asked = null } = {}) {
    const lines = s.messages.slice(from)
      .filter((m) => m !== asked && m.text && (m.role === 'user' || (m.role === 'agent' && m.status === 'done' && (m.agent !== agent || !from) && !['propose', 'critique', 'vote', 'plan'].includes(m.phase)) || m.role === 'result'))
      .map((m) => `${m.role === 'user' ? 'Người dùng' : m.role === 'result' ? 'Cả nhóm' : AGENTS[m.agent].name}: ${m.text}`);
    return lines.join('\n\n').slice(-24_000);
  }

  #makeCouncil(s, { request, context, team, level, signal }) {
    let before = null;
    const snapshot = {
      before: async () => {
        before = await this.snapshots.take(s.folder);
        if (before.unavailable) this.#note(s, `Không chụp được trạng thái thư mục nên lần này không hoàn tác được. ${before.unavailable}`);
      },
      after: async () => {
        if (!before?.id) return null;
        const now = await this.snapshots.take(s.folder);
        if (!now.id) return null;
        return {
          before: before.id, after: now.id,
          files: await this.snapshots.changes(s.folder, before.id, now.id),
          diff: await this.snapshots.diff(s.folder, before.id, now.id),
        };
      },
    };
    return new Council({
      call: (agent, prompt, opts) => this.#call(s, agent, prompt, { ...opts, signal }),
      note: (t) => this.#note(s, t),
      team, request, context, level, snapshot,
      lead: this.settings.lead, depth: this.settings.depth,
      reserve: this.settings.hermesReserve && findExecutable('hermes') ? ['hermes'] : [],
    });
  }

  async #council(s, opts) {
    const council = this.#makeCouncil(s, opts);
    const plan = await council.plan();
    const votes = (plan.votes || []).map((v) => ({ agent: v.id, agree: v.agree, reason: v.reason }));
    this.#message(s, {
      role: 'result', kind: 'plan', text: plan.plan, agreed: plan.agreed, votes, reason: plan.agreed ? '' : plan.reason,
      tasks: plan.tasks.map((t) => ({ id: t.id, agent: t.agent, title: t.title })),
    });
    if (!plan.tasks.length) return;
    if (opts.level === 'read') { this.#note(s, 'Phiên đang ở mức chỉ đọc nên nhóm dừng ở phương án.'); return; }
    if (plan.agreed && this.settings.autoExecute) { await this.#execute(s, council, plan); return; }
    s.pending = {
      request: opts.request, context: opts.context, team: council.alive,
      plan: { plan: plan.plan, tasks: plan.tasks },
      why: plan.agreed ? 'Nhóm đã thống nhất, chờ anh duyệt.' : 'Nhóm chưa thống nhất hoàn toàn. Anh xem phương án và ý kiến còn lại rồi quyết định.',
    };
  }

  async #execute(s, council, plan) {
    const out = await council.execute(plan);
    const c = out.change;
    this.#message(s, {
      role: 'result', kind: 'report', text: out.report, ok: out.ok, reviewer: out.reviewer, independent: out.independent,
      files: c ? c.files.slice(0, 200) : null, undo: c?.files.length ? { before: c.before, after: c.after } : null,
    });
  }

  async undo(id, messageId) {
    const s = this.session(id);
    const m = s.messages.find((x) => x.id === messageId);
    if (!m?.undo) throw new UserError('Không có gì để hoàn tác.');
    this.#begin(s, true);
    const work = this.snapshots.undo(s.folder, m.undo.before, m.undo.after).then(({ restored, kept }) => {
      m.undo = null;
      this.#update(s, m);
      this.#note(s, `Đã hoàn tác ${restored.length} tệp.${kept.length ? ` Giữ nguyên ${kept.length} tệp vì đã được sửa tiếp sau đó: ${kept.slice(0, 10).join(', ')}` : ''}`);
    });
    await this.#finish(s, work);
  }

  agents() {
    return AGENT_IDS.map((id) => ({
      id, name: AGENTS[id].name, worker: AGENTS[id].worker, login: AGENTS[id].login, install: AGENTS[id].install,
      found: !!findExecutable(AGENTS[id].cli.bin), model: this.settings.models[id] || '', health: this.health[id] || null, usage: this.usage[id] || null,
    }));
  }

  // Gọi thật một câu ngắn. Đây là cách duy nhất biết chắc AI đã đăng nhập và còn lượt.
  async test(agent) {
    if (!AGENT_IDS.includes(agent)) throw new UserError('Không có AI này.');
    const cwd = path.join(this.store.dir, 'test');
    fs.mkdirSync(cwd, { recursive: true });
    this.health[agent] = { status: 'testing' };
    this.emit('event', { type: 'agents' });
    const r = await this.run({ agent, cwd, level: 'read', model: this.settings.models[agent] || '', prompt: 'Chỉ trả lời đúng một từ: OK',
      onEvent: (ev) => { if (ev.type === 'usage') this.usage[agent] = { used: ev.used, period: ev.period }; }, timeoutMs: 6 * 60_000 });
    this.health[agent] = r.ok ? { status: 'ok', ms: r.ms, at: Date.now() } : { status: 'error', error: r.error, at: Date.now() };
    this.emit('event', { type: 'agents' });
    return this.health[agent];
  }

  close() {
    for (const c of this.jobs.values()) c.abort();
    this.store.flush();
  }
}

export function publicSession(s, full = true) {
  const { messages, native, pending, ...head } = s;
  return { ...head, pending: pending && { why: pending.why }, ...(full ? { messages } : {}) };
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
