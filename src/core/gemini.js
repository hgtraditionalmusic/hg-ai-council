// Gọi thẳng Gemini bằng khoá API của người dùng, để Gemini trò chuyện có lượt riêng, không ăn vào lượt của Antigravity.
// Trả về cùng dạng kết quả với runner.js và không ném lỗi ra ngoài.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
// Theo thứ tự ưu tiên. Bậc miễn phí tính lượt riêng cho từng model, nên model này hết lượt hoặc đã ngừng thì thử model kế.
export const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];

const headers = (key) => ({ 'Content-Type': 'application/json', 'x-goog-api-key': key });
const count = (v) => (Number.isFinite(v) ? v : 0);

async function reason(res) {
  const raw = await res.text().catch(() => '');
  try { const e = JSON.parse(raw).error; return `${e.status || res.status}: ${e.message}`; } catch { return `Google trả về lỗi ${res.status}`; }
}

export async function checkGeminiKey(key, fetchFn = fetch) {
  const res = await fetchFn(`${BASE}/models?pageSize=1`, { headers: headers(key), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(await reason(res));
}

let searchRefused = ''; // khoá đã bị từ chối quyền tìm web: bậc miễn phí của các model mới không có

export async function askGemini({ apiKey, prompt, model = '', effort = 'high', signal, onEvent = () => {}, fetchFn = fetch }) {
  let error = '';
  for (const m of model ? [model] : GEMINI_MODELS) {
    for (const search of searchRefused === apiKey ? [false] : [true, false]) {
      const res = await fetchFn(`${BASE}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`, {
        method: 'POST', headers: headers(apiKey), signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { thinkingConfig: { thinkingLevel: effort } },
          ...(search && { tools: [{ google_search: {} }] }),
        }),
      });
      if (res.ok) {
        if (!search) searchRefused = apiKey;
        return read(res, onEvent);
      }
      error = await reason(res);
      if (![400, 403, 404, 429, 500, 503].includes(res.status) || /api key/i.test(error)) throw new Error(error);
      if (res.status === 404 || res.status >= 500) break; // không phải do quyền tìm web
    }
  }
  throw new Error(error);
}

async function read(res, onEvent) {
  let text = '';
  let used = null;
  let stop = '';
  const asked = new Set();
  let buffer = '';
  const line = (raw) => {
    if (!raw.startsWith('data:')) return;
    const e = JSON.parse(raw.slice(5));
    if (e.error) throw new Error(`${e.error.status || e.error.code}: ${e.error.message}`);
    const c = e.candidates?.[0];
    stop = c?.finishReason || e.promptFeedback?.blockReason || stop;
    for (const q of c?.groundingMetadata?.webSearchQueries || []) if (!asked.has(q)) { asked.add(q); onEvent({ type: 'tool', text: `Tìm web: ${q}` }); }
    const more = (c?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    if (more) { text += more; onEvent({ type: 'live', text }); }
    const u = e.usageMetadata;
    if (u) used = { input: count(u.promptTokenCount) + count(u.toolUsePromptTokenCount), cached: count(u.cachedContentTokenCount), output: count(u.candidatesTokenCount) + count(u.thoughtsTokenCount) };
  };
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    lines.forEach(line);
  }
  line(buffer + decoder.decode());
  if (!text.trim()) throw new Error(`Gemini không trả lời${stop ? ` (${stop})` : ''}.`);
  if (stop && stop !== 'STOP') throw new Error(`Gemini dừng giữa chừng (${stop}).`);
  return { text: text.trim(), used };
}
