// Mỗi AI được mô tả bằng: chạy lệnh nào, tham số gì, và cách đọc luồng JSON trả về.
//
// Mức quyền (level):
//   read : chỉ đọc và trả lời
//   work : được sửa trong thư mục dự án
//   full : toàn quyền trên máy
//
// dirs: thư mục ngoài dự án mà AI được đọc thêm (ảnh chụp trang web do ứng dụng tạo).
// tiers: model và mức suy nghĩ dùng ở mức Bình thường. light để bàn bạc, hỏi đáp, kiểm tra; mid để lập phương án và làm việc.
//        think: dành cho AI ngồi bàn và lập phương án, chỉ đọc nên cũng bỏ được phần nạp thừa.
//        lean: không nạp plugin, MCP và công cụ thừa. Riêng Codex, phần nạp sẵn này đo được 40.000 tới 54.000 token mỗi lượt.
//        Mức Chuyên sâu, hoặc người dùng tự ghi model trong Cài đặt, thì không dùng tới.
// discuss, work: nói cho cả nhóm biết AI này làm được gì, để không ai phản đối chỉ vì đoán sai về quyền của nhau.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const short = (v, n = 160) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

// input gồm cả phần đọc lại từ bộ nhớ đệm (cached), phần này được tính rẻ hơn nhiều.
const n = (v) => (Number.isFinite(v) ? v : 0);
const tokens = (input, cached, output) => ({ type: 'tokens', input, cached, output });

const claude = {
  bin: 'claude',
  discuss: 'đọc tệp và ảnh, tìm web, đọc chữ của trang web; không chạy lệnh',
  work: 'sửa tệp, chạy lệnh, dùng mạng',
  tiers: { light: { model: 'haiku', effort: 'low', lean: true }, think: { model: 'sonnet', effort: 'medium', lean: true }, mid: { model: 'sonnet', effort: 'medium' } },
  args({ level, model, effort, lean, resume, dirs = [] }) {
    const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    if (level === 'read') a.push('--strict-mcp-config', '--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob,WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch');
    if (level === 'work') a.push('--strict-mcp-config', '--permission-mode', 'auto', '--permission-prompts', 'none');
    if (level === 'full') a.push('--permission-mode', 'bypassPermissions');
    for (const d of dirs) a.push('--add-dir', d);
    if (model) a.push('--model', model);
    if (effort) a.push('--effort', effort);
    if (lean) a.push('--disable-slash-commands');
    if (resume) a.push('--resume', resume);
    return a;
  },
  stdin: (prompt) => prompt,
  parse(e) {
    if (e.type === 'system' && e.subtype === 'init') return [{ type: 'session', id: e.session_id }];
    if (e.type === 'stream_event' && !e.parent_tool_use_id && e.event?.delta?.type === 'text_delta') {
      return [{ type: 'delta', text: e.event.delta.text }];
    }
    if (e.type === 'assistant') {
      return (e.message?.content || [])
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ type: 'tool', text: `${b.name}: ${short(b.input?.command || b.input?.file_path || b.input?.pattern || b.input?.query || b.input)}` }));
    }
    if (e.type === 'rate_limit_event') {
      const r = e.rate_limit_info || {};
      return typeof r.utilization === 'number' ? [{ type: 'usage', used: r.utilization, period: r.rateLimitType || '' }] : [];
    }
    if (e.type === 'result') {
      const u = e.usage || {};
      const cached = n(u.cache_read_input_tokens);
      return [tokens(n(u.input_tokens) + n(u.cache_creation_input_tokens) + cached, cached, n(u.output_tokens)), e.is_error
        ? { type: 'error', message: e.result || (e.errors || []).join('; ') || e.subtype }
        : { type: 'final', text: e.result ?? '' }];
    }
    return [];
  },
};

