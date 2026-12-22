// Chạy không cần cửa sổ, ví dụ trên máy chủ hoặc khi phát triển: node src/cli.js [thư mục dữ liệu]
import os from 'node:os';
import path from 'node:path';
import { App } from './core/app.js';
import { Server } from './core/server.js';
import { Telegram } from './core/telegram.js';

const dataDir = path.resolve(process.argv[2] || path.join(os.homedir(), '.hg-hoi-dong-ai'));
const app = new App({ dataDir });
const telegram = new Telegram(app, { secrets: { get: async () => process.env.TELEGRAM_BOT_TOKEN || '', set: async () => { throw new Error('Đặt biến TELEGRAM_BOT_TOKEN khi chạy không cửa sổ.'); } } });
const server = new Server(app, { port: Number(process.env.HG_PORT) || 4717, telegram });
const url = await server.start();
telegram.start();
console.log(`Mở trong trình duyệt trên máy này: ${url}#khoa=${server.token}`);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { telegram.stop(); app.close(); await server.stop(); process.exit(0); });
