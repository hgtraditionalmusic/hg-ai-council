// Chụp trạng thái thư mục trước và sau khi AI làm việc, để biết chính xác tệp nào đổi và hoàn tác được.
// Dùng một kho git riêng nằm trong dữ liệu của ứng dụng, không đụng tới .git của dự án.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SKIP_DIRS = ['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache', 'target'];
// Tệp chứa bí mật không được sao vào kho và không xuất hiện trong bản so sánh gửi cho AI khác.
const SKIP_FILES = ['.env', '.env.*', '*.pem', '*.key', '*.pfx', '*.p12', 'id_rsa*', 'id_ed25519*'];
export const isSecret = (name) => /^\.env(\..*)?$|\.(pem|key|pfx|p12)$|^id_(rsa|ed25519)/i.test(name);
const MAX_FILES = 20_000;
const MAX_BYTES = 400 * 1024 * 1024;

export class Snapshots {
  constructor(root, git) {
    this.root = root;
    this.git = git;
  }

  #dir(folder) {
    const key = crypto.createHash('sha256').update(path.resolve(folder)).digest('hex').slice(0, 24);
    return path.join(this.root, `${key}.git`);
  }

  #run(folder, args, { input, env } = {}) {
    return new Promise((resolve, reject) => {
      const base = [
        '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false',
        '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false',
        `--git-dir=${this.#dir(folder)}`, `--work-tree=${folder}`,
      ];
      const child = execFile(this.git, [...base, ...args], {
        cwd: folder, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
      }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout)));
      child.stdin.on('error', () => {});
      child.stdin.end(input ?? '');
    });
  }

  // Trả về mã bản chụp, hoặc { unavailable } nếu không chụp được.
  async take(folder) {
    if (!this.git) return { unavailable: 'Máy chưa cài git.' };
    if (tooBig(folder)) return { unavailable: 'Thư mục quá lớn.' };
    const dir = this.#dir(folder);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) {
      fs.mkdirSync(dir, { recursive: true });
      await this.#run(folder, ['init', '-q']);
    }
    fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'info', 'exclude'), [...SKIP_DIRS.map((d) => `${d}/`), ...SKIP_FILES].join('\n'));
    await this.#run(folder, ['add', '-A', '--ignore-errors', '.']);
    const tree = (await this.#run(folder, ['write-tree'])).trim();
    const who = { GIT_AUTHOR_NAME: 'hg', GIT_AUTHOR_EMAIL: 'hg@localhost', GIT_COMMITTER_NAME: 'hg', GIT_COMMITTER_EMAIL: 'hg@localhost' };
    const id = (await this.#run(folder, ['commit-tree', tree, '-m', 'snapshot'], { env: who })).trim();
    await this.#run(folder, ['update-ref', `refs/snapshots/${id}`, id]);
    return { id };
  }

  async changes(folder, from, to) {
    const raw = await this.#run(folder, ['diff', '--name-status', '--no-renames', '-z', from, to]);
    const parts = raw.split('\0');
    const out = [];
    for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i], path: parts[i + 1] });
    return out;
  }

  async diff(folder, from, to, limit = 60_000) {
    const text = await this.#run(folder, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', from, to]);
    return text.length > limit ? `${text.slice(0, limit)}\n… (đã cắt bớt, còn ${text.length - limit} ký tự)` : text;
  }

  // Đưa các tệp AI đã đổi (before -> after) về như cũ. Tệp mà người dùng sửa tiếp sau đó được giữ nguyên.
  async undo(folder, before, after) {
    const now = await this.take(folder);
    if (now.unavailable) throw new Error(now.unavailable);
    const touchedLater = new Set((await this.changes(folder, after, now.id)).map((c) => c.path));
    const restored = [];
    const kept = [];
    const checkout = [];
    for (const c of await this.changes(folder, before, after)) {
      if (touchedLater.has(c.path)) kept.push(c.path);
      else if (c.status === 'A') {
        fs.rmSync(path.join(folder, c.path), { force: true });
        restored.push(c.path);
      } else {
        checkout.push(c.path);
        restored.push(c.path);
      }
    }
    if (checkout.length) {
      await this.#run(folder, ['--literal-pathspecs', 'checkout', before, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: checkout.join('\0') });
    }
    return { restored, kept };
  }
}

function tooBig(folder) {
  let files = 0;
  let bytes = 0;
  const stack = [folder];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.includes(e.name)) stack.push(full);
      } else if (e.isFile()) {
        files++;
        try { bytes += fs.statSync(full).size; } catch { /* tệp vừa bị xoá */ }
        if (files > MAX_FILES || bytes > MAX_BYTES) return true;
      }
    }
  }
  return false;
}