const codex = {
  bin: 'codex',
  discuss: 'đọc tệp và ảnh, chạy lệnh chỉ đọc, tìm web',
  work: 'sửa tệp trong thư mục, chạy lệnh trong sandbox, dùng mạng',
  tiers: { light: { model: 'gpt-6-luna', effort: 'low', lean: true }, think: { model: 'gpt-6.1-terra', effort: 'medium', lean: true }, mid: { model: 'gpt-6.1-terra', effort: 'medium' } },
  args({ level, model, effort, lean, resume }) {
    const sandbox = { read: 'read-only', work: 'workspace-write', full: 'danger-full-access' }[level];
    const a = ['exec', '--json', '--skip-git-repo-check', '--sandbox', sandbox];
    // Mặc định sandbox của Codex chặn mạng, nên không cài được gói hay gọi được trang web khi làm việc.
    if (level === 'work') a.push('-c', 'sandbox_workspace_write.network_access=true');
    if (model) a.push('--model', model);
    const box = lean ? codexSandbox() : null;
    if (box) a.push('--ignore-user-config', ...box);
    if (effort) a.push('-c', `model_reasoning_effort=${effort}`);
    if (resume) a.push('resume', resume);
    a.push('-');
    return a;
  },
  stdin: (prompt) => prompt,
  parse(e) {
    if (e.type === 'thread.started') return [{ type: 'session', id: e.thread_id }];
    if (e.type === 'item.started' || e.type === 'item.completed') {
      const it = e.item || {};
      if (it.type === 'agent_message' && e.type === 'item.completed') return [{ type: 'block', text: it.text ?? '' }];
      if (e.type === 'item.started' && it.type === 'command_execution') return [{ type: 'tool', text: `Lệnh: ${short(it.command)}` }];
      if (e.type === 'item.started' && it.type === 'mcp_tool_call') return [{ type: 'tool', text: `Công cụ: ${short(`${it.server}.${it.tool}`)}` }];
      if (e.type === 'item.completed' && it.type === 'web_search') return [{ type: 'tool', text: `Tìm web: ${short(it.query)}` }];
      if (e.type === 'item.completed' && it.type === 'file_change') {
        return [{ type: 'tool', text: `Sửa tệp: ${short((it.changes || []).map((c) => c.path).join(', '))}` }];
      }
    }
    if (e.type === 'turn.completed') return [tokens(n(e.usage?.input_tokens), n(e.usage?.cached_input_tokens), n(e.usage?.output_tokens)), { type: 'final' }];
    if (e.type === 'turn.failed') return [{ type: 'error', message: errorText(e.error) }];
    // "error" có thể chỉ là thông báo đang kết nối lại, nên chỉ ghi nhớ chứ chưa coi là hỏng.
    if (e.type === 'error') return [{ type: 'warning', message: errorText(e) }];
    return [];
  },
};

