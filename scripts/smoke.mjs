// Mở bản đã đóng gói và chờ giao diện trả lời, để biết chắc gói cài chạy được.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = 'HG Hoi Dong AI';
const mac = os.arch() === 'arm64' ? 'mac-arm64' : 'mac';
const exe = process.platform === 'win32'
  ? path.join('dist', 'win-unpacked', `${name}.exe`)
  : path.join('dist', mac, `${name}.app`, 'Contents', 'MacOS', name);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
const child = spawn(exe, [`--user-data-dir=${data}`], { stdio: 'inherit' });
let ok = false;
for (let i = 0; i < 60 && !ok; i++) {
  await new Promise((r) => { setTimeout(r, 1000); });
  ok = await fetch('http://127.0.0.1:4717/').then(async (r) => r.ok && (await r.text()).includes('HG Hội Đồng AI'), () => false);
}
child.kill();
console.log(ok ? 'Bản đóng gói chạy được.' : 'Bản đóng gói KHÔNG mở được.');
process.exit(ok ? 0 : 1);
