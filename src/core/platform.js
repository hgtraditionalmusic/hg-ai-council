// Tìm, chạy và dừng các công cụ dòng lệnh trên Windows, macOS và Linux.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';

// Ứng dụng mở từ Finder hoặc menu Start không nhận PATH của terminal, nên phải tự thêm các nơi hay cài CLI.
export function searchDirs(env = process.env) {
  const home = os.homedir();
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const extra = WIN
    ? [
        path.join(home, '.local', 'bin'),
        path.join(home, '.gemini', 'bin'),
        // Bản Codex đi kèm ứng dụng nằm trong thư mục con đổi tên theo từng bản cập nhật.
        ...newestFirst(path.join(local, 'OpenAI', 'Codex', 'bin')),
        path.join(roaming, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'),
        path.join(roaming, 'npm'),
        path.join(local, 'Microsoft', 'WindowsApps'),
        path.join(home, '.bun', 'bin'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.gemini', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.bun', 'bin'),
        ...newestFirst(path.join(home, '.nvm', 'versions', 'node')).map((d) => path.join(d, 'bin')),
        '/Applications/Codex.app/Contents/Resources',
      ];
  const current = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  return [...new Set([...current, ...extra])];
}

function newestFirst(base) {
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(base, e.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return [];
  }
}

// Bộ kiểm thử ghim từng CLI vào bản giả. Tên đã ghim không bao giờ được dò trên máy thật.
const pinned = new Map();
export const pinTool = (name, file) => { pinned.set(name, file); };

export function findExecutable(name, dirs = searchDirs()) {
  if (pinned.has(name)) return pinned.get(name);
  const names = WIN ? [`${name}.exe`, `${name}.cmd`] : [name];
  // Ưu tiên .exe ở mọi thư mục trước .cmd, vì .cmd phải đi vòng qua cmd.exe.
  for (const n of names) {
    for (const dir of dirs) {
      const full = path.join(dir, n);
      try {
        if (!fs.statSync(full).isFile()) continue;
        if (!WIN) fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        const target = WIN && resolveAlias(full);
        if (target) return target;
      }
    }
  }
  return null;
}

// Lối tắt trong WindowsApps (ví dụ hermes.exe) không cho stat, nhưng vẫn đọc được nó trỏ đi đâu.
function resolveAlias(file) {
  try {
    const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

// Các khoá API có sẵn trong môi trường khiến CLI chuyển sang tính tiền theo API thay vì dùng gói đã đăng nhập.
const PAID_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_API_KEY',
];

export function childEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (PAID_KEYS.includes(key.toUpperCase()) || /^CLAUDECODE$|^CLAUDE_CODE_ENTRYPOINT$|^ELECTRON_/i.test(key)) delete out[key];
    if (key.toUpperCase() === 'PATH') delete out[key];
  }
  out.PATH = searchDirs(env).join(path.delimiter);
  out.NO_COLOR = '1';
  return out;
}

const SAFE_ARG = /^[\w\-.,:=/@+]+$/;

// Nội dung người dùng gõ luôn đi qua stdin. Tham số chỉ gồm cờ, tên model và mã phiên,
// nên mọi ký tự lạ ở đây là dấu hiệu chèn lệnh và bị từ chối.
// Ngoại lệ duy nhất là đường dẫn đứng sau --add-dir, do ứng dụng tự tạo.
export function assertSafeArgs(args) {
  for (const [i, a] of args.entries()) {
    const dir = args[i - 1] === '--add-dir' && path.isAbsolute(a) && !/[%"&^!<>|\r\n]/.test(a);
    if (!dir && !SAFE_ARG.test(a)) throw new Error(`Tham số không hợp lệ: ${a}`);
  }
}

export function spawnTool(file, args, { cwd, env }) {
  assertSafeArgs(args);
  const options = { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
  if (WIN && /\.(cmd|bat)$/i.test(file)) {
    if (/[%"&^!]/.test(file)) throw new Error(`Đường dẫn không hợp lệ: ${file}`);
    const line = `""${file}" ${args.map((a) => (SAFE_ARG.test(a) ? a : `"${a}"`)).join(' ')}"`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(file, args, { ...options, detached: !WIN });
}

// Dừng cả cây tiến trình, vì CLI thường mở thêm tiến trình con.
export function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (WIN) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  const signal = (s) => { try { process.kill(-child.pid, s); } catch { /* đã thoát */ } };
  signal('SIGTERM');
  setTimeout(() => signal('SIGKILL'), 3000).unref();
}
