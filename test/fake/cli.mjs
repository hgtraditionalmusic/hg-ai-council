// CLI giả: nói đúng định dạng JSON của từng công cụ thật, lời đáp suy ra từ nội dung câu hỏi.
import fs from 'node:fs';

const [tool, ...args] = process.argv.slice(2);
let prompt = '';
for await (const c of process.stdin) prompt += c;
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool, args, prompt, cwd: process.cwd(), paid: process.env.ANTHROPIC_API_KEY || '' })}\n`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const broken = (process.env.FAKE_QUOTA || '').split(',').includes(tool);
const task = /<viec_cua_ban ten="([^"]+)">/.exec(prompt);
let text;
if (/Chỉ trả lời đúng một từ: OK/.test(prompt)) text = 'OK';
else if (/vòng đề xuất/.test(prompt)) text = `Đề xuất của ${tool}${process.env.FAKE_LOOK ? `\nCAN_XEM: ${process.env.FAKE_LOOK}` : ''}`;
else if (/vòng phản biện/.test(prompt)) text = `Phản biện của ${tool}`;
else if (/Hãy chốt MỘT phương án/.test(prompt)) {
  const workers = /chỉ được là một trong: ([^\n]+)\./.exec(prompt)[1].split(', ');
  const tasks = /câu hỏi/.test(/<yeu_cau>([\s\S]*?)<\/yeu_cau>/.exec(prompt)[1]) ? [] : workers.slice(0, 2).map((w, i) => ({ id: `t${i}`, agent: w, title: `việc ${i}`, instructions: `ghi tệp ${i}`, paths: [`f${i}.txt`] }));
  text = `Đây là phương án:\n\`\`\`json\n${JSON.stringify({ plan: `# Kế hoạch${/<y_phan_doi>/.test(prompt) ? ' đã sửa' : ''}\nLàm hai tệp {a}`, tasks })}\n\`\`\``;
} else if (/Hãy biểu quyết|Hãy nghiệm thu/.test(prompt)) text = JSON.stringify({ agree: process.env.FAKE_AGREE !== 'no' && !(prompt.includes(process.env.FAKE_REJECT || '(không ai)') && !/# Kế hoạch đã sửa/.test(prompt)), reason: 'lý do', notes: `nhắc từ ${tool}` });
else if (task) { fs.writeFileSync(`${task[1].replace(/\D+/g, '') || 'x'}.txt`, `xong bởi ${tool}\n`); text = `Đã ghi tệp`; }
else if (/người kiểm tra kết quả/.test(prompt)) text = JSON.stringify({ ok: true, problems: [], report: 'Đã tạo hai tệp.' });
else text = `${tool} trả lời: ${prompt.slice(-200)}`;

if (tool === 'agy' && /TỪ CHỐI/.test(prompt) && !args.includes('--conversation')) {
  out({ event: 'init', conversation_id: 'agy-1' });
  console.error('Permission "command" was auto-denied in headless mode');
  out({ event: 'result', result: { status: 'SUCCESS', response: '' } });
  process.exit(0);
}
if (/NGỦ/.test(prompt) || (process.env.FAKE_SLOW === tool && /vòng đề xuất|vòng phản biện/.test(prompt))) await new Promise((r) => { setTimeout(r, 60_000); });

if (tool === 'claude') {
  out({ type: 'system', subtype: 'init', session_id: 'claude-1' });
  out({ type: 'rate_limit_event', rate_limit_info: { utilization: 0.94, rateLimitType: 'seven_day' } });
  if (broken) { out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit" }); process.exit(1); }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
  out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: text.slice(0, 5) } } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 10, cache_creation_input_tokens: 990, cache_read_input_tokens: 900, output_tokens: 20 } });
} else if (tool === 'codex') {
  out({ type: 'thread.started', thread_id: 'codex-1' });
  out({ type: 'item.completed', item: { type: 'error', message: 'cảnh báo cấu hình' } });
  if (process.env.FAKE_NOMODEL && args.some((a) => a.startsWith(process.env.FAKE_NOMODEL))) { out({ type: 'turn.failed', error: { message: '{"error":{"message":"The model is not supported when using Codex with a ChatGPT account."}}' } }); process.exit(1); }
  if (broken) { out({ type: 'turn.failed', error: { message: '{"error":{"message":"usage limit reached"}}' } }); process.exit(1); }
  out({ type: 'item.completed', item: { type: 'agent_message', text: 'Để em xem.' } });
  out({ type: 'item.completed', item: { type: 'agent_message', text } });
  out({ type: 'turn.completed', usage: { input_tokens: 1900, cached_input_tokens: 900, output_tokens: 20 } });
} else if (tool === 'agy') {
  out({ event: 'init', conversation_id: 'agy-1' });
  if (broken) { out({ event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED' } }); process.exit(1); }
  out({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: text } });
  out({ event: 'result', result: { status: 'SUCCESS', response: `${text}\n` } });
} else {
  out({ type: 'system', subtype: 'init', session_id: 'hermes-1' });
  out({ type: 'text', text });
  out({ type: 'result', session_id: 'hermes-1', exit_code: 0, text, tokens: args.includes('--resume') ? { input: 200, output: 20, cache_read: 90 } : { input: 100, output: 10, cache_read: 0 } });
}
