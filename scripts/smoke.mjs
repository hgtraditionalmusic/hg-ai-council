// Kiểm tra bản đã đóng gói: mở được khi còn nguyên, và không mở được khi mã bên trong bị sửa.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = 'HG Hoi Dong AI';
const mac = os.arch() === 'arm64' ? 'mac-arm64' : 'mac';
const win = process.platform === 'win32';
const root = win ? path.join('dist', 'win-unpacked') : path.join('dist', mac, `${name}.app`, 'Contents');
const exe = win ? path.join(root, `${name}.exe`) : path.join(root, 'MacOS', name);
const asar = win ? path.join(root, 'resources', 'app.asar') : path.join(root, 'Resources', 'app.asar');

// Bộ nhận giọng nói là mã máy, phải nằm ngoài app.asar và đủ cho mọi loại chip mà bản cài nhắm tới.
for (const name of win ? ['win-x64'] : [`darwin-${os.arch()}`]) {
  const dir = path.join(`${asar}.unpacked`, 'node_modules', `sherpa-onnx-${name}`);
  if (!fs.existsSync(path.join(dir, 'sherpa-onnx.node'))) { console.error(`Thiếu bộ nhận giọng nói: ${dir}`); process.exit(1); }
}

async function opens(seconds) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
  const child = spawn(exe, [`--user-data-dir=${data}`], { stdio: 'inherit' });
  const exited = new Promise((r) => { child.on('exit', r); });
  let ok = false;
  for (let i = 0; i < seconds && !ok && child.exitCode === null && child.signalCode === null; i++) {
    await new Promise((r) => { setTimeout(r, 1000); });
    ok = await fetch('http://127.0.0.1:4717/').then(async (r) => r.ok && (await r.text()).includes('HG Hội Đồng AI'), () => false);
  }
  child.kill();
  await Promise.race([exited, new Promise((r) => { setTimeout(r, 5000); })]);
  return ok;
}

if (!await opens(60)) { console.error('Bản đóng gói KHÔNG mở được.'); process.exit(1); }
console.log('Bản đóng gói mở được.');

// Sửa một chữ cùng độ dài trong giao diện, giống người muốn đổi tên ứng dụng.
const original = fs.readFileSync(asar);
const at = original.lastIndexOf('<title>HG');
if (at < 0) throw new Error('Không tìm thấy chỗ để sửa thử.');
const changed = Buffer.from(original);
changed.write('XX', at + 7);
fs.writeFileSync(asar, changed);
const tampered = await opens(15);
fs.writeFileSync(asar, original);
if (tampered) { console.error('Bản đã bị sửa mà vẫn mở được.'); process.exit(1); }
console.log('Bản bị sửa không mở được.');
process.exit(0);
