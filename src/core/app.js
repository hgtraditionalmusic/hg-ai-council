// Phần điều phối trung tâm: nhận lệnh từ giao diện, điện thoại hoặc Telegram rồi gọi AI.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, AGENT_IDS, geminiByKey } from './agents.js';
import { Cancelled, Council, TalkersOut } from './council.js';
import { describeFiles, readMedia, saveFile } from './files.js';
import { SiteError, Websites } from './website.js';
import { checkGeminiKey } from './gemini.js';
import { findUrls, Material } from './material.js';
import { findExecutable } from './platform.js';
import { resetAt, runAgent } from './runner.js';
import { Snapshots } from './snapshot.js';
import { Speech } from './speech.js';
import { Store } from './store.js';

export class UserError extends Error {}

const LEVELS = ['read', 'work', 'full'];

export class App extends EventEmitter {
  constructor({ dataDir, run = runAgent, viewPage = null, openMedia = null, startSpeech, patience, secrets = noSecrets, connectWeb, openLink = null, workspaceDir = path.join(os.homedir(), 'Documents', 'HG Hoi Dong AI') }) {
    super();
    this.setMaxListeners(100);
    this.store = new Store(dataDir);
    this.run = run;
    this.secrets = secrets;
    this.geminiKey = '';
    if (this.settings.geminiKey) this.#loadGemini();
    this.patience = patience; // chờ AI chậm thêm bao lâu sau khi đã có AI khác trả lời
    this.viewPage = viewPage; // chỉ có khi chạy bằng ứng dụng, vì cần trình duyệt của Electron
    this.workspaceDir = workspaceDir;
    this.openMedia = openMedia;
    this.websites = new Websites({ dir: path.join(dataDir, 'website'), settings: this.store.settings, secrets, viewPage, connect: connectWeb, open: openLink });
    this.speech = new Speech({ dir: path.join(dataDir, 'giong-noi'), start: startSpeech, onChange: () => this.emit('event', { type: 'speech', speech: this.speech.status }) });
    this.snapshots = new Snapshots(path.join(dataDir, 'snapshots'), findExecutable('git'));
    this.jobs = new Map();   // sessionId -> AbortController
    this.locks = new Map();  // sessionId -> thư mục đang được sửa
    this.health = {};
    this.noTier = new Set(); // AI mà gói của người dùng không có model nhẹ
    this.out = new Map();    // lượt dùng đã hết: nhóm lượt -> giờ có lại
    this.usage = {};         // hạn mức mà CLI tự báo, hiện chỉ Claude có
  }

  get settings() { return this.store.settings; }

  async #loadGemini() { this.#useGemini(await this.secrets.get('gemini')); }

