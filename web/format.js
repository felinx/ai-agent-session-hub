// Safe frontend rendering helpers: escape first, then apply a controlled Markdown subset.
// This module does not depend on browser APIs, so Node tests can import it directly.

import { isLocalFilePath } from './links.js';

const INLINE_CODE_PLACEHOLDER_RE = /\u0000(\d+)\u0000/g;
const SAFE_HREF_RE = /^(https?:\/\/|mailto:|\/|\.\/|#)/i;
const TABLE_SEPARATOR_CELL_RE = /^:?-{3,}:?$/;
const RAW_TAG_RE = /^\s*<([a-zA-Z][\w-]*)(?:\s[^>]*)?\s*\/?>/;
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

export function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderInline(escaped) {
  const codes = [];
  let text = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  text = text.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (match, alt, src) => {
    // Remote images are not rendered as <img>: the CSP only allows same-origin images, so loading
    // would be blocked and spam the console, and it would leak the reader's IP to a third party.
    if (/^https?:\/\//i.test(src)) {
      return `<a class="image-external" href="${src}" target="_blank" rel="noopener noreferrer" title="${src}">${alt || src}</a>`;
    }
    // Accept only data:image or scheme-less local paths; anything else (javascript:, file:, ...)
    // is left as literal text.
    if (!/^(?:data:image\/|[^:]*$)/i.test(src)) return match;
    return `<img class="message-image" data-image-src="${src}" alt="${alt}" loading="lazy">`;
  });
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    if (isLocalFilePath(href)) {
      return `<a class="file-link" data-file-href="${href}" title="${href}">${label}</a>`;
    }
    if (!SAFE_HREF_RE.test(href)) return match;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  return text.replace(INLINE_CODE_PLACEHOLDER_RE, (_, index) => `<code>${codes[Number(index)]}</code>`);
}

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);

  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      inCode = !inCode;
      current += text[i];
      continue;
    }
    if (text[i] === '\\' && text[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (text[i] === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += text[i];
  }
  cells.push(current.trim());
  return cells;
}

function tableAlignments(line, nextLine) {
  if (typeof nextLine !== 'string' || !line.includes('|') || !nextLine.includes('|')) {
    return null;
  }
  const header = splitTableRow(line);
  const separator = splitTableRow(nextLine);
  if (separator.length !== header.length) return null;
  if (!separator.every(cell => TABLE_SEPARATOR_CELL_RE.test(cell))) return null;

  return separator.map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function tableCell(value, alignment, tag) {
  const cls = alignment === 'center' || alignment === 'right'
    ? ` class="align-${alignment}"`
    : '';
  return `<${tag}${cls}>${renderInline(escapeHtml(value))}</${tag}>`;
}

function rawTagStart(line) {
  const match = line.match(RAW_TAG_RE);
  if (!match) return null;
  const tag = match[1].toLowerCase();
  return {
    tag,
    selfClosing: /\/>\s*$/.test(line) || VOID_TAGS.has(tag)
  };
}

function rawBlockEnd(lines, start, tag, selfClosing) {
  if (selfClosing) return start;
  const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
  for (let i = start; i < lines.length; i++) {
    if (closeRe.test(lines[i])) return i;
    if (i > start && !lines[i].trim()) return i - 1;
  }
  return lines.length - 1;
}

function isBlockStart(line) {
  return /^\s*```/.test(line) ||
    /^\s{0,3}#{1,6}\s+/.test(line) ||
    /^\s{0,3}>/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line) ||
    !!rawTagStart(line);
}

export function renderMarkdown(input) {
  if (typeof input !== 'string' || !input.trim()) return '';

  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*```([\w-]*)\s*$/);
    if (fence) {
      const lang = fence[1];
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      html.push(`<pre><code${cls}>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(escapeHtml(heading[2].trim()))}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quoted = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      const body = renderInline(escapeHtml(quoted.join('\n'))).replaceAll('\n', '<br>');
      html.push(`<blockquote>${body}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(renderInline(escapeHtml(lines[i].replace(/^\s*[-*+]\s+/, ''))));
        i++;
      }
      html.push(`<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(renderInline(escapeHtml(lines[i].replace(/^\s*\d+[.)]\s+/, ''))));
        i++;
      }
      html.push(`<ol>${items.map(item => `<li>${item}</li>`).join('')}</ol>`);
      continue;
    }

    const alignments = tableAlignments(line, lines[i + 1]);
    if (alignments) {
      const header = splitTableRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|') || isBlockStart(rowLine)) break;
        const cells = splitTableRow(rowLine);
        if (cells.length < alignments.length) {
          cells.push(...Array(alignments.length - cells.length).fill(''));
        } else {
          cells.length = alignments.length;
        }
        rows.push(cells);
        i++;
      }

      const head = header
        .map((cell, index) => tableCell(cell, alignments[index], 'th'))
        .join('');
      const body = rows.map(cells => (
        `<tr>${cells.map((cell, index) => tableCell(cell, alignments[index], 'td')).join('')}</tr>`
      )).join('');
      html.push(
        `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
      );
      continue;
    }

    const raw = rawTagStart(line);
    if (raw) {
      const end = rawBlockEnd(lines, i, raw.tag, raw.selfClosing);
      html.push(
        `<pre class="raw-markup"><code>${escapeHtml(lines.slice(i, end + 1).join('\n'))}</code></pre>`
      );
      i = end + 1;
      continue;
    }

    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i]) &&
           !tableAlignments(lines[i], lines[i + 1])) {
      paragraph.push(renderInline(escapeHtml(lines[i])));
      i++;
    }
    // Defensive: a line that starts like a block but was not consumed by the branches above
    // (for example an unterminated ``` fence) falls through as a paragraph, guaranteeing that
    // every iteration advances by at least one line instead of looping forever.
    if (paragraph.length === 0) {
      paragraph.push(renderInline(escapeHtml(lines[i])));
      i++;
    }
    html.push(`<p>${paragraph.join('<br>')}</p>`);
  }

  return html.join('\n');
}

export function formatMaybeJson(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || !/^[[{]/.test(trimmed)) return null;
  try {
    const value = JSON.parse(trimmed);
    if (value === null || typeof value !== 'object') return null;
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}