// Bỏ cấu hình người dùng thì mất luôn mục [windows] sandbox, và Codex trên Windows chặn mọi lệnh, kể cả lệnh chỉ đọc.
// Vì vậy phải truyền lại giá trị đó. Trên Windows mà không đọc được thì trả null: giữ nguyên cấu hình của người dùng.
export function codexSandbox(platform = process.platform, dir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  if (platform !== 'win32') return [];
  let text;
  try { text = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8').replace(/\r/g, ''); } catch { return null; }
  const table = /^\[windows\][^\n]*\n((?:(?!\s*\[).*(?:\n|$))*)/m.exec(text)?.[1] || '';
  const mode = /^\s*sandbox\s*=\s*["']([a-z-]+)["']/m.exec(table)?.[1];
  return mode ? ['-c', `windows.sandbox=${mode}`] : null;
}

// Codex bọc lỗi của máy chủ trong một chuỗi JSON lồng nhau.
function errorText(err) {
  const raw = err?.message || 'Lỗi không rõ';
  try {
    return JSON.parse(raw).error?.message || raw;
  } catch {
    return raw;
  }
}

const agy = {
  bin: 'agy',
  discuss: 'đọc tệp và ảnh, tìm web; không chạy lệnh, không mở trình duyệt',
  work: 'sửa tệp, chạy lệnh, dùng mạng',
  tiers: { light: { effort: 'low' }, think: { effort: 'medium' }, mid: { effort: 'medium' } },
  args({ level, model, effort, resume, dirs = [] }) {
    // Không dùng -p: có -p thì agy bỏ qua stdin.
    const a = ['--output-format', 'stream-json'];
    if (level === 'read') a.push('--mode', 'plan', '--sandbox');
    if (level === 'work') a.push('--mode', 'auto');
    if (level === 'full') a.push('--dangerously-skip-permissions');
    for (const d of dirs) a.push('--add-dir', d);
    if (model) a.push('--model', model);
    if (effort) a.push('--effort', effort);
    if (resume) a.push('--conversation', resume);
    return a;
  },
  // Ở mức đọc, agy đòi quyền chạy lệnh rồi bị từ chối và bỏ dở câu trả lời, nên phải dặn trước.
  stdin: (prompt, level) => (level === 'read'
    ? `Lưu ý: lượt này không chạy được lệnh terminal. Chỉ dùng công cụ xem thư mục, đọc tệp và tìm kiếm, rồi trả lời bằng chữ.\n\n${prompt}`
    : prompt),
  parse(e) {
    if (e.event === 'init') return [{ type: 'session', id: e.conversation_id }];
    if (e.event === 'step_update') {
      const s = e.step_update || {};
      if (s.step_type === 'agent_response' && s.text_delta) return [{ type: 'delta', text: s.text_delta, step: s.step_index }];
      if (s.step_type === 'tool' && s.state === 'DONE') {
        const failed = s.tool_info?.error ? ' (không được phép hoặc lỗi)' : '';
        return [{ type: 'tool', text: `${s.tool_name}: ${short(s.tool_info?.parameters)}${failed}` }];
      }
    }
    if (e.event === 'result') {
      const r = e.result || {};
      const u = r.usage || {};
      return [tokens(n(u.input_tokens), n(u.cache_read_tokens), n(u.output_tokens) + n(u.thinking_tokens)), r.status === 'SUCCESS'
        ? { type: 'final', text: r.response ?? '' }
        : { type: 'error', message: short(r.error?.message || r.error || r.status || 'Lỗi không rõ', 600) }];
    }
    return [];
  },
};

// Hermes không có sandbox theo thư mục: mức "work" chỉ dựa vào cơ chế hỏi duyệt lệnh nguy hiểm của chính Hermes.
const hermes = {
  bin: 'hermes',
  // Bộ công cụ tệp của Hermes không tách riêng được phần chỉ đọc, nên lúc bàn bạc ứng dụng gửi kèm nội dung tệp.
  readsFiles: false,
  // Nối tiếp phiên thì phải giữ nguyên mọi tham số, và số token báo về là cộng dồn cả phiên.
  strictResume: true,
  discuss: 'tìm web, đọc nội dung ứng dụng gửi kèm; không tự mở tệp hay ảnh',
  work: 'sửa tệp, chạy lệnh, dùng mạng',
  tiers: { light: { effort: 'low', lean: true }, think: { effort: 'low', lean: true }, mid: { effort: 'low', lean: true } },
  args({ level, model, effort, lean, resume }) {
    // Phải là oneshot: với nguồn khác, ứng dụng dừng rồi mà Hermes vẫn chạy ngầm và chiếm hàng chờ của model trên máy.
    const a = ['chat', '--query-file', '-', '--format', 'stream-json', '--source', 'oneshot'];
    if (level === 'read') a.push('--toolsets', 'web');
    if (lean && level === 'work') a.push('--toolsets', 'web,terminal,file');
    if (effort) a.push('--reasoning', effort);
    if (level === 'full') a.push('--yolo');
    if (model) a.push('--model', model);
    if (resume) a.push('--resume', resume);
    return a;
  },
  stdin: (prompt) => prompt,
  parse(e) {
    if (e.type === 'system' && e.session_id) return [{ type: 'session', id: e.session_id }];
    if (e.type === 'text') return [{ type: 'delta', text: e.text ?? e.delta ?? e.content ?? '' }];
    if (e.type === 'tool_use') return [{ type: 'tool', text: `${e.name}: ${short(e.input)}` }];
    if (e.type === 'result') {
      const out = e.session_id ? [{ type: 'session', id: e.session_id }] : [];
      if (e.tokens) out.push(tokens(n(e.tokens.input), n(e.tokens.cache_read), n(e.tokens.output)));
      out.push(e.exit_code === 0 && !e.error
        ? { type: 'final', text: e.text ?? '' }
        : { type: 'error', message: short(e.error?.message || e.error || e.text || `Thoát với mã ${e.exit_code}`, 600) });
      return out;
    }
    return [];
  },
};

// Gemini gọi thẳng bằng khoá API (gemini.js). Không qua CLI nên không tự mở được tệp.
const geminiApi = {
  bin: '',
  readsFiles: false,
  discuss: 'tìm web nếu khoá API cho phép, đọc nội dung ứng dụng gửi kèm; không tự mở tệp hay ảnh',
  tiers: { light: { effort: 'low' }, think: { effort: 'medium' } },
};

export const AGENTS = {
  claude: { name: 'Claude', cli: claude, worker: true, login: 'claude', install: 'https://code.claude.com/docs/en/setup' },
  codex: { name: 'Codex', cli: codex, worker: true, login: 'codex login', install: 'https://developers.openai.com/codex/cli' },
  antigravity: { name: 'Antigravity', cli: agy, worker: true, login: 'agy', install: 'https://antigravity.google/docs/cli' },
  hermes: { name: 'Hermes', cli: hermes, worker: true, login: 'hermes setup', install: 'https://hermes-agent.nousresearch.com/docs' },
  chatgpt: {
    name: 'ChatGPT', cli: codex, worker: false, login: 'codex login', install: 'https://developers.openai.com/codex/cli',
    persona: 'Bạn là ChatGPT, đang trò chuyện để tư vấn và trả lời. Bạn không sửa tệp và không chạy lệnh làm thay đổi máy.',
  },
  gemini: {
    name: 'Gemini', cli: agy, worker: false, login: 'agy', install: 'https://antigravity.google/docs/cli',
    persona: 'Bạn là Gemini, đang trò chuyện để tư vấn và trả lời. Bạn không sửa tệp và không chạy lệnh làm thay đổi máy.',
  },
};

export const AGENT_IDS = Object.keys(AGENTS);

// Có khoá API thì Gemini đi đường riêng, không có thì đi chung với Antigravity.
export function geminiByKey(on) { AGENTS.gemini.cli = on ? geminiApi : agy; }

// Tách dòng JSON từ luồng byte. Chữ tiếng Việt nhiều byte có thể bị cắt giữa hai gói nên phải dùng StringDecoder.
export function lineReader(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flush = () => {
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) onLine(line);
    }
  };
  return {
    push(chunk) { buffer += decoder.write(chunk); flush(); },
    end() { buffer += `${decoder.end()}\n`; flush(); },
  };
}
