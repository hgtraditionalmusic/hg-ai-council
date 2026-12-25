// Máy chủ nhỏ phục vụ giao diện. Cửa sổ máy tính và điện thoại dùng chung một giao diện.
//
// Máy tính: chỉ nghe ở 127.0.0.1 và cần khoá sinh mới mỗi lần mở ứng dụng.
// Điện thoại: chỉ nghe ở địa chỉ được chọn khi bật điều khiển từ xa, và phải ghép đôi bằng mã dùng một lần.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { AGENT_IDS } from './agents.js';
import { publicSession, UserError } from './app.js';
import { fromInt16 } from './speech.js';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ui');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
};
const PAIR_MS = 5 * 60_000;
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

// Mã ghép đôi: 8 ký tự dễ đọc, dùng một lần, hết hạn sau 5 phút, sai 5 lần thì huỷ.
export class Pairing {
  #code = null;
  create() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    this.#code = { value: Array.from(crypto.randomBytes(8), (b) => abc[b % 32]).join(''), until: Date.now() + PAIR_MS, tries: 0 };
    return this.#code.value;
  }

  redeem(value) {
    const c = this.#code;
    if (!c || Date.now() > c.until) return false;
    const ok = hash(String(value).trim().toUpperCase()) === hash(c.value);
    if (ok || ++c.tries >= 5) this.#code = null;
    return ok;
  }
}

// Địa chỉ dùng cho điện thoại. Tailscale được ưu tiên vì mã hoá đường truyền và dùng được khi ở ngoài.
export function addresses() {
  const out = [];
  for (const [nic, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const [x, y] = a.address.split('.').map(Number);
      const tailscale = x === 100 && y >= 64 && y < 128;
      const lan = x === 10 || (x === 172 && y >= 16 && y < 32) || (x === 192 && y === 168);
      if (tailscale || lan) out.push({ address: a.address, kind: tailscale ? 'tailscale' : 'lan', nic });
    }
  }
  return out.sort((a, b) => (a.kind === 'tailscale' ? 0 : 1) - (b.kind === 'tailscale' ? 0 : 1));
}

export class Server {
  constructor(app, { port = 4717, onSettings = () => {}, telegram = null, updater = null, version = '' } = {}) {
    Object.assign(this, { app, port, onSettings, telegram, updater, version });
    this.token = crypto.randomBytes(32).toString('hex');
    this.pairing = new Pairing();
    this.remote = null;
    this.remoteError = '';
    this.streams = new Set();
    app.on('event', (e) => this.#broadcast(e));
  }

  async start() {
    this.local = http.createServer((q, r) => this.#handle(q, r));
    try {
      await listen(this.local, this.port, '127.0.0.1');
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      await listen(this.local, 0, '127.0.0.1');
    }
    this.port = this.local.address().port;
    await this.applyRemote();
    this.ping = setInterval(() => { for (const s of this.streams) s.res.write(': ping\n\n'); }, 25_000);
    this.ping.unref();
    return `http://127.0.0.1:${this.port}/`;
  }

  async applyRemote() {
    const { enabled, address } = this.app.settings.remote;
    if (this.remote) {
      for (const s of this.streams) if (s.device) s.res.end();
      this.remote.closeAllConnections();
      await new Promise((r) => { this.remote.close(r); });
      this.remote = null;
    }
    this.remoteError = '';
    if (!enabled) return;
    const pick = addresses().find((a) => a.address === address) || addresses()[0];
    if (!pick) { this.remoteError = 'Máy chưa nối mạng nên chưa mở được cho điện thoại.'; return; }
    const server = http.createServer((q, r) => this.#handle(q, r));
    try {
      await listen(server, this.port, pick.address);
      this.remote = server;
      this.remoteHost = `${pick.address}:${this.port}`;
    } catch (e) {
      this.remoteError = `Không mở được cổng ${this.port}: ${e.message}`;
    }
  }

  async stop() {
    clearInterval(this.ping);
    for (const s of [this.local, this.remote]) { s?.closeAllConnections(); s?.close(); }
  }

  #identify(req) {
    const token = /(?:^|;\s*)hg=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
    if (!token) return null;
    if (crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.token))) return { local: true };
    const device = this.app.settings.devices.find((d) => d.hash === hash(token));
    return device && this.app.settings.remote.enabled ? { local: false, device: device.id } : null;
  }

