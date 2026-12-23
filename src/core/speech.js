// Nhận giọng nói ngay trên máy bằng Whisper large-v3-turbo (OpenAI, giấy phép MIT) qua sherpa-onnx.
// Tiếng nói không rời khỏi máy. Bộ nhận giọng tải một lần, kiểm tra SHA-256 rồi mới dùng.
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

export const RATE = 16_000;
const BASES = ['hg-hoi-dong-ai', 'hg-ai-council'].map((repo) => `https://github.com/hgtraditionalmusic/${repo}/releases/download/giong-noi-1`);
export const MODEL = [
  { name: 'turbo-tokens.txt', size: 816_730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
  { name: 'turbo-decoder.int8.onnx', size: 361_080_764, sha256: '20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547' },
  { name: 'turbo-encoder.int8.onnx', size: 674_716_297, sha256: 'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b' },
];
const IDLE_MS = 3 * 60_000; // bộ nhận giọng chiếm hơn 1 GB RAM nên rảnh một lúc thì tắt
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'speech-worker.cjs');

function forkNode() {
  const c = fork(WORKER, [], { serialization: 'advanced', stdio: 'ignore' });
  return { send: (m) => c.send(m), onMessage: (f) => c.on('message', f), onExit: (f) => c.on('exit', f), kill: () => c.kill() };
}

export class Speech {
  constructor({ dir, start = forkNode, model = MODEL, bases = BASES, fetchFn = fetch, onChange = () => {} }) {
    Object.assign(this, { dir, start, model, bases, fetchFn, onChange });
    this.progress = null;
    this.error = '';
    this.waiting = new Map();
    this.next = 0;
  }

  get ready() { return this.model.every((f) => { try { return fs.statSync(path.join(this.dir, f.name)).size === f.size; } catch { return false; } }); }

  get status() {
    return { ready: this.ready, progress: this.progress, error: this.error, mb: Math.round(this.model.reduce((n, f) => n + f.size, 0) / 1e6) };
  }

  async install() {
    if (this.progress !== null || this.ready) return;
    this.progress = 0;
    this.error = '';
    this.onChange();
    const total = this.model.reduce((n, f) => n + f.size, 0);
    let done = 0;
    let shown = 0;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (const f of this.model) {
        const file = path.join(this.dir, f.name);
        if (fs.existsSync(file) && fs.statSync(file).size === f.size) { done += f.size; continue; }
        let res;
        for (const base of this.bases) {
          res = await this.fetchFn(`${base}/${f.name}.gz`);
          if (res.ok) break;
        }
        if (!res.ok) throw new Error(`Máy chủ trả về ${res.status}.`);
        const hash = crypto.createHash('sha256');
        const count = new Transform({ transform: (c, _e, cb) => {
          hash.update(c);
          done += c.length;
          const p = Math.floor((done / total) * 100);
          if (p > shown) { shown = p; this.progress = p; this.onChange(); }
          cb(null, c);
        } });
        const tmp = `${file}.tai`;
        await pipeline(Readable.fromWeb(res.body), createGunzip(), count, fs.createWriteStream(tmp));
        if (hash.digest('hex') !== f.sha256) { fs.rmSync(tmp, { force: true }); throw new Error('Tệp tải về không khớp mã kiểm tra.'); }
        fs.renameSync(tmp, file);
      }
    } catch (e) {
      this.error = `Chưa tải được bộ nhận giọng nói: ${e.message}`;
    } finally {
      this.progress = null;
      this.onChange();
    }
  }

  // samples: Float32Array, một kênh, 16 kHz.
  async transcribe(samples, language = 'vi') {
    if (!this.ready) throw new Error('Chưa tải bộ nhận giọng nói.');
    const out = [];
    for (const [a, b] of splitSpeech(samples)) out.push(clean(await this.#decode(louder(samples.slice(a, b)), language)));
    return out.filter(Boolean).join(' ');
  }

  #decode(samples, language) {
    clearTimeout(this.idle);
    if (!this.worker) {
      const w = this.start(WORKER);
      this.worker = w;
      w.onMessage((m) => { const p = this.waiting.get(m.id); this.waiting.delete(m.id); if (m.error) p?.reject(new Error(m.error)); else p?.resolve(m.text); this.#rest(); });
      w.onExit(() => {
        if (this.worker === w) this.worker = null;
        for (const p of this.waiting.values()) p.reject(new Error('Bộ nhận giọng nói bị dừng đột ngột.'));
        this.waiting.clear();
      });
    }
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      this.waiting.set(id, { resolve, reject });
      this.worker.send({ id, samples, language, dir: this.dir });
    });
  }

  #rest() {
    clearTimeout(this.idle);
    if (this.waiting.size) return;
    this.idle = setTimeout(() => this.close(), IDLE_MS);
    this.idle.unref?.();
  }

  close() { clearTimeout(this.idle); this.worker?.kill(); this.worker = null; }
}

// Whisper chỉ nghe tối đa 30 giây mỗi lần, và hay bịa chữ khi gặp khoảng lặng.
// Nên cắt ở chỗ nhỏ tiếng nhất trong khoảng 18 tới 28 giây, bỏ đầu đuôi lặng và bỏ đoạn không có tiếng.
// Nói nhỏ thì mô hình nghe sai nhiều hơn, nên đưa phần to nhất của đoạn về cùng một mức.
export function louder(x) {
  const block = 1600;
  const rms = [];
  for (let i = 0; i < x.length; i += block) {
    const part = x.subarray(i, i + block);
    rms.push(Math.sqrt(part.reduce((s, v) => s + v * v, 0) / part.length));
  }
  const loud = rms.sort((a, b) => b - a)[Math.floor(rms.length / 10)] || 0;
  const gain = Math.min(20, 0.12 / Math.max(loud, 1e-4));
  return gain > 1 ? x.map((v) => Math.max(-1, Math.min(1, v * gain))) : x;
}

export function splitSpeech(x, { quiet = 0.006, min = 18, max = 28 } = {}) {
  const step = RATE / 10;
  const n = Math.ceil(x.length / step);
  const level = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const end = Math.min(x.length, (i + 1) * step);
    for (let j = i * step; j < end; j++) s += x[j] * x[j];
    level[i] = Math.sqrt(s / (end - i * step));
  }
  const out = [];
  let from = 0;
  while (from < n) {
    let to = n;
    if (n - from > max * 10) {
      to = from + min * 10;
      for (let i = to; i < from + max * 10; i++) if (level[i] < level[to]) to = i;
    }
    let a = from;
    let b = to;
    while (a < b && level[a] < quiet) a++;
    while (b > a && level[b - 1] < quiet) b--;
    if (b - a >= 3) out.push([Math.max(from, a - 2) * step, Math.min(x.length, Math.min(to, b + 3) * step)]);
    from = Math.max(to, from + 1);
  }
  return out;
}

// Gặp tiếng ồn, Whisper có thể lặp nguyên một đoạn. Giữ một bản.
export function clean(text) {
  const t = text.trim();
  const half = Math.floor(t.length / 2);
  if (t.length > 20 && t.slice(0, half).trim() === t.slice(half).trim()) return t.slice(0, half).trim();
  return t;
}

export function fromInt16(buf) {
  const n = Math.floor(buf.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
}
