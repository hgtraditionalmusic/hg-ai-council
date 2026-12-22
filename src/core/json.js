// Lấy đối tượng JSON từ câu trả lời của AI, kể cả khi AI viết thêm lời dẫn hoặc bọc trong ```json.
export function extractJson(text) {
  const s = String(text || '');
  let best = null;
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    const end = matchBrace(s, i);
    if (end < 0) continue;
    try {
      const value = JSON.parse(s.slice(i, end + 1));
      if (value && typeof value === 'object') {
        best = value;
        i = end;
      }
    } catch { /* thử dấu ngoặc kế tiếp */ }
  }
  return best; // đối tượng hoàn chỉnh cuối cùng, vì AI thường chốt ở cuối
}

function matchBrace(s, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}
