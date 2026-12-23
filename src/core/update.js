// Tự cập nhật: hỏi trang Releases xem có bản mới không, tải về, đối chiếu mã kiểm tra rồi cài.
//
// Mỗi bản phát hành kèm một tệp cap-nhat-<hệ máy>.json ghi số bản, tên tệp cài và SHA-512.
// Bất biến: không cài tệp sai mã kiểm tra, không lùi về bản cũ hơn, không cài khi AI đang làm việc.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Trang tải app là nơi phát hành chính. Repo mã nguồn cũ vẫn được hỏi thêm cho tới khi chuyển thành riêng tư.
export const DOWNLOADS = 'https://github.com/hgtraditionalmusic/hg-hoi-dong-ai/releases';
const HOMES = [`${DOWNLOADS}/latest`, 'https://github.com/hgtraditionalmusic/hg-ai-council/releases/latest'];
const EVERY_MS = 2 * 3600_000;
const MAX_TRIES = 2;

export function newer(a, b) {
  const split = (v) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const [x, y] = [split(a), split(b)];
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

export class Updater {
  // install(file): cài và mở lại ứng dụng. canInstall(): lúc này cài có làm phiền ai không.
  constructor({ dir, version, target, enabled, canInstall, install, onChange = () => {}, homes = HOMES, fetchFn = fetch }) {
    Object.assign(this, { dir, version, target, enabled, canInstall, install, onChange, homes, fetchFn });
    this.status = { state: 'moi-nhat', version: '', error: '' };
    this.logFile = path.join(dir, 'cap-nhat.json');
    try { this.log = JSON.parse(fs.readFileSync(this.logFile, 'utf8')); } catch { this.log = {}; }
    this.justUpdated = this.log.version === version && !this.log.seen;
    this.startHidden = this.justUpdated && !!this.log.hidden;
    if (this.justUpdated) { this.log.seen = true; this.#save(); }
    this.#clean();
  }

  // Xoá bản tải của lần trước. Trên Windows, bộ cài còn đang chạy lúc mở ứng dụng lại nên có thể chưa xoá được, để lần sau.
  #clean() {
    if (!fs.existsSync(this.dir)) return;
    for (const f of fs.readdirSync(this.dir)) {
      if (f !== path.basename(this.logFile)) try { fs.rmSync(path.join(this.dir, f), { recursive: true, force: true }); } catch { /* đang bị giữ */ }
    }
  }

  #save() { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.logFile, JSON.stringify(this.log)); }
  #set(status) { this.status = { ...this.status, error: '', ...status }; this.onChange(this.status); }

  start(first = 20_000) {
    this.timers = [setTimeout(() => this.check(), first), setInterval(() => this.check(), EVERY_MS), setInterval(() => this.tryInstall(), 15_000)];
    this.timers.forEach((t) => t.unref?.());
  }

  stop() { this.timers?.forEach((t) => { clearTimeout(t); clearInterval(t); }); }

  // asked: người dùng bấm kiểm tra, nên báo cả khi lỗi mạng.
  async check({ asked = false } = {}) {
    if (this.busy || this.status.state === 'san-sang' || (!asked && !this.enabled())) return this.status;
    this.busy = true;
    this.#clean();
    try {
      const found = await this.#latest();
      if (!found) { this.#set({ state: 'moi-nhat', version: '' }); return this.status; }
      const { info, file, home } = found;
      if (!/^[\w.-]+$/.test(file.name) || !/^[0-9a-f]{128}$/.test(file.sha512)) throw new Error('Thông tin bản mới không đúng dạng.');
      if (this.log.version === info.version && this.log.tries >= MAX_TRIES && !asked) {
        this.#set({ state: 'khong-cai-duoc', version: info.version });
        return this.status;
      }
      this.#set({ state: 'dang-tai', version: info.version, percent: 0 });
      this.file = await this.#download(`${home.replace(/latest$/, '')}download/v${info.version}/${file.name}`, file);
      this.#set({ state: 'san-sang', version: info.version });
      this.tryInstall();
    } catch (e) {
      this.#set({ state: 'moi-nhat', version: '', error: asked ? `Chưa kiểm tra được bản mới: ${e.message}` : '' });
    } finally { this.busy = false; }
    return this.status;
  }

  // Bản mới nhất trong các nơi phát hành. Một nơi hỏng thì vẫn dùng nơi còn lại; hỏng hết mới báo lỗi.
  async #latest() {
    let best = null;
    let error = null;
    let answered = false;
    for (const home of this.homes) {
      try {
        const res = await this.fetchFn(`${home}/download/cap-nhat-${this.target.split('-')[0]}.json`, { signal: AbortSignal.timeout(30_000), cache: 'no-store' });
        if (res.status === 404) { answered = true; continue; } // chưa có gì, hoặc bản mới đang được đăng dở
        if (!res.ok) throw new Error(`Trang tải về báo lỗi ${res.status}.`);
        const info = await res.json();
        const file = info.files?.[this.target];
        answered = true;
        if (file && newer(info.version, best?.info.version || this.version)) best = { info, file, home };
      } catch (e) { error = e; }
    }
    if (!best && error && !answered) throw error;
    return best;
  }

  async #download(url, { name, sha512, size }) {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(3600_000) });
    if (!res.ok) throw new Error(`Không tải được bản mới, lỗi ${res.status}.`);
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, name);
    const out = fs.openSync(file, 'w');
    const hash = crypto.createHash('sha512');
    let done = 0;
    try {
      for await (const part of res.body) {
        fs.writeSync(out, part);
        hash.update(part);
        done += part.length;
        if (done > size) break;
        const percent = Math.floor((done / size) * 100);
        if (percent >= (this.status.percent || 0) + 5) this.#set({ percent });
      }
    } finally { fs.closeSync(out); }
    if (done !== size || hash.digest('hex') !== sha512) {
      fs.rmSync(file, { force: true });
      throw new Error('Tệp tải về không nguyên vẹn.');
    }
    return file;
  }

  // now: người dùng bấm "Cập nhật ngay" nên không cần chờ lúc rảnh.
  tryInstall({ now = false } = {}) {
    const ready = this.canInstall();
    if (this.status.state !== 'san-sang' || ready === 'ban' || (!now && ready !== 'ranh')) return false;
    const { version } = this.status;
    this.log = { version, tries: (this.log.version === version ? this.log.tries || 0 : 0) + 1, hidden: ready === 'ranh' && this.hidden?.() };
    this.#save();
    this.#set({ state: 'dang-cai' });
    Promise.resolve().then(() => this.install(this.file)).catch((e) => this.#set({ state: 'khong-cai-duoc', error: e.message }));
    return true;
  }
}
