import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinTool } from '../../src/core/platform.js';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');

// Dựng thư mục tạm có đủ bốn CLI giả đứng đầu PATH, mở đầu bằng khoảng trắng để thử đường dẫn khó.
export function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg thử '));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const t of ['claude', 'codex', 'agy', 'hermes']) {
    // Ghim để kiểm thử không bao giờ gọi AI thật và làm tốn lượt của người chạy.
    pinTool(t, path.join(bin, process.platform === 'win32' ? `${t}.cmd` : t));
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${t}.cmd`), `@"${process.execPath}" "${cli}" ${t} %*\r\n`);
    else fs.writeFileSync(path.join(bin, t), `#!/bin/sh\nexec "${process.execPath}" "${cli}" ${t} "$@"\n`, { mode: 0o755 });
  }
  process.env.FAKE_LOG = path.join(root, 'log.jsonl');
  process.env.ANTHROPIC_API_KEY = 'sk-tra-phi';
  const project = path.join(root, 'dự án');
  fs.mkdirSync(project);
  return {
    root, project, data: path.join(root, 'data'), bin,
    calls: () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}
export const finished = (app) => new Promise((r) => { app.once('finished', r); });
