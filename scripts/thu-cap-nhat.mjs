// Thử cập nhật thật: đóng gói một bản "cũ" 0.0.1, cài vào máy, mở lên,
// rồi chờ nó tự tải bản vừa đóng gói trong dist, tự cài và tự mở lại.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

if (!process.env.CI) throw new Error('Phép thử này cài đè ứng dụng trên máy, chỉ chạy trên máy CI.');
const win = process.platform === 'win32';
const name = 'HG Hoi Dong AI';
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const PORT = 4899;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const run = (file, args) => execFileSync(file, args, { stdio: 'inherit' });

const asked = [];
const server = http.createServer((q, r) => {
  const file = path.join('dist', path.basename(q.url));
  asked.push(q.url);
  if (!fs.existsSync(file)) { r.writeHead(404).end(); return; }
  fs.createReadStream(file).pipe(r);
}).listen(PORT, '127.0.0.1');

const old = 'dist-cu';
run(process.execPath, ['node_modules/electron-builder/cli.js', win ? '--win' : '--mac', ...(win ? [] : ['dmg', '--x64']), '--publish', 'never',
  '-c.extraMetadata.version=0.0.1', `-c.extraMetadata.updateHome=http://127.0.0.1:${PORT}/releases/latest`, `-c.directories.output=${old}`]);
const setup = path.resolve(old, fs.readdirSync(old).find((f) => f.endsWith(win ? '.exe' : '-x64.dmg')));
const app = win ? path.join(process.env.LOCALAPPDATA, 'Programs', 'hg-ai-council', `${name}.exe`) : path.join('/Applications', `${name}.app`);
if (win) run(setup, ['/S']);
else {
  const mnt = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-'));
  run('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', mnt, setup]);
  run('ditto', [path.join(mnt, `${name}.app`), app]);
  run('hdiutil', ['detach', '-quiet', mnt]);
}
if (!fs.existsSync(app)) throw new Error(`Không thấy ứng dụng ở ${app}: ${fs.readdirSync(path.dirname(path.dirname(app)))}`);

const data = path.join(win ? process.env.APPDATA : path.join(os.homedir(), 'Library', 'Application Support'), name);
const log = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'du-lieu', 'cap-nhat', 'cap-nhat.json'), 'utf8')); } catch { return {}; } };
const installed = () => (win
  ? execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${app}').VersionInfo.ProductVersion`])
  : execFileSync('defaults', ['read', path.join(app, 'Contents', 'Info.plist'), 'CFBundleShortVersionString'])).toString().trim();
const alive = () => fetch('http://127.0.0.1:4717/', { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);

// Mở ẩn, giống lúc ứng dụng tự mở cùng máy, để không phải chờ người dùng rời máy.
console.log('Bản đang cài:', installed());
if (win) spawn(app, ['--an'], { detached: true, stdio: 'ignore' }).unref();
else run('open', [app, '--args', '--an']);

const start = Date.now();
let done = false;
while (!done && Date.now() - start < 240_000) {
  await wait(3000);
  let now = '';
  try { now = installed(); } catch { /* đang thay tệp */ }
  // seen chỉ được ghi khi bản mới đã mở lên và nhận ra mình vừa được cập nhật.
  done = now.startsWith(version) && log().seen && await alive();
}
console.log('Tệp đã hỏi:', asked, '\nNhật ký:', log(), '\nBản đang cài:', installed(), `sau ${Math.round((Date.now() - start) / 1000)} giây`);
if (!done && win) {
  const ps = (c) => { try { console.log(execFileSync('powershell', ['-NoProfile', '-Command', c]).toString()); } catch (e) { console.log(e.message); } };
  ps(`Get-CimInstance Win32_Process | ? { $_.Name -like 'HG*' } | Select ProcessId, CreationDate, CommandLine | Format-List`);
  ps('Get-NetTCPConnection -State Listen | ? { $_.LocalAddress -eq "127.0.0.1" } | Select LocalPort, OwningProcess | Format-Table');
  ps(`Get-WinEvent -FilterHashtable @{LogName='Application'; Level=2} -MaxEvents 5 | Format-List TimeCreated, Message`);
}
if (!done) { console.error('KHÔNG tự cập nhật được.'); process.exit(1); }
if (!win) run('codesign', ['--verify', '--deep', app]);
console.log(`Đã tự cập nhật từ 0.0.1 lên ${version} và tự mở lại.`);
server.close();
process.exit(0);
