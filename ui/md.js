// Markdown tối giản. Tạo phần tử DOM trực tiếp, không dùng innerHTML, nên nội dung AI trả về không chèn được mã.
const el = (tag, ...kids) => { const n = document.createElement(tag); n.append(...kids); return n; };

export function inline(text) {
  const out = [];
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>)"']+)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (m[1]) out.push(el('code', t.slice(1, -1)));
    else if (m[2]) out.push(el('strong', t.slice(2, -2)));
    else {
      const link = m[3] ? /^\[([^\]]+)\]\((.+)\)$/.exec(t) : [null, t, t];
      const a = el('a', link[1]);
      a.href = link[2]; a.target = '_blank'; a.rel = 'noopener noreferrer';
      out.push(a);
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function markdown(src) {
  const root = document.createDocumentFragment();
  const lines = String(src || '').replace(/\r/g, '').split('\n');
  let i = 0;
  const block = /^(\s*([-*+]|\d+[.)])\s|#{1,6}\s|```|\s*\||>\s?)/;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.trimStart().startsWith('```')) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith('```'); i++) code.push(lines[i]);
      i++;
      root.append(el('pre', el('code', code.join('\n'))));
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { root.append(el(`h${Math.min(h[1].length + 2, 6)}`, ...inline(h[2]))); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const cells = (l) => l.trim().slice(1, -1).split('|').map((c) => c.trim());
      const table = el('table', el('thead', el('tr', ...cells(line).map((c) => el('th', ...inline(c))))));
      const body = el('tbody');
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) body.append(el('tr', ...cells(lines[i]).map((c) => el('td', ...inline(c)))));
      table.append(body);
      const wrap = el('div', table);
      wrap.className = 'table';
      root.append(wrap);
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) { i = list(lines, i, root); continue; }
    if (/^>\s?/.test(line)) {
      const q = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i++) q.push(lines[i].replace(/^>\s?/, ''));
      root.append(el('blockquote', markdown(q.join('\n'))));
      continue;
    }
    const p = [line];
    for (i++; i < lines.length && lines[i].trim() && !block.test(lines[i]); i++) p.push(lines[i]);
    root.append(el('p', ...inline(p.join('\n'))));
  }
  return root;
}

function list(lines, start, parent) {
  const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const base = item.exec(lines[start])[1].length;
  const first = item.exec(lines[start])[2];
  const node = document.createElement(/\d/.test(first) ? 'ol' : 'ul');
  if (/\d/.test(first)) node.start = parseInt(first, 10);
  let i = start;
  let li = null;
  while (i < lines.length) {
    const m = item.exec(lines[i]);
    if (m && m[1].length > base + 1 && li) { i = list(lines, i, li); continue; }
    if (m && m[1].length >= base) { li = el('li', ...inline(m[3])); node.append(li); i++; continue; }
    if (!m && lines[i].trim() && /^\s/.test(lines[i]) && li) { li.append('\n', ...inline(lines[i].trim())); i++; continue; }
    break;
  }
  parent.append(node);
  return i;
}
