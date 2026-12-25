// Lưu phiên và cài đặt thành tệp JSON trong thư mục dữ liệu của ứng dụng.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_IDS } from './agents.js';

export const DEFAULTS = {
  team: ['chatgpt', 'gemini', 'claude', 'codex', 'antigravity'], // hai AI đầu bàn, các AI sau nghiệm thu và làm
  lead: 'claude',
  autoExecute: true,      // thống nhất xong thì tự làm
  hermesReserve: false,   // AI làm việc hết lượt cả thì gọi Hermes vào thay. Hermes không bao giờ bàn thay ChatGPT, Gemini
  geminiKey: false,       // có khoá API Gemini, khoá lưu riêng
  models: {},
  speechLanguage: 'vi',
  remote: { enabled: false, address: '' },
  keepAwake: true,
  startAtLogin: false,
  autoUpdate: true,
  telegram: { enabled: false, chats: [] },
  devices: [],
  folders: [],
  websites: [],           // các website đã nối, mật khẩu lưu riêng
};

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.sessionsDir = path.join(dir, 'sessions');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.sessions = new Map();
    this.timers = new Map();
    const old = read(path.join(dir, 'settings.json'));
    this.settings = { ...structuredClone(DEFAULTS), ...(old || {}) };
    // Bản cũ chưa chia tầng bàn và tầng làm: thêm hai AI bàn vào nhóm đúng một lần.
    if (old && !old.staged) this.settings.team = [...new Set(['chatgpt', 'gemini', ...this.settings.team])];
    this.settings.staged = true;
    // Trước 0.8.0 Hermes tự vào thay. Tắt đúng một lần, ai cần thì bật lại trong Cài đặt.
    if (!this.settings.hermesAsked) this.settings.hermesReserve = false;
    this.settings.hermesAsked = true;
    // Bản cũ chỉ nối được một website.
    if (this.settings.website) this.settings.websites = [{ ...this.settings.website, first: true }];
    delete this.settings.website;
    this.settings.team = this.settings.team.filter((a) => AGENT_IDS.includes(a));
    for (const f of fs.readdirSync(this.sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      const s = read(path.join(this.sessionsDir, f));
      if (!s?.id) continue;
      // Ứng dụng tắt giữa chừng: đánh dấu lại để không hiện "đang chạy" mãi.
      if (s.status === 'running') s.status = 'idle';
      for (const m of s.messages) if (m.status === 'running') { m.status = 'error'; m.error = 'Bị ngắt vì ứng dụng đã tắt.'; }
      if (s.queue?.length) s.paused = true;
      this.sessions.set(s.id, s);
    }
  }

  create(folder) {
    const now = Date.now();
    const s = { id: crypto.randomUUID(), title: 'Việc mới', folder, level: 'work', status: 'idle', createdAt: now, updatedAt: now, messages: [], native: {}, pending: null };
    this.sessions.set(s.id, s);
    this.save(s);
    return s;
  }

  // Gộp các lần ghi dồn dập khi chữ đang chạy ra.
  save(s) {
    if (this.timers.has(s.id)) return;
    this.timers.set(s.id, setTimeout(() => this.#write(s), 400));
  }

  #write(s) {
    clearTimeout(this.timers.get(s.id));
    this.timers.delete(s.id);
    if (this.sessions.has(s.id)) write(path.join(this.sessionsDir, `${s.id}.json`), s);
  }

  remove(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.sessions.delete(id);
    fs.rmSync(path.join(this.sessionsDir, `${id}.json`), { force: true });
  }

  saveSettings() { write(path.join(this.dir, 'settings.json'), this.settings); }

  flush() { for (const id of [...this.timers.keys()]) { const s = this.sessions.get(id); if (s) this.#write(s); } }
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Ghi ra tệp tạm rồi đổi tên, để mất điện giữa chừng không làm hỏng tệp cũ.
function write(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
