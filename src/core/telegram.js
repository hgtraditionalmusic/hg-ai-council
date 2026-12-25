// Ra lệnh từ xa qua Telegram. Máy tính tự gọi ra ngoài nên không phải mở cổng nào.
import QRCode from 'qrcode';
import { AGENTS } from './agents.js';
import { Pairing } from './server.js';
import { UserError } from './app.js';

const COMMANDS = { claude: 'claude', codex: 'codex', chatgpt: 'chatgpt', gemini: 'gemini', antigravity: 'antigravity', hermes: 'hermes' };
const HELP = `Gõ lệnh kèm nội dung:
/chung <việc>: cả nhóm bàn bạc rồi làm
/claude, /codex, /chatgpt, /gemini, /antigravity, /hermes <việc>: ra lệnh riêng
/duyet hoặc /bo: duyệt hay bỏ việc đang chờ (phương án, hoặc bản sửa web chờ công khai)
/dung: dừng việc đang chạy
/moi: mở phiên mới
/sau hoặc /thuong: đổi mức suy nghĩ, Chuyên sâu tốn nhiều token hơn
/trangthai: xem các phiên
/phien <số>: chuyển sang phiên khác trong danh sách
Nhắn không kèm lệnh thì gửi cho AI vừa dùng gần nhất.`;