  #useGemini(key) {
    this.geminiKey = key;
    geminiByKey(!!key);
    this.emit('event', { type: 'agents' });
  }

  // Lưu hoặc xoá khoá API Gemini. Khoá được thử với Google trước khi lưu và không bao giờ trả ra giao diện.
  async configureGemini(value, check = checkGeminiKey) {
    const key = String(value || '').trim();
    if (key) {
      if (!/^[\w.-]{20,200}$/.test(key)) throw new UserError('Khoá này không đúng dạng khoá API Gemini.');
      try { await check(key); } catch (e) { throw new UserError(`Google không nhận khoá này. ${e.message}`); }
    }
    await this.secrets.set('gemini', key);
    this.settings.geminiKey = !!key;
    this.store.saveSettings();
    delete this.health.gemini;
    this.out.delete('gemini');
    this.#useGemini(key);
  }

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
    for (const d of [this.#webDir(s), this.#fileDir(s)]) fs.rmSync(d, { recursive: true, force: true });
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

  #note(s, text, more = {}) { this.#message(s, { role: 'system', text, ...more }); }

  webImage(id, name) { return path.join(this.#webDir(this.session(id)), name); }

  // remote: lệnh đến từ điện thoại không bao giờ chạy ở mức toàn quyền.
  // Đang chạy thì yêu cầu mới vào hàng chờ và tự chạy khi tới lượt.
  send(id, { text, mode = 'solo', agents = [], files = [], thinking = 'thuong', remote = false, given = '' }) {
    const s = this.session(id);
    const attached = [...new Set(files)].filter((f) => Object.hasOwn(s.files ??= {}, f));
    const body = String(text || '').trim() || (attached.length ? 'Hãy xem các tệp đính kèm.' : '');
    if (!body) throw new UserError('Chưa có nội dung.');
    if (body.length > 200_000) throw new UserError('Nội dung quá dài.');
    const picked = [...new Set(agents)].filter((a) => AGENT_IDS.includes(a));
    if (!picked.length) throw new UserError('Hãy chọn ít nhất một AI.');
    // given: phương án người dùng mang tới, thường là kết quả nghiên cứu chuyên sâu trên web. Có nó thì nhóm bỏ qua vòng bàn.
    const plan = mode === 'council' ? String(given || '').trim() : '';
    if (plan.length > 100_000) throw new UserError('Phương án dài quá 100.000 ký tự. Hãy nhờ AI trên web rút gọn rồi dán lại.');
    if (plan && !picked.some((a) => AGENTS[a].worker)) throw new UserError('Hãy chọn ít nhất một AI làm được việc: Claude, Codex, Antigravity hoặc Hermes.');
    if (mode === 'council' && !plan && picked.length < 2) throw new UserError('Làm việc chung cần ít nhất hai AI.');
    const item = { id: crypto.randomUUID(), text: body, mode: mode === 'council' ? 'council' : 'solo', agents: picked, files: attached, thinking: thinking === 'sau' ? 'sau' : 'thuong', remote: !!remote, given: plan };
    if (this.jobs.has(s.id)) {
      if ((s.queue ??= []).length >= 50) throw new UserError('Hàng chờ đã đầy.');
      s.queue.push(item);
      this.#changed(s);
      return { queued: s.queue.length };
    }
    this.#run(s, item);
    return { queued: 0 };
  }

  unqueue(id, itemId) {
    const s = this.session(id);
    s.queue = (s.queue || []).filter((x) => x.id !== itemId);
    this.#changed(s);
  }

  resumeQueue(id) {
    const s = this.session(id);
    if (s.pending) throw new UserError('Hãy duyệt hoặc bỏ phương án đang chờ trước.');
    s.paused = false;
    this.#next(s);
  }

  #next(s) {
    if (!s.queue?.length || s.paused || s.pending || this.jobs.has(s.id) || this.closed || !this.store.sessions.has(s.id)) return;
    const item = s.queue.shift();
    try {
      this.#run(s, item);
    } catch (e) {
      s.queue.unshift(item);
      s.paused = true;
      this.#note(s, `Hàng chờ tạm dừng: ${e.message}`);
      this.#changed(s);
    }
  }

  async attach(id, name, stream) {
    const s = this.session(id);
    const f = await saveFile(this.#fileDir(s), name, stream);
    if (!this.store.sessions.has(id)) { fs.rmSync(this.#fileDir(s), { recursive: true, force: true }); throw new UserError('Phiên đã bị xoá.'); }
    (s.files ??= {})[f.id] = f;
    this.store.save(s);
    return { id: f.id, name: f.name, size: f.size, kind: f.kind };
  }

  #fileDir(s) { return path.join(this.store.dir, 'tep', s.id); }

  #run(s, { text: body, mode, agents: picked, files, thinking, remote, given = '' }) {
    const level = remote && s.level === 'full' ? 'work' : s.level;
    const writes = level !== 'read' && picked.some((a) => AGENTS[a].worker);
    const signal = this.#begin(s, writes);
    this.#decide(s, 'thay');
    s.paused = false;
    // 'thuong': model nhẹ, bàn một vòng. 'sau': model mặc định của từng AI, thêm vòng phản biện.
    s.thinking = thinking;
    if (!s.messages.length) { s.title = body.split('\n')[0].slice(0, 70); this.#changed(s); }
    const context = this.#history(s);
    const asked = this.#message(s, { role: 'user', text: body, to: picked, mode, given: given.length || undefined, files: files.map((f) => { const { id, name, kind } = s.files[f]; return { id, name, kind }; }) });
    this.#finish(s, this.#prepare(s, asked, files.map((f) => s.files[f]), signal).then(() => (mode === 'council'
      ? this.#council(s, { request: withFiles(asked), context, team: picked, level, signal, given }, asked)
      : this.#solo(s, { asked, agents: picked, level, signal }))));
  }

  // Tải mã nguồn mới nhất trước khi nhóm làm. Không tải được thì vẫn làm tiếp phần việc không cần tới web.
  async #site(s, text, level, signal) {
    if (level === 'read') return null;
    const ready = [];
    for (const w of this.websites.pick(s.folder, text)) {
      this.#note(s, `Đang tải bản mới nhất của ${w.host} về thư mục ${w.folderName}.`);
      try {
        const r = await w.pull(s.folder, { signal });
        if (signal.aborted) throw new Cancelled();
        const have = [r.files && `${r.files} tệp mã nguồn`, r.pages && `nội dung ${r.pages} trang và bài viết`].filter(Boolean).join(' và ') || '0 tệp';
        this.#note(s, `${w.host}: đã có ${have}, ${r.got} mục mới tải.${r.merge.length ? ` Web đã đổi cùng chỗ nhóm đang sửa, cần gộp: ${r.merge.join(', ')}` : ''}`);
        ready.push(w);
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        this.#note(s, `Chưa tải được ${w.host} nên lần này nhóm không sửa được web này: ${e.message}`);
      }
    }
    return this.#siteFor(s, ready, signal);
  }

  #siteFor(s, sites, signal) {
    return sites.length ? {
      sites,
      brief: () => sites.map((w) => w.brief(s.folder)).join('\n\n'),
      more: async (texts) => {
        for (const w of sites) {
          // Đường dẫn có ghi thư mục của website nào thì chỉ hỏi website đó.
          const own = texts.map((t) => t.split('\n').filter((l) => !sites.some((x) => x !== w && l.includes(`${x.folderName}/`))).join('\n'));
          try {
            const r = await w.more(s.folder, own, signal);
            if (r) this.#note(s, `Đã tải thêm mã nguồn của ${w.host} theo yêu cầu của nhóm: ${r.want.join(', ')}`);
          } catch (e) { this.#note(s, `Không tải thêm được mã nguồn của ${w.host}: ${e.message}`); }
        }
      },
    } : null;
  }

  // Thẻ do bản cũ tạo chưa ghi website nào.
  #siteOf(m) { return this.websites.get(m.siteId || new URL(m.site).hostname.replace(/^www\./, '')); }

  // Nhóm sửa xong bản sao của website: đưa lên ngay, hoặc hiện nút cho người dùng bấm.
  async #offer(s, sites, checked) { for (const w of sites) await this.#offerOne(s, w, checked); }

  async #offerOne(s, w, checked) {
    const { list, refused, merge } = w.changes(s.folder);
    for (const m of s.messages) if (m.kind === 'web' && m.state === 'cho' && m.site === w.config.url) { m.state = 'cu'; this.#update(s, m); }
    if (!list.length && !merge.length) return;
    const m = this.#message(s, {
      role: 'result', kind: 'web', text: '', state: 'cho', site: w.config.url, siteId: w.host, dir: w.folderName,
      files: list.slice(0, 200).map(({ path: p, status }) => ({ path: p, status })), refused: refused.slice(0, 20), merge: merge.slice(0, 20),
    });
    // Lệnh từ xa bị hạ xuống mức sửa trong thư mục, nhưng phiên đã được đặt Toàn quyền trên máy tính thì vẫn tự công khai.
    if (checked && s.level === 'full' && w.config.auto && !merge.length) await this.#publish(s, m);
  }

  async #publish(s, m) {
    Object.assign(m, { state: 'dang-dua', error: '' });
    this.#update(s, m);
    try {
      const r = await this.#siteOf(m).publish(s.folder, (t) => this.#note(s, t));
      Object.assign(m, { state: 'xong', backup: r.id, files: r.files, checked: r.checked, at: Date.now() });
    } catch (e) {
      Object.assign(m, { state: 'cho', error: e.message });
    }
    this.#update(s, m);
  }

  #webMessage(s, messageId, state) {
    const m = s.messages.find((x) => x.id === messageId);
    if (m?.kind !== 'web' || m.state !== state) throw new UserError('Việc này không còn áp dụng được. Hãy xem thông báo mới nhất.');
    return m;
  }

  publishWeb(id, messageId) {
    const s = this.session(id);
    const m = this.#webMessage(s, messageId, 'cho');
    this.#begin(s, true);
    this.#finish(s, this.#publish(s, m));
  }

  // Bỏ thẻ chờ công khai. Bản sửa vẫn nằm trong thư mục, lần sửa sau sẽ hiện lại.
  dropWeb(id, messageId) {
    const s = this.session(id);
    const m = this.#webMessage(s, messageId, 'cho');
    m.state = 'bo';
    this.#update(s, m);
  }

  undoWeb(id, messageId) {
    const s = this.session(id);
    const m = this.#webMessage(s, messageId, 'xong');
    const w = this.#siteOf(m);
    this.#begin(s, true);
    this.#finish(s, w.undo(m.backup).then(({ restored, kept }) => {
      m.state = 'da-tra-lai';
      this.#update(s, m);
      this.#note(s, `Đã trả ${restored} mục trên web về bản trước.${kept.length ? ` Giữ nguyên ${kept.join(', ')} vì đã được sửa tiếp sau đó.` : ''}`);
    }));
  }

  // Người dùng vừa bấm Chấp thuận trên trang WordPress.
  async finishWebsite(raw) {
    const host = await this.websites.linked(raw);
    if (!host) return;
    this.store.saveSettings();
    this.emit('event', { type: 'website', host });
  }

  async configureWebsite(data) {
    try {
      return await this.websites.configure(data);
    } catch (e) {
      throw e instanceof SiteError ? new UserError(e.message) : e;
    } finally {
      this.store.saveSettings();
    }
  }

  // Tách khung hình và lời nói trước, để AI nào cũng dùng được nội dung video.
  async #prepare(s, asked, files, signal) {
    if (!files.length) return;
    if (files.some((f) => !f.read && (f.kind === 'video' || f.kind === 'audio'))) this.#note(s, 'Đang tách khung hình và lời nói từ tệp gửi kèm.');
    for (const f of files) {
      await readMedia(f, { openMedia: this.openMedia, speech: this.speech, language: this.settings.speechLanguage });
      if (signal.aborted) throw new Cancelled();
    }
    asked.attach = describeFiles(files);
    this.#update(s, asked);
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
    this.#decide(s, 'lam');
    this.#note(s, 'Bạn đã duyệt phương án. Nhóm bắt đầu làm.');
    const material = new Material({ folder: s.folder, dir: this.#webDir(s), signal }).restore(p.material);
    const council = this.#makeCouncil(s, { ...p, level, signal, material, site: this.#siteFor(s, this.websites.pick(s.folder, p.request), signal) });
    this.#finish(s, this.#execute(s, council, { ...p.plan, unanimous: true }, level));
  }

  reject(id) {
    const s = this.session(id);
    if (!s.pending) return;
    this.#decide(s, 'bo');
    s.status = 'idle';
    this.#note(s, 'Đã bỏ phương án này.');
    this.#changed(s);
    this.#next(s);
  }

  // Khép phương án đang chờ và ghi lại kết cục, để thẻ của nó không còn trông như đang đòi duyệt.
  #decide(s, decision) {
    const m = s.pending && s.messages.findLast((x) => x.kind === 'plan');
    s.pending = null;
    if (m) { m.decision = decision; this.#update(s, m); }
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
      if (s.queue?.length) s.paused = true; // dừng hoặc lỗi thì chờ người dùng, không đốt tiếp lượt AI
      this.#note(s, e instanceof Cancelled ? 'Đã dừng.' : `Không hoàn tất được: ${e.message}`);
    } finally {
      this.#bill(s);
      this.jobs.delete(s.id);
      this.locks.delete(s.id);
      s.status = s.pending ? 'waiting' : 'idle';
      this.#changed(s);
      this.emit('busy', this.jobs.size);
      this.emit('finished', s);
      this.#next(s);
    }
  }

  // Ghi số lượt gọi và token của việc vừa xong, để người dùng thấy việc nào tốn.
  #bill(s) {
    const from = s.messages.findLastIndex((m) => m.role === 'user') + 1;
    const calls = s.messages.slice(from).filter((m) => m.role === 'agent' && !m.billed && m.ms !== undefined);
    if (!calls.length) return;
    const sum = (k) => calls.reduce((t, m) => t + (m.used?.[k] || 0), 0);
    const who = Object.entries(Object.groupBy(calls, (m) => m.agent)).map(([a, l]) => `${AGENTS[a].name} ${l.length}`).join(', ');
    const silent = [...new Set(calls.filter((m) => !m.used && m.status === 'done').map((m) => AGENTS[m.agent].name))];
    const num = (v) => v.toLocaleString('vi-VN');
    for (const m of calls) m.billed = true;
    const last = s.messages.findLast((m) => m.role === 'agent' || m.role === 'result');
    last.bill = `Đã gọi ${calls.length} lượt (${who}).${sum('input') + sum('output') ? ` ${num(sum('input') - sum('cached') + sum('output'))} token mới, ${num(sum('cached'))} token đọc lại từ bộ nhớ đệm.` : ''}${silent.length ? ` ${silent.join(', ')} không cho biết số token.` : ''}`;
    this.#update(s, last);
  }

  async #call(s, agent, prompt, { phase = '', title = '', level, tier = '', resume = '', before = null, dirs = [], signal, skip }) {
    if (phase && this.#outUntil(agent)) return { ok: false, kind: 'quota', error: this.#outText(agent), text: '', ms: 0, used: null };
    const msg = this.#message(s, { role: 'agent', agent, phase, title, status: 'running', tools: [] });
    let last = 0;
    const own = this.settings.models[agent] || '';
    const pick = !own && s.thinking !== 'sau' && !this.noTier.has(agent) ? AGENTS[agent].cli.tiers?.[tier] : null;
    // Biết chắc còn hết lượt thì nhóm bỏ qua luôn, khỏi mở CLI chỉ để nhận lại câu báo lỗi. Ra lệnh riêng thì vẫn gọi thử.
    const ask = (choice) => this.run({
      agent, prompt, level, resume, dirs, apiKey: agent === 'gemini' ? this.geminiKey : '', signal: skip ? AbortSignal.any([signal, skip]) : signal, cwd: s.folder, ...choice,
      onEvent: (ev) => {
        if (ev.type === 'usage') { this.usage[agent] = { used: ev.used, period: ev.period }; this.emit('event', { type: 'agents' }); return; }
        if (ev.type === 'live') msg.text = ev.text;
        if (ev.type === 'tool') msg.tools = [...msg.tools, ev.text].slice(-40);
        const now = Date.now();
        if (ev.type === 'tool' || now - last > 150) { last = now; this.#update(s, msg); }
      },
    });
    let res = await ask(pick || { model: own });
    if (pick && res.kind === 'model') {
      // Gói không có model nhẹ này, hoặc CLI đời cũ: dùng thiết lập mặc định từ đây tới khi mở lại ứng dụng.
      this.noTier.add(agent);
      this.#note(s, `${AGENTS[agent].name} không chạy được ở mức nhẹ nên dùng thiết lập mặc định của nó.`);
      res = await ask({ model: '' });
    }
    if (res.kind === 'cancelled' && !signal.aborted) res = { ...res, kind: 'slow', error: 'Quá chậm nên nhóm đi tiếp, không chờ nữa.' };
    msg.status = res.ok ? 'done' : res.kind === 'cancelled' ? 'cancelled' : 'error';
    if (res.ok) msg.text = res.text;
    else msg.error = res.error;
    msg.ms = res.ms;
    if (res.used) msg.used = before ? { input: res.used.input - before.input, cached: res.used.cached - before.cached, output: res.used.output - before.output } : res.used;
    this.#update(s, msg);
    this.#remember(agent, res);
    return res.kind === 'quota' && this.#outUntil(agent) ? { ...res, error: this.#outText(agent) } : res;
  }

  // ChatGPT với Codex, và Gemini (khi không có khoá riêng) với Antigravity, ăn chung một lượt dùng: một bên hết là cả hai hết.
  #pool(agent) { return agent === 'gemini' && this.geminiKey ? 'gemini' : AGENTS[agent].cli.bin; }

  #remember(agent, res) {
    const pool = this.#pool(agent);
    if (res.ok) { if (!this.out.delete(pool)) return; } else {
      if (res.kind !== 'quota') return;
      // Không báo giờ thì chỉ nghỉ 10 phút, và chỉ với hai lượt dùng chung. Claude có hạn mức theo model nên không suy ra được cho lượt sau.
      const until = resetAt(res.error) || (['codex', 'agy'].includes(pool) ? Date.now() + 10 * 60_000 : 0);
      if (!until) return;
      this.out.set(pool, { until, exact: !!resetAt(res.error) });
    }
    this.emit('event', { type: 'agents' });
  }

  #outUntil(agent) {
    const o = this.out.get(this.#pool(agent));
    return o && o.until > Date.now() ? o.until : 0;
  }

  #outText(agent) {
    const o = this.out.get(this.#pool(agent));
    return `${AGENTS[agent].name} đã hết lượt dùng của gói${o.exact ? `, có lại lúc ${clock(o.until)}` : ''}.`;
  }

  // Ra lệnh riêng: mỗi AI giữ mạch trò chuyện của chính nó, và được bổ sung những gì nó chưa thấy.
  async #solo(s, { asked, agents, level, signal }) {
    const start = s.messages.indexOf(asked);
    const tierOf = (agent) => (level === 'read' || !AGENTS[agent].worker ? 'light' : 'mid');
    const dirs = this.#fileDirs(s);
    let ok = 0;
    const site = await this.#site(s, asked.text, level, signal);
    const one = async (agent) => {
      const strict = AGENTS[agent].cli.strictResume;
      const how = strict ? [level, s.thinking, this.settings.models[agent] || ''].join() : '';
      const old = s.native[agent];
      const seen = strict && old?.how !== how ? null : old;
      const persona = AGENTS[agent].persona ? `${AGENTS[agent].persona}\n\n` : '';
      const build = (from, intro) => {
        const missed = this.#history(s, from, { agent, asked });
        return `${intro}${missed ? `<da_trao_doi>\n${missed}\n</da_trao_doi>\n\n` : ''}${site ? `${site.brief()}\n\n` : ''}${withFiles(asked)}`;
      };
      let res = seen?.sid
        ? await this.#call(s, agent, build(seen.upto, ''), { level, tier: tierOf(agent), signal, dirs, resume: seen.sid, before: strict ? seen.used : null })
        : await this.#call(s, agent, build(0, persona), { level, tier: tierOf(agent), signal, dirs });
      if (!res.ok && res.kind === 'failed' && seen?.sid && /session|conversation|thread|not found|no such/i.test(res.error)) {
        // Phiên gốc của CLI đã mất: mở phiên mới và kể lại toàn bộ.
        res = await this.#call(s, agent, build(0, persona), { level, tier: tierOf(agent), signal, dirs });
      }
      if (res.ok) { ok++; s.native[agent] = { sid: res.sessionId, upto: start + 1, ...(strict && { how, used: res.used }) }; }
      if (res.kind === 'cancelled') throw new Cancelled();
    };
    // Nhiều AI cùng được phép sửa thì chạy lần lượt, chỉ đọc thì chạy song song.
    if (level === 'read' || agents.filter((a) => AGENTS[a].worker).length < 2) {
      const all = await Promise.allSettled(agents.map(one));
      const bad = all.find((r) => r.status === 'rejected');
      if (bad) throw bad.reason;
    } else for (const a of agents) await one(a);
    if (ok && site) await this.#offer(s, site.sites, false);
    if (!ok && s.queue?.length) { s.paused = true; this.#note(s, 'Hàng chờ tạm dừng vì lượt vừa rồi không AI nào trả lời được.'); }
  }

  #fileDirs(s) { return Object.keys(s.files || {}).length ? [this.#fileDir(s)] : []; }

  // Bỏ câu đang hỏi và những gì chính AI đó đã nói, vì nó tự nhớ được.
  #history(s, from = 0, { agent = '', asked = null } = {}) {
    const lines = s.messages.slice(from)
      .filter((m) => m !== asked && m.text && (m.role === 'user' || (m.role === 'agent' && m.status === 'done' && (m.agent !== agent || !from) && !['propose', 'critique', 'vote', 'accept', 'plan'].includes(m.phase)) || m.role === 'result'))
      .map((m) => `${m.role === 'user' ? 'Người dùng' : m.role === 'result' ? 'Cả nhóm' : AGENTS[m.agent].name}: ${withFiles(m)}`);
    return lines.join('\n\n').slice(-24_000);
  }

  #webDir(s) { return path.join(this.store.dir, 'trang-web', s.id); }

  #makeCouncil(s, { request, context, team, level, signal, material, site, given = '' }) {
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
      call: (agent, prompt, opts) => this.#call(s, agent, prompt, { ...opts, dirs: [...material.dirs, ...this.#fileDirs(s)], signal }),
      note: (t, pages) => this.#note(s, t, pages ? { shots: shots(pages) } : {}),
      team, request, context, level, snapshot, material, site, given,
      patience: this.patience, lead: this.settings.lead, thinking: s.thinking,
      reserve: this.settings.hermesReserve && findExecutable('hermes') ? ['hermes'] : [],
    });
  }

  // Người bàn hết lượt cả thì những AI đã chọn mà còn lượt làm luôn, không gọi thêm AI ngoài nhóm.
  async #council(s, opts, asked) {
    const talkers = opts.team.filter((a) => !AGENTS[a].worker);
    const workers = opts.team.filter((a) => AGENTS[a].worker);
    try {
      if (!opts.given && talkers.length && workers.length && talkers.every((a) => this.#outUntil(a))) throw new TalkersOut(talkers);
      await this.#meet(s, opts);
    } catch (e) {
      if (!(e instanceof TalkersOut)) throw e;
      const left = workers.filter((a) => !this.#outUntil(a));
      const why = talkers.map((a) => (this.#outUntil(a) ? this.#outText(a) : `${AGENTS[a].name} không trả lời được.`)).join(' ');
      if (!left.length) throw new Error(`${why} Các AI làm việc cũng đã hết lượt.`);
      this.#note(s, `${why} Lần này ${left.map((a) => AGENTS[a].name).join(', ')} làm luôn. Muốn có phương án nghiên cứu sâu thì bấm Bàn trên web.`);
      if (left.length > 1) await this.#meet(s, { ...opts, team: left });
      else await this.#solo(s, { asked, agents: left, level: opts.level, signal: opts.signal });
    }
  }

  async #meet(s, opts) {
    const dir = this.#webDir(s);
    fs.rmSync(dir, { recursive: true, force: true });
    const material = new Material({ folder: s.folder, dir, view: this.viewPage, signal: opts.signal });
    const site = await this.#site(s, opts.request, opts.level, opts.signal);
    if (this.viewPage && findUrls(opts.request).length) this.#note(s, 'Đang mở trang web để cả nhóm cùng xem giao diện.');
    await material.open(opts.request);
    if (opts.signal.aborted) throw new Cancelled();
    if (material.seen.length) this.#note(s, `Đã chụp ${material.seen.length} trang ở khổ máy tính và điện thoại: ${material.seen.map((p) => p.url).join(', ')}`, { shots: shots(material.seen) });
    else if (material.wanted) this.#note(s, 'Không mở được trang web để chụp giao diện. Nhóm chỉ dựa vào chữ đọc được.');
    const council = this.#makeCouncil(s, { ...opts, material, site });
    const plan = await council.plan();
    const votes = (plan.votes || []).map((v) => ({ agent: v.id, agree: v.agree, reason: v.reason, notes: v.notes }));
    this.#message(s, {
      role: 'result', kind: 'plan', text: plan.plan, agreed: plan.agreed, votes, reason: plan.reason,
      tasks: plan.tasks.map((t) => ({ id: t.id, agent: t.agent, title: t.title })), notes: plan.notes,
    });
    if (!plan.tasks.length) return;
    if (opts.level === 'read') { this.#note(s, 'Phiên đang ở mức chỉ đọc nên nhóm dừng ở phương án.'); return; }
    if (plan.agreed && this.settings.autoExecute) { await this.#execute(s, council, plan, opts.level); return; }
    s.pending = {
      request: opts.request, context: opts.context, team: council.alive, given: opts.given,
      plan: { plan: plan.plan, tasks: plan.tasks, notes: plan.notes }, material: material.save(),
      why: plan.agreed ? 'Nhóm đã chốt phương án, chờ bạn duyệt.' : 'Nhóm chưa chốt được phương án. Bạn xem phương án và ý kiến còn lại rồi quyết định.',
    };
  }

  async #execute(s, council, plan, level) {
    const out = await council.execute(plan);
    const c = out.change;
    this.#message(s, {
      role: 'result', kind: 'report', text: out.report, ok: out.ok, reviewer: out.reviewer, independent: out.independent,
      files: c ? c.files.slice(0, 200) : null, undo: c?.files.length ? { before: c.before, after: c.after } : null,
    });
    if (council.site) await this.#offer(s, council.site.sites, out.ok && !!plan.unanimous); // còn ý phản đối thì không tự công khai, chờ bấm nút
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
      found: (id === 'gemini' && !!this.geminiKey) || !!findExecutable(AGENTS[id].cli.bin), model: this.settings.models[id] || '', health: this.health[id] || null, out: this.#outUntil(id) ? this.#outText(id) : '', usage: this.usage[id] || null,
    }));
  }

  // Gọi thật một câu ngắn. Đây là cách duy nhất biết chắc AI đã đăng nhập và còn lượt.
  async test(agent) {
    if (!AGENT_IDS.includes(agent)) throw new UserError('Không có AI này.');
    const cwd = path.join(this.store.dir, 'test');
    fs.mkdirSync(cwd, { recursive: true });
    this.health[agent] = { status: 'testing' };
    this.emit('event', { type: 'agents' });
    const r = await this.run({ agent, cwd, level: 'read', model: this.settings.models[agent] || '', apiKey: agent === 'gemini' ? this.geminiKey : '', prompt: 'Chỉ trả lời đúng một từ: OK',
      onEvent: (ev) => { if (ev.type === 'usage') this.usage[agent] = { used: ev.used, period: ev.period }; }, timeoutMs: 6 * 60_000 });
    this.#remember(agent, r);
    this.health[agent] = r.ok ? { status: 'ok', ms: r.ms, at: Date.now() } : { status: 'error', error: r.error, at: Date.now() };
    this.emit('event', { type: 'agents' });
    return this.health[agent];
  }

  close() {
    this.closed = true;
    this.speech.close();
    for (const c of this.jobs.values()) c.abort();
    this.store.flush();
  }
}

const clock = (t) => { const d = new Date(t); return `${d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} ngày ${d.getDate()}/${d.getMonth() + 1}`; };
const noSecrets = { get: async () => '', set: async () => { throw new UserError('Chỉ lưu được mật khẩu khi chạy bằng ứng dụng trên máy tính.'); } };
// Ảnh đầu trang ở hai khổ màn hình, để người dùng thấy đúng thứ nhóm đang xem.
const shots = (pages) => pages.filter((p) => p.images.length).map((p) => ({ url: p.url, at: Date.now(), images: ['may-tinh', 'dien-thoai'].map((k) => p.images.map((f) => path.basename(f)).find((n) => n.includes(k))).filter(Boolean) }));
const withFiles = (m) => (m.attach ? `${m.text}\n\n${m.attach}` : m.text);

export function publicSession(s, full = true) {
  const { messages, native, pending, files, queue = [], ...head } = s;
  return { ...head, queue: queue.map((q) => ({ id: q.id, text: q.text, mode: q.mode, agents: q.agents, files: q.files.map((f) => files?.[f]?.name).filter(Boolean) })), pending: pending && { why: pending.why }, ...(full ? { messages } : {}) };
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
