// Ghi cap-nhat-win.json hoặc cap-nhat-mac.json để bản đã cài biết có bản mới và đối chiếu tệp tải về.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function manifest(dir) {
  const os = process.platform === 'win32' ? 'win' : 'mac';
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const files = {};
  for (const name of fs.readdirSync(dir)) {
    const arch = name.match(/-(x64|arm64)\.(exe|dmg)$/)?.[1];
    if (!arch || !name.includes(`-${version}-`)) continue;
    const data = fs.readFileSync(path.join(dir, name));
    files[`${os}-${arch}`] = { name, size: data.length, sha512: crypto.createHash('sha512').update(data).digest('hex') };
  }
  const want = os === 'win' ? ['win-x64'] : ['mac-arm64', 'mac-x64'];
  if (want.some((k) => !files[k])) throw new Error(`Thiếu bản cài: cần ${want.join(', ')}, có ${Object.keys(files).join(', ')}`);
  fs.writeFileSync(path.join(dir, `cap-nhat-${os}.json`), `${JSON.stringify({ version, files }, null, 2)}\n`);
}

if (import.meta.main ?? process.argv[1].endsWith('phat-hanh.mjs')) manifest('dist');