export class Telegram {
  constructor(app, { secrets, fetchFn = fetch }) {
    Object.assign(this, { app, secrets, fetchFn });
    this.pairing = new Pairing();
    this.status = '';
    this.links = new Map(); // chatId -> { sessionId, last }
    app.on('finished', (s) => this.#report(s));
  }

  async configure({ token, enabled, action }) {
    const t = this.app.settings.telegram;
    if (typeof token === 'string' && token.trim()) {
      if (!/^\d+:[\w-]{30,}$/.test(token.trim())) throw new UserError('Token Telegram không đúng dạng.');
      await this.secrets.set('telegram', token.trim());
      t.chats = [];
    }
    if (action === 'forget') t.chats = [];
    if (typeof enabled === 'boolean') t.enabled = enabled;
    this.app.store.saveSettings();
    this.start();
    if (action !== 'pair') return null;
    // Mở liên kết này rồi bấm Start là ghép xong, không phải gõ mã.
    const { username } = await this.#api('getMe', {}, AbortSignal.timeout(15_000)).catch((e) => { throw new UserError(`Chưa nối được bot: ${e.message}`); });
    const code = this.pairing.create();
    const url = `https://t.me/${username}?start=${code}`;
    return { code, bot: username, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 440 }) };
  }

  start() {
    this.stop();
    if (!this.app.settings.telegram.enabled) { this.status = ''; return; }
    this.loop = new AbortController();
    this.#poll(this.loop.signal);
  }

  stop() { this.loop?.abort(); this.loop = null; }

  async #api(method, params, signal) {
    const token = await this.secrets.get('telegram');
    if (!token) throw new Error('Chưa có token.');
    let res;
    try {
      res = await this.fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error('Không nối được tới Telegram.'); // không để lộ địa chỉ có chứa token
    }
    const data = await res.json();
    if (!data.ok) throw new Error(data.description || 'Telegram báo lỗi.');
    return data.result;
  }

  async #poll(signal) {
    let offset = 0;
    let wait = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.#api('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, signal);
        this.status = 'Đang nối';
        wait = 1000;
        for (const u of updates) {
          offset = u.update_id + 1;
          await this.handle(u.message).catch(() => {});
        }
      } catch (e) {
        if (signal.aborted) return;
        this.status = `Chưa nối được: ${e.message}`;
        await new Promise((r) => { setTimeout(r, wait); });
        wait = Math.min(wait * 2, 60_000);
      }
    }
  }

  async say(chat, text) {
    const s = text || '(trống)';
    for (let i = 0; i < Math.min(s.length, 16_000); i += 4000) {
      await this.#api('sendMessage', { chat_id: chat, text: s.slice(i, i + 4000), link_preview_options: { is_disabled: true } }).catch(() => {});
    }
  }

  async handle(m) {
    if (!m?.text || m.chat?.type !== 'private') return;
    const chat = m.chat.id;
    const t = this.app.settings.telegram;
    const [, cmd = '', rest = ''] = /^(?:\/(\w+)(?:@\w+)?\s*)?([\s\S]*)$/.exec(m.text.trim());
    if (!t.chats.includes(chat)) {
      // Người lạ không nhận được phản hồi nào, trừ khi gửi đúng mã.
      if ((cmd === 'ghep' || cmd === 'start') && this.pairing.redeem(rest)) {
        t.chats.push(chat);
        this.app.store.saveSettings();
        this.app.emit('event', { type: 'settings' });
        await this.say(chat, `Đã ghép đôi.\n\n${HELP}`);
      }
      return;
    }
    // Lệnh gửi lúc máy đang tắt sẽ dồn lại. Quá 10 phút thì không tự chạy nữa.
    if (m.date && Date.now() / 1000 - m.date > 600) {
      await this.say(chat, 'Lúc bạn nhắn thì máy đang tắt nên chưa làm. Bạn gửi lại nếu vẫn cần.');
      return;
    }
    try {
      await this.#command(chat, cmd.toLowerCase(), rest.trim());
    } catch (e) {
      await this.say(chat, e instanceof UserError ? e.message : `Lỗi: ${e.message}`);
    }
  }

  #link(chat) {
    let l = this.links.get(chat);
    if (!l) { l = { sessionId: '', last: null }; this.links.set(chat, l); }
    if (!this.app.store.sessions.has(l.sessionId)) l.sessionId = '';
    return l;
  }

  async #command(chat, cmd, text) {
    const l = this.#link(chat);
    const need = () => { if (!l.sessionId) throw new UserError('Chưa có phiên nào.'); return l.sessionId; };
    if (['start', 'help', 'giup'].includes(cmd)) return this.say(chat, HELP);
    if (cmd === 'moi') { l.sessionId = ''; return this.say(chat, 'Tin nhắn tiếp theo sẽ mở phiên mới.'); }
    if (cmd === 'sau' || cmd === 'thuong') { l.thinking = cmd; return this.say(chat, cmd === 'sau' ? 'Từ giờ dùng mức Chuyên sâu.' : 'Từ giờ dùng mức Bình thường.'); }
    if (cmd === 'dung') { this.app.stop(need()); return null; }
    const web = l.sessionId && this.app.session(l.sessionId).messages.findLast((m) => m.kind === 'web' && m.state === 'cho');
    if (web && !this.app.session(l.sessionId).pending && cmd === 'duyet') { this.app.publishWeb(l.sessionId, web.id); return this.say(chat, 'Đang đưa lên web.'); }
    if (web && !this.app.session(l.sessionId).pending && cmd === 'bo') { this.app.dropWeb(l.sessionId, web.id); return this.say(chat, 'Đã bỏ, không đưa gì lên web. Bản sửa vẫn nằm trong thư mục của phiên.'); }
    if (cmd === 'phien') {
      const s = this.app.list()[Number(text) - 1];
      if (!s) return this.say(chat, 'Gõ /trangthai để xem danh sách, rồi gõ /phien kèm số thứ tự.');
      l.sessionId = s.id;
      return this.say(chat, `Đã chuyển sang phiên: ${s.title}`);
    }
    if (cmd === 'duyet') { this.app.approve(need(), { remote: true }); return this.say(chat, 'Nhóm bắt đầu làm.'); }
    if (cmd === 'bo') { this.app.reject(need()); return this.say(chat, 'Đã bỏ phương án.'); }
    if (cmd === 'trangthai') {
      const names = { running: 'đang chạy', waiting: 'chờ duyệt', idle: 'xong' };
      return this.say(chat, this.app.list().slice(0, 8).map((s, i) => `${i + 1}. ${s.title}: ${names[s.status]}`).join('\n') || 'Chưa có phiên nào.');
    }
    if (cmd && cmd !== 'chung' && !COMMANDS[cmd]) return this.say(chat, HELP);
    if (!text) return this.say(chat, 'Bạn gõ thêm nội dung sau lệnh.');
    if (cmd) l.last = cmd === 'chung' ? { mode: 'council', agents: this.app.settings.team } : { mode: 'solo', agents: [COMMANDS[cmd]] };
    const target = l.last || { mode: 'solo', agents: [this.app.settings.lead] };
    if (!l.sessionId) l.sessionId = this.app.createSession(this.app.settings.folders[0] || '').id;
    const { queued } = this.app.send(l.sessionId, { ...target, text, thinking: l.thinking, remote: true });
    const s = this.app.session(l.sessionId);
    return this.say(chat, `${queued ? `Đang bận, đã xếp hàng thứ ${queued} cho` : 'Đã giao cho'} ${target.mode === 'council' ? 'cả nhóm' : AGENTS[target.agents[0]].name}.\nThư mục: ${s.folder}`);
  }

  #report(s) {
    for (const [chat, l] of this.links) {
      if (l.sessionId !== s.id) continue;
      const from = s.messages.findLastIndex((m) => m.role === 'user') + 1;
      const news = s.messages.slice(from);
      const results = news.filter((m) => m.role === 'result' && m.kind !== 'web');
      const web = s.messages.findLast((m) => m.kind === 'web');
      const picked = results.length ? results.slice(-1) : news.filter((m) => m.role === 'agent');
      const parts = picked.map((m) => `${m.agent ? `${AGENTS[m.agent].name}:\n` : ''}${m.status === 'error' ? m.error : m.text}`);
      const notes = news.filter((m) => m.role === 'system').slice(-1).map((m) => m.text);
      if (s.pending) parts.push(`${s.pending.why}\nGõ /duyet để làm, /bo để bỏ.`);
      else if (web && (news.includes(web))) {
        const names = web.files.slice(0, 10).map((f) => (typeof f === 'string' ? f : f.path)).join('\n');
        if (web.state === 'cho') parts.push(`${web.error ? `${web.error}\n` : ''}Bản sửa ${web.site} chờ công khai:\n${names}\nGõ /duyet để đưa lên web, /bo để bỏ.`);
        if (web.state === 'xong') parts.push(`Đã đưa lên web ${web.site}, mở thử các trang đều chạy:\n${names}`);
      }
      const bill = news.findLast((m) => m.bill)?.bill;
      if (bill) parts.push(bill);
      this.say(chat, (parts.length ? parts : notes).join('\n\n') || 'Đã xong.');
    }
  }
}