  // Chặn trang web lạ mượn trình duyệt để gọi vào (DNS rebinding, CSRF).
  #trusted(req) {
    const host = req.headers.host || '';
    const known = [`127.0.0.1:${this.port}`, `localhost:${this.port}`, this.remote && this.remoteHost].includes(host)
      || (this.app.settings.remote.enabled && /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:\d+)?$/i.test(host));
    const origin = req.headers.origin;
    if (!known) return false;
    return !origin || origin === `http://${host}` || origin === `https://${host}`;
  }

  #broadcast(e) {
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const s of this.streams) {
      // Điện thoại mất sóng không được làm đầy bộ nhớ: cắt luồng, trang sẽ tự nối lại và tải mới.
      if (s.res.writableLength > 4_000_000) s.res.destroy();
      else s.res.write(line);
    }
  }

  async #handle(req, res) {
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra });
      res.end(JSON.stringify(body));
    };
    try {
      if (!this.#trusted(req)) return send(403, { error: 'Bị từ chối.' });
      const { pathname } = new URL(req.url, 'http://x');
      if (!pathname.startsWith('/api/')) return this.#static(req, res, pathname);
      if (req.method === 'POST' && pathname === '/api/pair') {
        const { code, name, key } = await body(req);
        // Chế độ không cửa sổ: đổi khoá in ra ở terminal lấy cookie cho trình duyệt trên cùng máy.
        if (typeof key === 'string' && hash(key) === hash(this.token)) {
          return send(200, { ok: true }, { 'Set-Cookie': `hg=${key}; Path=/; HttpOnly; SameSite=Strict` });
        }
        if (!this.app.settings.remote.enabled || !this.pairing.redeem(code)) return send(403, { error: 'Mã ghép đôi sai hoặc đã hết hạn. Tạo mã mới trên máy tính.' });
        const token = crypto.randomBytes(32).toString('hex');
        this.app.settings.devices.push({ id: crypto.randomUUID(), name: String(name || 'Điện thoại').slice(0, 60), hash: hash(token), at: Date.now() });
        this.app.store.saveSettings();
        this.#broadcast({ type: 'settings' });
        return send(200, { ok: true }, { 'Set-Cookie': `hg=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
      }
      const who = this.#identify(req);
      if (!who) return send(401, { error: 'Thiết bị chưa được ghép đôi.' });
      if (req.method === 'GET' && pathname === '/api/events') return this.#stream(req, res, who);
      const web = /^\/api\/sessions\/([\w-]+)\/web\/(trang-\d+-(?:may-tinh|dien-thoai)-\d+\.jpg)$/.exec(pathname);
      if (web && req.method === 'GET') return this.#image(res, this.app.webImage(web[1], web[2]), 'image/jpeg');
      const file = /^\/api\/sessions\/([\w-]+)\/files(?:\/(\w+))?$/.exec(pathname);
      if (file && req.method === 'GET') return this.#picture(res, file[1], file[2]);
      if (file && req.method === 'POST') return send(200, await this.app.attach(file[1], decodeURIComponent(req.headers['x-name'] || ''), req));
      if (req.method === 'POST' && pathname === '/api/speech') {
        const pcm = await raw(req, 20 * 60 * 32_000);
        return send(200, { text: await this.app.speech.transcribe(fromInt16(pcm), this.app.settings.speechLanguage) });
      }
      return send(200, (await this.#api(req, pathname, who)) ?? { ok: true });
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
      if (!res.headersSent) send(e instanceof UserError ? 400 : 500, { error: e instanceof UserError ? e.message : `Lỗi trong ứng dụng: ${e.message}` });
    }
  }

  // Chỉ trả ảnh để xem thử. Loại khác không trả, để tệp gửi lên không chạy được trong giao diện.
  #picture(res, sessionId, fileId) {
    const f = this.app.session(sessionId).files?.[fileId];
    const type = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' }[f && path.extname(f.name).toLowerCase()];
    return this.#image(res, f?.path, type);
  }

  #image(res, file, type) {
    if (!type || !fs.existsSync(file)) { res.writeHead(404, HEADERS); return res.end(); }
    res.writeHead(200, { ...HEADERS, 'Content-Type': type });
    return fs.createReadStream(file).pipe(res);
  }

  #stream(req, res, who) {
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': ok\n\n');
    const s = { res, device: who.device };
    this.streams.add(s);
    req.on('close', () => this.streams.delete(s));
  }

  async #api(req, pathname, who) {
    const { app } = this;
    const [, , area, id, action] = pathname.split('/');
    const route = `${req.method} ${area}${id ? '/:id' : ''}${action ? `/${action}` : ''}`;
    const data = req.method === 'POST' ? await body(req) : {};
    const remote = !who.local;
    const localOnly = () => { if (remote) throw new UserError('Việc này chỉ làm được trên máy tính.'); };

    switch (route) {
      case 'GET state': return { local: who.local, sessions: app.list(), agents: app.agents(), settings: this.#settings(who), speech: app.speech.status, home: os.homedir(), version: this.version, update: this.updater && { ...this.updater.status, justUpdated: this.updater.justUpdated } };
      case 'POST sessions':
        if (remote && data.folder && !app.settings.folders.includes(data.folder)) throw new UserError('Từ điện thoại chỉ mở được các thư mục đã dùng trên máy tính.');
        return { id: app.createSession(data.folder || '').id };
      case 'GET sessions/:id': return publicSession(app.session(id));
      case 'POST sessions/:id/send': return app.send(id, { ...data, remote });
      case 'POST sessions/:id/unqueue': return app.unqueue(id, data.itemId);
      case 'POST sessions/:id/resume': return app.resumeQueue(id);
      case 'POST sessions/:id/stop': return app.stop(id);
      case 'POST sessions/:id/approve': return app.approve(id, { remote });
      case 'POST sessions/:id/reject': return app.reject(id);
      case 'POST sessions/:id/undo': return app.undo(id, data.messageId);
      case 'POST sessions/:id/publish': return app.publishWeb(id, data.messageId);
      case 'POST sessions/:id/drop-web': return app.dropWeb(id, data.messageId);
      case 'POST sessions/:id/unpublish': return app.undoWeb(id, data.messageId);
      case 'POST sessions/:id/delete': return app.deleteSession(id);
      case 'POST sessions/:id/level':
        if (data.level === 'full') localOnly();
        return app.setLevel(id, data.level);
      case 'POST agents/:id/test': return app.test(id);
      case 'POST speech-install': app.speech.install(); return null;
      case 'POST settings': localOnly(); return this.#saveSettings(data);
      case 'POST pair-code': {
        localOnly();
        if (!this.remote) throw new UserError(this.remoteError || 'Hãy bật điều khiển từ xa trước.');
        const code = this.pairing.create();
        const url = `http://${this.remoteHost}/#ghep=${code}`;
        return { code, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 440 }) };
      }
      case 'POST devices/:id/remove':
        localOnly();
        app.settings.devices = app.settings.devices.filter((d) => d.id !== id);
        app.store.saveSettings();
        for (const s of this.streams) if (s.device === id) s.res.end();
        return null;
      case 'POST update': {
        if (!this.updater) throw new UserError('Bản này không tự cập nhật được.');
        if (data.action === 'seen') { this.updater.justUpdated = false; return null; }
        if (data.action === 'check') return this.updater.check({ asked: true });
        if (!this.updater.tryInstall({ now: true })) throw new UserError('Đang có AI làm việc. Ứng dụng sẽ tự cài khi việc xong và bạn không dùng cửa sổ.');
        return null;
      }
      case 'POST website': {
        localOnly();
        const out = await app.configureWebsite(data);
        this.#broadcast({ type: 'settings' });
        return out;
      }
      case 'POST gemini': localOnly(); await app.configureGemini(data.key); this.#broadcast({ type: 'settings' }); return null;
      case 'POST telegram':
        localOnly();
        if (!this.telegram) throw new UserError('Bản này không hỗ trợ Telegram.');
        return this.telegram.configure(data);
      default: throw new UserError('Không có chức năng này.');
    }
  }

  #settings(who) {
    const { devices, telegram, ...rest } = this.app.settings;
    const base = { ...rest, telegram: { enabled: telegram.enabled, chats: telegram.chats.length } };
    if (!who.local) return { ...base, websites: rest.websites.map(({ url }) => ({ url })) };
    return {
      ...base, devices: devices.map(({ id, name, at }) => ({ id, name, at })), addresses: addresses(),
      remoteUrl: this.remote ? `http://${this.remoteHost}/` : '', remoteError: this.remoteError,
      telegramStatus: this.telegram?.status || '',
    };
  }

  async #saveSettings(d) {
    const s = this.app.settings;
    const ids = (v) => [...new Set(v)].filter((a) => AGENT_IDS.includes(a));
    if (Array.isArray(d.team)) s.team = ids(d.team);
    if (AGENT_IDS.includes(d.lead)) s.lead = d.lead;
    if (['vi', 'en'].includes(d.speechLanguage)) s.speechLanguage = d.speechLanguage;
    for (const k of ['autoExecute', 'hermesReserve', 'keepAwake', 'startAtLogin', 'autoUpdate']) if (typeof d[k] === 'boolean') s[k] = d[k];
    if (d.models && typeof d.models === 'object') {
      for (const id of AGENT_IDS) {
        if (typeof d.models[id] !== 'string') continue;
        const m = d.models[id].trim();
        if (m && !/^[\w.:/-]{1,80}$/.test(m)) throw new UserError('Tên model chỉ gồm chữ, số và các dấu . : / -');
        s.models[id] = m;
      }
    }
    if (d.remote) {
      s.remote = { enabled: !!d.remote.enabled, address: String(d.remote.address || '') };
      await this.applyRemote();
    }
    this.app.store.saveSettings();
    this.onSettings(s);
    this.#broadcast({ type: 'settings' });
  }

  #static(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.join(UI, path.normalize(rel));
    if (req.method !== 'GET' || !file.startsWith(UI + path.sep) || !TYPES[path.extname(file)] || !fs.existsSync(file)) {
      res.writeHead(404, HEADERS);
      return res.end();
    }
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[path.extname(file)] });
    return res.end(fs.readFileSync(file));
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
}

async function raw(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new UserError('Dữ liệu gửi lên quá lớn.');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function body(req) {
  const b = await raw(req, 1_000_000);
  if (!b.length) return {};
  try {
    const v = JSON.parse(b.toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new UserError('Dữ liệu gửi lên không đọc được.');
  }
}
