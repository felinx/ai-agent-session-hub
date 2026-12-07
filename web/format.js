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
    // ChatGPT sandbox links point at files that were never exported; keep the label but drop the link.
    if (/^sandbox:/i.test(href)) {
      return `<span class="file-link is-unavailable" title="${escapeHtml(href)}">${label}</span>`;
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

// Known UI component DSL used by some agents: render a small whitelist as a real card.
// Everything else falls back to the escaped source block. SVG shapes and simple
// {#each}/{#if} blocks are supported; arbitrary markup, scripts, event handlers and
// remote URLs are not.
const COMPONENT_ROOT_TAGS = new Set([
  'box', 'card', 'row', 'column', 'grid', 'grid-item',
  'title', 'text', 'caption', 'spacer', 'divider', 'icon', 'svg',
  'button', 'checkbox', 'label', 'input', 'select', 'slider', 'textarea',
  'radio', 'radio-group', 'segmented-control', 'pressable', 'list', 'list-item', 'badge',
  'table', 'table-row', 'table-cell', 'date-picker'
]);
const SELF_FRAMED_ROOT_TAGS = new Set(['box', 'card', 'row', 'column', 'grid']);
const PLAIN_ROOT_TAGS = new Set(['caption', 'text', 'title', 'spacer', 'divider', 'svg', 'icon']);
const FORBIDDEN_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const EXPRESSION_MAX_LENGTH = 4000;
const MAX_EACH_ITEMS = 500;
const SPACE_UNIT = 4;
const SPACE_NAMED = { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, '2xl': 48 };
const RADIUS_MAP = {
  none: '0', sm: '6px', md: '10px', lg: '16px', xl: '24px', '2xl': '32px', full: '9999px'
};
const FONT_SIZE_MAP = {
  xs: '11px', sm: '13px', md: '15px', lg: '18px', xl: '22px', '2xl': '28px', '3xl': '36px', '4xl': '44px'
};
const WEIGHT_MAP = { light: 300, normal: 400, medium: 500, semibold: 600, bold: 700 };
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const CSS_LENGTH_RE = /^(?:0|-?(?:\d+(?:\.\d*)?|\.\d+)(?:px|em|rem|%|vh|vw))$/;
const VIEWBOX_RE = /^-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/;
const PATH_DATA_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const POINTS_RE = /^-?\d+(?:\.\d+)?(?:[,\s]+-?\d+(?:\.\d+)?)+$/;
const DASH_ARRAY_RE = /^[0-9.,\s]+$/;
// Widget SVGs rely on the host stylesheet: only its documented helper classes are kept.
const SVG_WIDGET_CLASSES = new Set(['t', 'ts', 'th', 'box', 'node', 'arr', 'leader']);
const SVG_WIDGET_RAMPS = new Set([
  'purple', 'teal', 'coral', 'pink', 'gray', 'blue', 'green', 'amber', 'red'
]);
const SVG_MARKER_REF_RE = /^url\(#([A-Za-z][\w-]*)\)$/;
const SVG_ID_RE = /^[A-Za-z][\w-]*$/;
const SVG_ORIENT_RE = /^(?:auto|auto-start-reverse|-?\d+(?:\.\d+)?)$/;
const DOMINANT_BASELINES = new Set([
  'auto', 'middle', 'central', 'hanging', 'text-top', 'text-bottom',
  'alphabetic', 'ideographic', 'mathematical'
]);

const THEME_TOKENS = {
  light: {
    background: '#ffffff',
    surface: '#f8fafc',
    'surface-secondary': '#eef2f6',
    'surface-tertiary': '#e2e8f0',
    primary: '#16867e',
    secondary: '#64748b',
    muted: '#64748b',
    default: '#64748b',
    border: '#e2e8f0',
    text: '#1e293b',
    info: '#2563eb',
    success: '#22a06b',
    warning: '#d97706',
    destructive: '#dc2626'
  },
  dark: {
    background: '#020617',
    surface: '#0f172a',
    'surface-secondary': '#1e293b',
    'surface-tertiary': '#334155',
    primary: '#34d399',
    secondary: '#94a3b8',
    muted: '#94a3b8',
    default: '#94a3b8',
    border: '#334155',
    text: '#e2e8f0',
    info: '#60a5fa',
    success: '#34d399',
    warning: '#fbbf24',
    destructive: '#f87171'
  }
};

const ICON_PATHS = {
  hexagon: '<path d="M12 2.8 20.4 7.6v8.8L12 21.2 3.6 16.4V7.6Z"/>',
  'arrow-down-up': '<path d="M8 4v16M8 20l-3-3M8 20l3-3M16 20V4M16 4l-3 3M16 4l3 3"/>',
  'arrow-down': '<path d="M12 4v16M12 20l-5-5M12 20l5-5"/>',
  'arrow-left': '<path d="M20 12H4M4 12l5-5M4 12l5 5"/>',
  'arrow-up-down': '<path d="M8 4v16M8 20l-3-3M8 20l3-3M16 20V4M16 4l-3 3M16 4l3 3"/>',
  'arrow-left-right': '<path d="M4 8h16M16 4l4 4-4 4M20 16H4M8 12l-4 4 4 4"/>',
  'arrow-up-right': '<path d="M7 17 17 7M9 7h8v8"/>',
  'chevron-right': '<path d="m9 5 7 7-7 7"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'file-spreadsheet': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h8M12 13v4"/>',
  'bar-chart-3': '<path d="M3 21h18"/><path d="M7 21V10M12 21V4M17 21v-7"/>',
  'wifi-off': '<path d="M12 20h.01"/><path d="M8.5 16.4a5 5 0 0 1 7 0"/><path d="M5 12.9a10 10 0 0 1 3.4-2.1M15.6 10.8a10 10 0 0 1 3.4 2.1"/><path d="m2 2 20 20"/>',
  'circle-x': '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="M5 12.5 10 17 19 7"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  'circle-alert': '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>',
  'alert-triangle': '<path d="m21.73 18-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  'x-circle': '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
  files: '<path d="M15.5 2H8.6A2.6 2.6 0 0 0 6 4.6v14.8A2.6 2.6 0 0 0 8.6 22h10.8a2.6 2.6 0 0 0 2.6-2.6V6.5z"/><path d="M15 2v5h5"/><path d="M3 6v14a2 2 0 0 0 2 2h11"/>',
  loader: '<path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>',
  minus: '<path d="M5 12h14"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 20h16"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2.5 19.5h19"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  server: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 9a4.5 4.5 0 0 1 0 9Z"/>',
  smartphone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/>',
  dot: '<circle cx="12" cy="12" r="3.5"/>',
  bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M8 13h.01M16 13h.01M9 19v2M15 19v2"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M4 10h3M4 14h3M17 10h3M17 14h3M10 4v3M14 4v3M10 17v3M14 17v3"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
  'hard-drive': '<rect x="3" y="13" width="18" height="6" rx="2"/><path d="M6 13 8 5h8l2 8M7 16h.01M11 16h.01"/>',
  network: '<rect x="9" y="3" width="6" height="6" rx="1.5"/><rect x="3" y="15" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><path d="M12 9v3M6 15v-3h12v3"/>',
  wifi: '<path d="M3 9a14 14 0 0 1 18 0M6 12.5a9 9 0 0 1 12 0M9.5 16a4.5 4.5 0 0 1 5 0"/><circle cx="12" cy="19" r=".6"/>',
  'battery-full': '<rect x="3" y="8" width="15" height="8" rx="2"/><path d="M21 11v2M6 11h9v2H6z"/>',
  'file-text': '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 13h6M9 17h6"/>',
  'file-code': '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M10 12l-2 2 2 2M14 12l2 2-2 2"/>',
  'file-check': '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 15l2 2 4-4"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  'folder-open': '<path d="M3 8a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1H3z"/><path d="M3 9h18l-2 9H5z"/>',
  folders: '<path d="M4 7a2 2 0 0 1 2-2h3l2 2h5a2 2 0 0 1 2 2v2"/><path d="M3 10h15l-1.5 9H4z"/>',
  'folder-kanban': '<path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M8 11v4M12 11v6M16 11v3"/>',
  puzzle: '<path d="M10 3h4v3a2 2 0 1 0 4 0V5h3v4h-2a2 2 0 1 1 0 4h2v4h-4v3a2 2 0 1 1-4 0v-3H5v-4h3a2 2 0 1 0 0-4H5V5h5z"/>',
  'messages-square': '<path d="M3 4h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H8l-3 3v-3H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M9 8h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-2v3l-3-3H9a1 1 0 0 1-1-1v-1"/>',
  'message-square': '<path d="M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-5 4V5a1 1 0 0 1 1-1z"/>',
  workflow: '<rect x="3" y="4" width="6" height="6" rx="1.5"/><rect x="15" y="14" width="6" height="6" rx="1.5"/><path d="M9 7h4a2 2 0 0 1 2 2v5M15 17h-4a2 2 0 0 1-2-2V9"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1"/>',
  bell: '<path d="M6 9a6 6 0 0 1 12 0c0 4 1.5 6 1.5 6H4.5S6 13 6 9z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  'layout-dashboard': '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="5" rx="1.5"/><rect x="13" y="10" width="8" height="11" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/>',
  'layout-grid': '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
  'list-todo': '<path d="M4 6h2M4 12h2M4 18h2M9 6h11M9 12h11M9 18h11"/>',
  activity: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  zap: '<path d="M13 2 4 14h6l-1 8 9-12h-6z"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M4 12h16"/>',
  'scan-eye': '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><circle cx="12" cy="12" r="3"/>',
  radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12 18 6"/><circle cx="12" cy="12" r="1"/>',
  'refresh-cw': '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.5 9a6 6 0 0 1 10-2L20 12M4 12l3.5 5a6 6 0 0 0 10-2"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  'square-pen': '<path d="M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  'trash-2': '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  box: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  'building-2': '<path d="M3 21V8l6-3v16M9 21V10l6-3v14M15 21V12l6-3v12M3 21h18M5 11h2M5 14h2M11 13h2M11 16h2M17 15h2M17 18h2"/>',
  eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  download: '<path d="M12 4v11M8 11l4 4 4-4M4 20h16"/>',
  radio: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
  apple: '<path d="M15.5 4c.3 2-1.2 3.8-3 4-.3-1.9 1.2-3.8 3-4z"/><path d="M16.5 8.2c1.8.1 3.4 1.6 4 3.2-1.3.7-2.2 2-2.1 3.6.1 1.6 1.2 2.8 2.6 3.3-.7 2-1.9 4-3.4 4-.8 0-1.4-.4-2.4-.4s-1.7.4-2.5.4c-1.6 0-3-2.1-3.8-4.2-1.6-4.1.4-8.8 3.8-9 .9 0 1.8.4 2.6.4.7 0 1.8-.5 2.8-.4z"/>',
  'external-link': '<path d="M14 4h6v6M20 4l-9 9"/><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/>',
  'graduation-cap': '<path d="m2 9 10-5 10 5-10 5z"/><path d="M6 11v5c0 1.5 2.7 3 6 3s6-1.5 6-3v-5M22 9v6"/>',
  'book-open': '<path d="M12 6c-2-1.5-5-2-8-2v13c3 0 6 .5 8 2 2-1.5 5-2 8-2V4c-3 0-6 .5-8 2z"/><path d="M12 6v13"/>',
  library: '<path d="M4 4h3v16H4zM9 4h3v16H9zM14 4h3v16h-3zM19 5l2 15"/>',
  'pause-circle': '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  'play-circle': '<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/>',
  'shield-check': '<path d="M12 3 5 6v5c0 4 3 7 7 9 4-2 7-5 7-9V6z"/><path d="m9 11 2 2 4-4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2 21a7 7 0 0 1 14 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 4 7"/>',
  inbox: '<path d="M4 4h16l2 9v6H2v-6z"/><path d="M2 13h5l2 3h6l2-3h5"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
  'package-plus': '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9M12 15v3M10.5 16.5h3"/>',
  'panel-left': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>'
};

function normalizeAttrName(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function findTagEnd(source, start) {
  let quote = null;
  let braces = 0;
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '{') {
      braces++;
      continue;
    }
    if (char === '}') {
      if (braces > 0) braces--;
      continue;
    }
    if (char === '>' && braces === 0) return i;
  }
  return -1;
}

function findBraceEnd(source, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseComponentAttributes(body) {
  const attrs = [];
  let index = 0;

  function skip() {
    while (index < body.length && /\s/.test(body[index])) index++;
  }

  while (index < body.length) {
    skip();
    if (index >= body.length) break;
    const name = /^[A-Za-z_][\w:-]*/.exec(body.slice(index));
    if (!name) {
      index++;
      continue;
    }
    const attrName = name[0];
    index += attrName.length;
    skip();

    if (body[index] !== '=') {
      attrs.push({ name: attrName, value: null, expr: false });
      continue;
    }

    index++;
    skip();
    const char = body[index];
    if (char === '"' || char === "'") {
      index++;
      let value = '';
      while (index < body.length) {
        const current = body[index++];
        if (current === '\\') {
          value += body[index++] ?? '';
          continue;
        }
        if (current === char) break;
        value += current;
      }
      attrs.push({ name: attrName, value, expr: false });
      continue;
    }

    if (char === '{') {
      const end = findBraceEnd(body, index);
      if (end < 0) throw new Error('unterminated attribute expression');
      attrs.push({ name: attrName, value: body.slice(index + 1, end).trim(), expr: true });
      index = end + 1;
      continue;
    }

    const start = index;
    while (index < body.length && !/\s/.test(body[index])) index++;
    attrs.push({ name: attrName, value: body.slice(start, index), expr: false });
  }

  return attrs;
}

function parseComponentTag(raw) {
  const match = raw.match(/^<\s*(\/?)\s*([A-Za-z][\w-]*)/);
  if (!match) throw new Error('invalid tag');
  const closing = match[1] === '/';
  const name = match[2].toLowerCase();
  const selfClosing = /\/\s*>$/.test(raw);
  let attrs = [];

  if (!closing) {
    const bodyStart = match[0].length;
    const bodyEnd = raw.length - 1 - (selfClosing ? 1 : 0);
    const body = raw.slice(bodyStart, bodyEnd).replace(/\/\s*$/, '');
    attrs = parseComponentAttributes(body);
  }

  return { name, closing, selfClosing, attrs };
}

function parseComponentNodes(source) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  let index = 0;

  function current() {
    return stack[stack.length - 1];
  }

  function pushChild(node) {
    const parent = current();
    if (parent.type === 'if') {
      if (parent.mode === 'else') parent.elseChildren.push(node);
      else parent.branches[parent.branches.length - 1].children.push(node);
      return;
    }
    parent.children.push(node);
  }

  while (index < source.length) {
    if (source.startsWith('{/each}', index)) {
      if (current().type !== 'each') throw new Error('unexpected each end');
      stack.pop();
      index += '{/each}'.length;
      continue;
    }

    if (source.startsWith('{/if}', index)) {
      if (current().type !== 'if') throw new Error('unexpected if end');
      stack.pop();
      index += '{/if}'.length;
      continue;
    }

    if (source.startsWith('{:else if', index)) {
      const node = current();
      if (node.type !== 'if' || node.mode === 'else') throw new Error('unexpected else-if');
      const end = findBraceEnd(source, index);
      if (end < 0) throw new Error('unterminated else-if');
      const expr = source.slice(index + '{:else if'.length, end).trim();
      if (!expr) throw new Error('invalid else-if');
      node.branches.push({ expr, children: [] });
      index = end + 1;
      continue;
    }

    if (source.startsWith('{:else}', index)) {
      const node = current();
      if (node.type !== 'if' || node.mode === 'else') throw new Error('unexpected else');
      node.mode = 'else';
      index += '{:else}'.length;
      continue;
    }

    if (source.startsWith('{#each', index)) {
      const end = findBraceEnd(source, index);
      if (end < 0) throw new Error('unterminated each');
      const header = source.slice(index + '{#each'.length, end).trim();
      const match = header.match(
        /^(.+?)\s+as\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?$/
      );
      if (!match) throw new Error('invalid each');
      const node = {
        type: 'each',
        expr: match[1].trim(),
        item: match[2],
        indexVar: match[3] ?? null,
        children: []
      };
      pushChild(node);
      stack.push(node);
      index = end + 1;
      continue;
    }

    if (source.startsWith('{#if', index)) {
      const end = findBraceEnd(source, index);
      if (end < 0) throw new Error('unterminated if');
      const expr = source.slice(index + '{#if'.length, end).trim();
      if (!expr) throw new Error('invalid if');
      const node = {
        type: 'if',
        branches: [{ expr, children: [] }],
        elseChildren: [],
        mode: 'if'
      };
      pushChild(node);
      stack.push(node);
      index = end + 1;
      continue;
    }

    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      if (end < 0) throw new Error('unterminated comment');
      index = end + 3;
      continue;
    }

    if (source[index] === '<') {
      const end = findTagEnd(source, index);
      if (end < 0) throw new Error('unterminated tag');
      const tag = parseComponentTag(source.slice(index, end + 1));
      index = end + 1;
      if (tag.closing) {
        const node = current();
        if (node.type !== 'tag' || node.name !== tag.name) throw new Error('unexpected closing tag');
        stack.pop();
        continue;
      }
      const node = { type: 'tag', name: tag.name, attrs: tag.attrs, children: [] };
      pushChild(node);
      if (!tag.selfClosing) stack.push(node);
      continue;
    }

    if (source[index] === '{') {
      const end = findBraceEnd(source, index);
      if (end < 0) throw new Error('unterminated expression');
      const expr = source.slice(index + 1, end).trim();
      if (!expr || expr.startsWith('#') || expr.startsWith('/') || expr.startsWith(':')) {
        throw new Error('invalid expression');
      }
      pushChild({ type: 'expr', expr });
      index = end + 1;
      continue;
    }

    let end = index;
    while (end < source.length && source[end] !== '<' && source[end] !== '{') end++;
    pushChild({ type: 'text', value: source.slice(index, end) });
    index = end;
  }

  if (stack.length !== 1) throw new Error('unclosed tag');
  return root.children;
}

function componentBlockEnd(lines, start, tag, selfClosing) {
  if (selfClosing) return start;
  const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
  for (let i = start; i < lines.length; i++) {
    if (!closeRe.test(lines[i])) continue;
    try {
      parseComponentNodes(lines.slice(start, i + 1).join('\n'));
      return i;
    } catch {
      // A nested block may close first; keep looking for the outer closing tag.
    }
  }
  return rawBlockEnd(lines, start, tag, selfClosing);
}

const MATH_MARKER = Object.freeze({ builtin: 'Math' });
const ARRAY_MARKER = Object.freeze({ builtin: 'Array' });
const OBJECT_MARKER = Object.freeze({ builtin: 'Object' });
const BOOLEAN_MARKER = Object.freeze({ builtin: 'Boolean' });
const STRING_MARKER = Object.freeze({ builtin: 'String' });
const NUMBER_MARKER = Object.freeze({ builtin: 'Number' });
const DATE_MARKER = Object.freeze({ builtin: 'Date' });
const MATH_CONSTANTS = Object.freeze({ PI: Math.PI, E: Math.E });
const MATH_FUNCTIONS = Object.freeze({
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: Math.log,
  exp: Math.exp
});

function evaluateExpression(source, context) {
  const text = String(source);
  if (text.length > EXPRESSION_MAX_LENGTH) throw new Error('expression too long');
  const scope = context ?? {};
  let index = 0;

  function skip() {
    while (index < text.length && /\s/.test(text[index])) index++;
  }

  function parseString(quote) {
    index++;
    let value = '';
    while (index < text.length) {
      const char = text[index++];
      if (char === '\\') {
        const escaped = text[index++];
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
        value += map[escaped] ?? escaped ?? '';
        continue;
      }
      if (char === quote) return value;
      value += char;
    }
    throw new Error('unterminated string');
  }

  function parseTemplate() {
    index++;
    let value = '';
    while (index < text.length) {
      const char = text[index++];
      if (char === '\\') {
        const escaped = text[index++];
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
        value += map[escaped] ?? escaped ?? '';
        continue;
      }
      if (char === '`') return value;
      if (char === '$' && text[index] === '{') {
        index++;
        const inner = parseConditional();
        skip();
        if (text[index] !== '}') throw new Error('expected }');
        index++;
        if (inner === undefined || inner === null) continue;
        if (typeof inner === 'object' || typeof inner === 'function') {
          throw new Error('unrenderable template value');
        }
        value += String(inner);
        continue;
      }
      value += char;
    }
    throw new Error('unterminated template');
  }

  function parseArray() {
    index++;
    const values = [];
    skip();
    if (text[index] === ']') {
      index++;
      return values;
    }
    while (true) {
      skip();
      if (text.startsWith('...', index)) {
        index += 3;
        const spread = parseConditional();
        if (Array.isArray(spread)) values.push(...spread.slice(0, MAX_EACH_ITEMS));
        else if (spread !== undefined && spread !== null) values.push(spread);
      } else {
        values.push(parseConditional());
      }
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === ']') {
        index++;
        return values;
      }
      throw new Error('expected , or ]');
    }
  }

  function parseObject() {
    index++;
    const object = Object.create(null);
    skip();
    if (text[index] === '}') {
      index++;
      return object;
    }
    while (true) {
      skip();
      if (text.startsWith('...', index)) {
        index += 3;
        const spread = parseConditional();
        if (spread && typeof spread === 'object' && !Array.isArray(spread)) {
          for (const [key, value] of Object.entries(spread)) {
            if (FORBIDDEN_IDENTIFIERS.has(key)) throw new Error('forbidden object key');
            object[key] = value;
          }
        }
        skip();
        if (text[index] === ',') {
          index++;
          continue;
        }
        if (text[index] === '}') {
          index++;
          return object;
        }
        throw new Error('expected , or }');
      }

      let key;
      if (text[index] === '"' || text[index] === "'") {
        key = parseString(text[index]);
      } else {
        const identifier = /^[A-Za-z_$][\w$]*/.exec(text.slice(index));
        const numeric = /^\d+/.exec(text.slice(index));
        if (identifier) {
          key = identifier[0];
          index += key.length;
        } else if (numeric) {
          key = numeric[0];
          index += key.length;
        } else {
          throw new Error('invalid object key');
        }
      }
      if (FORBIDDEN_IDENTIFIERS.has(key)) throw new Error('forbidden object key');
      skip();
      if (text[index] !== ':') throw new Error('expected :');
      index++;
      object[key] = parseConditional();
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === '}') {
        index++;
        return object;
      }
      throw new Error('expected , or }');
    }
  }

  function matchingParen(start) {
    let depth = 0;
    let quote = null;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (quote) {
        if (char === '\\') i++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(') depth++;
      else if (char === ')') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function isArrowParen() {
    if (text[index] !== '(') return false;
    const close = matchingParen(index);
    if (close < 0) return false;
    return /^\s*=>/.test(text.slice(close + 1));
  }

  function parseParams() {
    index++;
    const params = [];
    skip();
    if (text[index] === ')') {
      index++;
      return params;
    }
    while (true) {
      skip();
      const identifier = /^[A-Za-z_$][\w$]*/.exec(text.slice(index));
      if (!identifier) throw new Error('invalid parameter');
      if (FORBIDDEN_IDENTIFIERS.has(identifier[0])) throw new Error('forbidden parameter');
      params.push(identifier[0]);
      index += identifier[0].length;
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === ')') {
        index++;
        return params;
      }
      throw new Error('expected , or )');
    }
  }

  function scanExpressionEnd(start) {
    let depth = 0;
    let quote = null;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (quote) {
        if (char === '\\') i++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(' || char === '[' || char === '{') {
        depth++;
        continue;
      }
      if (char === ')' || char === ']' || char === '}') {
        if (depth === 0) return i;
        depth--;
        continue;
      }
      if (depth === 0 && char === ',') return i;
    }
    return text.length;
  }

  function createArrow(params, bodySource, closure) {
    return {
      __arrow: true,
      call(args) {
        const inner = { ...closure };
        params.forEach((param, position) => {
          inner[param] = args[position];
        });
        return evaluateExpression(bodySource, inner);
      }
    };
  }

  function parseArrowBody(params) {
    skip();
    if (!text.startsWith('=>', index)) throw new Error('expected =>');
    index += 2;
    skip();
    const bodyStart = index;
    const bodyEnd = scanExpressionEnd(bodyStart);
    index = bodyEnd;
    return createArrow(params, text.slice(bodyStart, bodyEnd).trim(), scope);
  }

  function parseArguments() {
    index++;
    const args = [];
    skip();
    if (text[index] === ')') {
      index++;
      return args;
    }
    while (true) {
      args.push(parseConditional());
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === ')') {
        index++;
        return args;
      }
      throw new Error('expected , or )');
    }
  }

  function getProperty(value, name) {
    if (value === MATH_MARKER) {
      return Object.hasOwn(MATH_CONSTANTS, name) ? MATH_CONSTANTS[name] : { __method: name };
    }
    if (value === ARRAY_MARKER || value === OBJECT_MARKER || value === DATE_MARKER) {
      return { __method: name };
    }
    return value[name];
  }

  function isCallable(value) {
    return !!value && (value.__arrow === true ||
      value === BOOLEAN_MARKER || value === STRING_MARKER || value === NUMBER_MARKER);
  }

  function invokeCallback(callback, args) {
    if (callback && callback.__arrow === true) return callback.call(args);
    if (callback === BOOLEAN_MARKER) return Boolean(args[0]);
    if (callback === STRING_MARKER) return args[0] === undefined ? '' : String(args[0]);
    if (callback === NUMBER_MARKER) return args[0] === undefined ? 0 : Number(args[0]);
    return undefined;
  }

  function arrayFrom(args) {
    const source = args[0];
    const mapper = args[1];
    let values;
    if (Array.isArray(source)) {
      values = source.slice();
    } else if (typeof source === 'string') {
      values = source.split('');
    } else if (source && typeof source === 'object') {
      const length = Number(source.length);
      if (!Number.isInteger(length) || length < 0 || length > MAX_EACH_ITEMS) return [];
      values = Array.from({ length }, (_, i) => i);
    } else {
      return [];
    }
    if (isCallable(mapper)) {
      return values.map((item, position) => invokeCallback(mapper, [item, position]));
    }
    return values;
  }

  function callArrayMethod(owner, prop, args) {
    const callback = args[0];
    const isCallback = isCallable(callback);
    const invoke = (item, position) => invokeCallback(callback, [item, position]);

    if (prop === 'reduce') {
      if (!isCallback) return undefined;
      let accumulator;
      let start;
      if (args.length > 1) {
        accumulator = args[1];
        start = 0;
      } else {
        if (owner.length === 0) return undefined;
        accumulator = owner[0];
        start = 1;
      }
      for (let i = start; i < owner.length; i++) {
        accumulator = invokeCallback(callback, [accumulator, owner[i], i]);
      }
      return accumulator;
    }

    switch (prop) {
      case 'map':
        return isCallback ? owner.map((item, position) => invoke(item, position)) : [];
      case 'flatMap':
        return isCallback ? owner.flatMap((item, position) => invoke(item, position)) : owner.slice();
      case 'filter':
        return isCallback ? owner.filter((item, position) => Boolean(invoke(item, position))) : [];
      case 'find':
        return isCallback ? owner.find((item, position) => Boolean(invoke(item, position))) : undefined;
      case 'findIndex':
        return isCallback ? owner.findIndex((item, position) => Boolean(invoke(item, position))) : -1;
      case 'some':
        return isCallback ? owner.some((item, position) => Boolean(invoke(item, position))) : false;
      case 'every':
        return isCallback ? owner.every((item, position) => Boolean(invoke(item, position))) : true;
      case 'includes':
        return owner.includes(args[0]);
      case 'indexOf':
        return owner.indexOf(args[0]);
      case 'join':
        return owner.join(args[0] === undefined ? ',' : String(args[0]));
      case 'slice':
        return owner.slice(...args.map(value => Number(value) | 0));
      case 'concat':
        return owner.concat(...args);
      default:
        return undefined;
    }
  }

  function callStringMethod(owner, prop, args) {
    const textArg = position => (args[position] === undefined ? '' : String(args[position]));
    switch (prop) {
      case 'toLowerCase':
        return owner.toLowerCase();
      case 'toUpperCase':
        return owner.toUpperCase();
      case 'trim':
        return owner.trim();
      case 'includes':
        return owner.includes(textArg(0));
      case 'startsWith':
        return owner.startsWith(textArg(0));
      case 'endsWith':
        return owner.endsWith(textArg(0));
      case 'split':
        return owner.split(textArg(0));
      case 'slice':
        return owner.slice(...args.map(value => Number(value) | 0));
      case 'replace':
        return owner.replace(textArg(0), textArg(1));
      case 'repeat': {
        const count = Math.max(0, Math.min(1000, Number(args[0]) | 0));
        return owner.repeat(count);
      }
      case 'padStart':
        return owner.padStart(Math.max(0, Number(args[0]) | 0), textArg(1));
      case 'padEnd':
        return owner.padEnd(Math.max(0, Number(args[0]) | 0), textArg(1));
      default:
        return undefined;
    }
  }

  function createDate(args) {
    if (args.length === 0) return new Date();
    if (args.length > 1) return new Date(...args.slice(0, 7).map(value => asNumber(value) ?? 0));
    const value = args[0];
    if (value instanceof Date) return new Date(value.getTime());
    if (typeof value === 'number') return new Date(value);
    if (typeof value === 'string') return new Date(value.slice(0, 64));
    return new Date(NaN);
  }

  function callProperty(owner, prop, args) {
    if (owner === DATE_MARKER) {
      if (prop === 'UTC') return Date.UTC(...args.map(value => asNumber(value) ?? 0));
      if (prop === 'now') return Date.now();
      return undefined;
    }
    if (owner instanceof Date) {
      switch (prop) {
        case 'toISOString': return owner.toISOString();
        case 'toJSON': return owner.toJSON();
        case 'getTime': return owner.getTime();
        case 'getUTCFullYear': return owner.getUTCFullYear();
        case 'getUTCMonth': return owner.getUTCMonth();
        case 'getUTCDate': return owner.getUTCDate();
        case 'getUTCDay': return owner.getUTCDay();
        case 'getUTCHours': return owner.getUTCHours();
        case 'getUTCMinutes': return owner.getUTCMinutes();
        case 'toLocaleDateString': return owner.toLocaleDateString();
        case 'toLocaleString': return owner.toLocaleString();
        default: return undefined;
      }
    }
    if (owner === MATH_MARKER) {
      const fn = MATH_FUNCTIONS[prop];
      if (!fn) return undefined;
      return fn(...args.map(value => asNumber(value) ?? 0));
    }
    if (owner === ARRAY_MARKER) {
      return prop === 'from' ? arrayFrom(args) : undefined;
    }
    if (owner === OBJECT_MARKER) {
      const target = args[0];
      if (!target || typeof target !== 'object') {
        return prop === 'values' || prop === 'keys' || prop === 'entries' ? [] : undefined;
      }
      if (prop === 'values') return Object.values(target);
      if (prop === 'keys') return Object.keys(target);
      if (prop === 'entries') return Object.entries(target);
      return undefined;
    }
    if (Array.isArray(owner)) return callArrayMethod(owner, prop, args);
    if (typeof owner === 'string') return callStringMethod(owner, prop, args);
    if (typeof owner === 'number') {
      if (prop === 'toFixed') {
        return owner.toFixed(Math.max(0, Math.min(20, Number(args[0]) | 0)));
      }
      if (prop === 'toLocaleString') return owner.toLocaleString();
      return undefined;
    }
    return undefined;
  }

  function readProperty() {
    const property = /^[A-Za-z_$][\w$]*/.exec(text.slice(index));
    if (!property || FORBIDDEN_IDENTIFIERS.has(property[0])) {
      throw new Error('invalid property');
    }
    index += property[0].length;
    return property[0];
  }

  function parsePostfix(value) {
    let owner = null;
    let prop = null;
    while (true) {
      skip();
      if (text[index] === '?' && text[index + 1] === '.') {
        index += 2;
        const name = readProperty();
        owner = value;
        prop = name;
        value = value == null ? undefined : getProperty(value, name);
        continue;
      }
      if (text[index] === '.') {
        index++;
        const name = readProperty();
        owner = value;
        prop = name;
        value = value == null ? undefined : getProperty(value, name);
        continue;
      }
      if (text[index] === '[') {
        index++;
        const key = parseConditional();
        skip();
        if (text[index] !== ']') throw new Error('expected ]');
        index++;
        if (typeof key === 'string' && FORBIDDEN_IDENTIFIERS.has(key)) {
          throw new Error('invalid property');
        }
        value = value == null ? undefined : value[key];
        owner = null;
        prop = null;
        continue;
      }
      if (text[index] === '(') {
        const args = parseArguments();
        if (value && value.__arrow === true) value = value.call(args);
        else if (value === BOOLEAN_MARKER) value = Boolean(args[0]);
        else if (value === STRING_MARKER) value = args[0] === undefined ? '' : String(args[0]);
        else if (value === NUMBER_MARKER) value = args[0] === undefined ? 0 : Number(args[0]);
        else if (value === DATE_MARKER) value = createDate(args);
        else if (owner !== null && prop !== null) value = callProperty(owner, prop, args);
        else throw new Error('unsupported call');
        owner = null;
        prop = null;
        continue;
      }
      break;
    }
    return value;
  }

  function parsePrimary() {
    skip();
    const char = text[index];

    if (char === '(') {
      if (isArrowParen()) return parseArrowBody(parseParams());
      index++;
      const value = parseConditional();
      skip();
      if (text[index] !== ')') throw new Error('expected )');
      index++;
      return value;
    }

    if (char === '[') return parseArray();
    if (char === '{') return parseObject();
    if (char === '"' || char === "'") return parseString(char);
    if (char === '`') return parseTemplate();

    const rest = text.slice(index);
    const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if (number) {
      index += number[0].length;
      return Number(number[0]);
    }

    const identifier = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (identifier) {
      const name = identifier[0];
      if (name === 'true') {
        index += name.length;
        return true;
      }
      if (name === 'false') {
        index += name.length;
        return false;
      }
      if (name === 'null') {
        index += name.length;
        return null;
      }
      if (name === 'undefined') {
        index += name.length;
        return undefined;
      }
      if (FORBIDDEN_IDENTIFIERS.has(name)) throw new Error('forbidden identifier');
      if (name === 'new') {
        index += name.length;
        return parseUnary();
      }
      if (name === 'Date') {
        index += name.length;
        return DATE_MARKER;
      }
      if (name === 'Math') {
        index += name.length;
        return MATH_MARKER;
      }
      if (name === 'Array') {
        index += name.length;
        return ARRAY_MARKER;
      }
      if (name === 'Object') {
        index += name.length;
        return OBJECT_MARKER;
      }
      if (name === 'Boolean') {
        index += name.length;
        return BOOLEAN_MARKER;
      }
      if (name === 'String') {
        index += name.length;
        return STRING_MARKER;
      }
      if (name === 'Number') {
        index += name.length;
        return NUMBER_MARKER;
      }
      index += name.length;
      skip();
      if (text.startsWith('=>', index)) return parseArrowBody([name]);
      if (!Object.hasOwn(scope, name)) throw new Error('unknown identifier');
      return scope[name];
    }

    throw new Error('unexpected token');
  }

  function parseUnary() {
    skip();
    const char = text[index];
    if (char === '-' || char === '+') {
      index++;
      const value = parseUnary();
      return char === '-' ? -value : +value;
    }
    if (char === '!') {
      index++;
      return !parseUnary();
    }
    return parsePostfix(parsePrimary());
  }

  function parseMultiplicative() {
    let value = parseUnary();
    while (true) {
      skip();
      const op = text[index];
      if (op !== '*' && op !== '/' && op !== '%') break;
      index++;
      const right = parseUnary();
      value = op === '*' ? value * right : op === '/' ? value / right : value % right;
    }
    return value;
  }

  function parseAdditive() {
    let value = parseMultiplicative();
    while (true) {
      skip();
      const op = text[index];
      if (op !== '+' && op !== '-') break;
      index++;
      const right = parseMultiplicative();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  }

  function parseComparison() {
    let value = parseAdditive();
    while (true) {
      skip();
      const pair = text.slice(index, index + 2);
      const op = pair === '<=' || pair === '>=' ? pair : (text[index] === '<' || text[index] === '>' ? text[index] : null);
      if (!op) break;
      index += op.length;
      const right = parseAdditive();
      if (op === '<') value = value < right;
      else if (op === '>') value = value > right;
      else if (op === '<=') value = value <= right;
      else value = value >= right;
    }
    return value;
  }

  function parseEquality() {
    let value = parseComparison();
    while (true) {
      skip();
      const triple = text.slice(index, index + 3);
      let op = triple === '===' || triple === '!==' ? triple : null;
      if (!op) {
        const pair = text.slice(index, index + 2);
        op = pair === '==' || pair === '!=' ? pair : null;
      }
      if (!op) break;
      index += op.length;
      const right = parseComparison();
      value = op === '==' || op === '===' ? value === right : value !== right;
    }
    return value;
  }

  function parseLogicalAnd() {
    let value = parseEquality();
    while (true) {
      skip();
      if (!text.startsWith('&&', index)) break;
      index += 2;
      const right = parseEquality();
      value = value && right;
    }
    return value;
  }

  function parseLogicalOr() {
    let value = parseLogicalAnd();
    while (true) {
      skip();
      if (text.startsWith('||', index)) {
        index += 2;
        const right = parseLogicalAnd();
        value = value || right;
        continue;
      }
      if (text.startsWith('??', index)) {
        index += 2;
        const right = parseLogicalAnd();
        value = value ?? right;
        continue;
      }
      break;
    }
    return value;
  }

  function parseConditional() {
    const value = parseLogicalOr();
    skip();
    if (text[index] !== '?' || text[index + 1] === '.' || text[index + 1] === '?') return value;
    index++;
    const truthy = parseConditional();
    skip();
    if (text[index] !== ':') throw new Error('expected :');
    index++;
    const falsy = parseConditional();
    return value ? truthy : falsy;
  }

  const value = parseConditional();
  skip();
  if (index !== text.length) throw new Error('trailing input');
  return value;
}

function interpolateTemplate(value, context) {
  return String(value).replace(/\{([^{}]+)\}/g, (_, expr) => {
    const result = evaluateExpression(expr, context);
    if (result === undefined || result === null || typeof result === 'object') {
      throw new Error('unrenderable expression');
    }
    return String(result);
  });
}

function resolveAttributes(node, context) {
  const attrs = new Map();
  for (const attr of node.attrs) {
    const name = normalizeAttrName(attr.name);
    if (attrs.has(name)) continue;
    let value;
    if (attr.value === null) value = true;
    else if (attr.expr) {
      try {
        value = evaluateExpression(attr.value, context);
      } catch {
        value = undefined;
      }
    } else {
      try {
        value = interpolateTemplate(attr.value, context);
      } catch {
        value = undefined;
      }
    }
    if (value !== undefined) attrs.set(name, value);
  }
  return attrs;
}

function asNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' &&
      /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) {
    const number = Number(value.trim());
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function asOpacity(value) {
  const number = asNumber(value);
  if (number === null) return null;
  return Math.round(Math.max(0, Math.min(1, number)) * 1000) / 1000;
}

function asColor(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (HEX_COLOR_RE.test(text)) return text;
  if (/^(?:none|transparent|currentcolor|context-stroke|context-fill)$/i.test(text)) return text;
  return null;
}

function resolveColor(value, theme) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const color = asColor(text);
  if (color) return color;
  return THEME_TOKENS[theme === 'dark' ? 'dark' : 'light'][text.toLowerCase()] ?? null;
}

function asLength(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return `${value}px`;
  if (typeof value === 'string') {
    const text = value.trim();
    if (CSS_LENGTH_RE.test(text)) return text;
  }
  return null;
}

function asTextAlign(value) {
  const text = String(value ?? '').toLowerCase();
  if (text === 'left' || text === 'center' || text === 'right') return text;
  if (text === 'start') return 'left';
  if (text === 'end') return 'right';
  return null;
}

function svgTextAnchor(value) {
  const text = String(value ?? '').toLowerCase();
  if (text === 'start' || text === 'left') return 'start';
  if (text === 'middle' || text === 'center') return 'middle';
  if (text === 'end' || text === 'right') return 'end';
  return null;
}

function weightValue(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = asNumber(value);
  if (number !== null && number >= 100 && number <= 900) return number;
  return WEIGHT_MAP[String(value).toLowerCase()] ?? fallback;
}

function spacingValue(value) {
  if (value === undefined || value === null) return null;
  const number = asNumber(value);
  if (number !== null) return number >= 0 ? `${number * SPACE_UNIT}px` : null;
  const named = SPACE_NAMED[String(value).toLowerCase()];
  return named ? `${named}px` : null;
}

function paddingValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return spacingValue(value);
  const top = spacingValue(value.top);
  const right = spacingValue(value.right);
  const bottom = spacingValue(value.bottom);
  const left = spacingValue(value.left);
  const horizontal = spacingValue(value.x ?? value.horizontal);
  const vertical = spacingValue(value.y ?? value.vertical);
  const resolved = [top ?? vertical, right ?? horizontal, bottom ?? vertical, left ?? horizontal];
  if (resolved.every(part => part === null)) return null;
  return resolved.map(part => part ?? '0').join(' ');
}

function radiusValue(value) {
  if (value === undefined || value === null) return null;
  const number = asNumber(value);
  if (number !== null) return number >= 0 ? `${number}px` : null;
  return RADIUS_MAP[String(value).toLowerCase()] ?? null;
}

function fontSizeValue(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = asNumber(value);
  if (number !== null && number > 0 && number <= 200) return `${number}px`;
  return FONT_SIZE_MAP[String(value).toLowerCase()] ?? fallback;
}

function iconSize(value) {
  const length = asLength(value);
  if (length) return length;
  const number = asNumber(value);
  if (number !== null && number > 0 && number <= 200) return `${number}px`;
  return FONT_SIZE_MAP[String(value ?? '').toLowerCase()] ?? '20px';
}

function borderStyle(value, theme) {
  if (value === true) return `1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`;
  if (typeof value === 'string') {
    const text = value.trim();
    return /^\d+(?:\.\d+)?px\s+solid\s+(?:#[0-9a-fA-F]{3,8}|[a-z]+)$/i.test(text) ? text : null;
  }
  if (value && typeof value === 'object') {
    const size = asNumber(value.size) ?? 1;
    if (!(size >= 0 && size <= 20)) return null;
    const color = asColor(value.color) ?? resolveColor('border', theme) ?? '#e2e8f0';
    return `${size}px solid ${color}`;
  }
  return null;
}

function styleString(styles) {
  return escapeHtml(styles.filter(Boolean).join(';'));
}

function expressionText(node, context) {
  const value = evaluateExpression(node.expr, context);
  if (value === undefined || value === null ||
      typeof value === 'object' || typeof value === 'function') {
    throw new Error('unrenderable expression');
  }
  return String(value);
}

function renderPlainText(node, context) {
  let text = '';
  for (const child of node.children) {
    if (child.type === 'text') text += child.value;
    else if (child.type === 'expr') text += expressionText(child, context);
    else throw new Error('unexpected nested element');
  }
  return escapeHtml(text.trim());
}

function renderInlineContent(node, context) {
  if (!node.children.some(child => child.type === 'tag')) {
    let source = '';
    for (const child of node.children) {
      if (child.type === 'text') source += child.value;
      else if (child.type === 'expr') source += expressionText(child, context);
      else throw new Error('unexpected nested element');
    }
    return renderInline(escapeHtml(source.trim()));
  }

  // Mixed content keeps each text run independently formatted; spans carry their own colour.
  let html = '';
  for (const child of node.children) {
    if (child.type === 'text') html += renderInline(escapeHtml(child.value));
    else if (child.type === 'expr') html += renderInline(escapeHtml(expressionText(child, context)));
    else if (child.type === 'tag' && child.name === 'text') html += renderInlineSpan(child, context);
    else throw new Error('unexpected nested element');
  }
  return html.trim();
}

function renderInlineSpan(node, context) {
  const attrs = resolveAttributes(node, context);
  const styles = [];
  const color = resolveColor(attrs.get('color'), context.theme ?? 'light');
  if (color) styles.push(`color:${color}`);
  const size = fontSizeValue(attrs.get('size'), null);
  if (size) styles.push(`font-size:${size}`);
  const weight = weightValue(attrs.get('weight'), null);
  if (weight !== null) styles.push(`font-weight:${weight}`);
  const content = renderInlineContent(node, context);
  return `<span${styles.length ? ` style="${styleString(styles)}"` : ''}>${content}</span>`;
}

function renderEach(node, context, renderChildren) {
  const value = evaluateExpression(node.expr, context);
  if (!Array.isArray(value)) throw new Error('each expects an array');
  if (value.length > MAX_EACH_ITEMS) throw new Error('each is too large');
  return value.map((item, index) => {
    const scope = { ...context, [node.item]: item };
    if (node.indexVar) scope[node.indexVar] = index;
    return renderChildren(node.children, scope);
  }).join('');
}

function renderIf(node, context, renderChildren) {
  for (const branch of node.branches) {
    if (evaluateExpression(branch.expr, context)) {
      return renderChildren(branch.children, context);
    }
  }
  return renderChildren(node.elseChildren, context);
}

function renderCardChildren(children, context) {
  let html = '';
  let inline = '';
  const flush = () => {
    const text = inline.trim();
    if (text) html += `<div class="rich-card-text">${renderInline(escapeHtml(text))}</div>`;
    inline = '';
  };

  for (const child of children) {
    if (child.type === 'text') {
      inline += child.value;
      continue;
    }
    if (child.type === 'expr') {
      inline += expressionText(child, context);
      continue;
    }
    flush();
    if (child.type === 'each') html += renderEach(child, context, renderCardChildren);
    else if (child.type === 'if') html += renderIf(child, context, renderCardChildren);
    else html += renderCardElement(child, context);
  }
  flush();
  return html;
}

function applyContainerPaint(styles, attrs, theme) {
  const background = resolveColor(attrs.get('background') ?? attrs.get('bg'), theme);
  if (background) styles.push(`background-color:${background}`);
  const color = resolveColor(attrs.get('color'), theme) ?? (theme === 'dark' ? THEME_TOKENS.dark.text : null);
  if (color) styles.push(`color:${color}`);
  const radius = radiusValue(attrs.get('radius'));
  if (radius) styles.push(`border-radius:${radius}`);
  const padding = paddingValue(attrs.get('padding'));
  if (padding) styles.push(`padding:${padding}`);
  const gap = spacingValue(attrs.get('gap'));
  if (gap) styles.push(`gap:${gap}`);
  const border = borderStyle(attrs.get('border'), theme);
  if (border) styles.push(`border:${border}`);
  const textAlign = asTextAlign(attrs.get('text-align'));
  if (textAlign) styles.push(`text-align:${textAlign}`);
}

function renderCardContainer(node, context, root) {
  const attrs = resolveAttributes(node, context);
  const theme = String(attrs.get('theme') ?? context.theme ?? 'light').toLowerCase() === 'dark'
    ? 'dark'
    : 'light';
  const scope = { ...context, theme };
  const isRow = node.name === 'row';
  const alignItems = {
    start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch'
  }[String(attrs.get('align') ?? '').toLowerCase()] ?? (isRow ? 'center' : 'stretch');
  const justifyContent = {
    start: 'flex-start', center: 'center', end: 'flex-end',
    between: 'space-between', around: 'space-around'
  }[String(attrs.get('justify') ?? '').toLowerCase()] ?? 'flex-start';

  const styles = [
    'display:flex',
    `flex-direction:${isRow ? 'row' : 'column'}`,
    `align-items:${alignItems}`,
    `justify-content:${justifyContent}`,
    'box-sizing:border-box',
    'min-width:0'
  ];
  applyContainerPaint(styles, attrs, theme);
  if (isRow && attrs.get('gap') === undefined) styles.push('gap:8px');

  const size = asLength(attrs.get('size'));
  if (size) styles.push(`width:${size}`, `height:${size}`, 'flex:0 0 auto');
  for (const dimension of ['width', 'height', 'min-width', 'min-height', 'max-width', 'max-height']) {
    const length = asLength(attrs.get(dimension));
    if (length) styles.push(`${dimension}:${length}`);
  }
  if (attrs.get('clip') === true) styles.push('overflow:hidden');
  const flex = asNumber(attrs.get('flex'));
  if (flex !== null && flex >= 0 && flex <= 20) styles.push(`flex:${flex}`);
  const wrap = attrs.get('wrap');
  if (isRow && (wrap === true || String(wrap).toLowerCase() === 'wrap')) {
    styles.push('flex-wrap:wrap');
  }
  const span = Math.round(asNumber(attrs.get('span')) ?? 0);
  if (node.name === 'grid-item' && span > 1) {
    styles.push(`grid-column:span ${Math.min(6, span)}`);
  }

  const direction = isRow ? 'row' : 'column';
  const children = renderCardChildren(node.children, { ...scope, direction });
  const cls = root ? 'rich-card' : 'rich-box';
  return `<div class="${cls}" style="${styleString(styles)}">${children}</div>`;
}

function renderCardGrid(node, context, root) {
  const attrs = resolveAttributes(node, context);
  const theme = String(attrs.get('theme') ?? context.theme ?? 'light').toLowerCase() === 'dark'
    ? 'dark'
    : 'light';
  const scope = { ...context, theme };
  const columns = Math.max(1, Math.min(6, Math.round(asNumber(attrs.get('columns')) ?? 1)));
  const gap = spacingValue(attrs.get('gap')) ?? '8px';
  const styles = [
    'display:grid',
    `grid-template-columns:repeat(${columns},minmax(0,1fr))`,
    `gap:${gap}`,
    'box-sizing:border-box',
    'align-items:stretch',
    'width:100%',
    'min-width:0'
  ];
  applyContainerPaint(styles, attrs, theme);

  const children = renderCardChildren(node.children, scope);
  const cls = root ? 'rich-card' : 'rich-card-grid';
  return `<div class="${cls}" style="${styleString(styles)}">${children}</div>`;
}

function renderCardText(node, context) {
  const attrs = resolveAttributes(node, context);
  const isTitle = node.name === 'title';
  const styles = [`font-size:${fontSizeValue(attrs.get('size'), isTitle ? '18px' : '14px')}`];
  const color = resolveColor(attrs.get('color'), context.theme ?? 'light');
  if (color) styles.push(`color:${color}`);
  const textAlign = asTextAlign(attrs.get('text-align'));
  if (textAlign) styles.push(`text-align:${textAlign}`);
  styles.push(`font-weight:${weightValue(attrs.get('weight'), isTitle ? 600 : 400)}`);
  if (attrs.get('tabular-nums') === true) styles.push('font-variant-numeric:tabular-nums');
  const content = renderInlineContent(node, context);
  return `<div class="rich-card-${isTitle ? 'title' : 'text'}" style="${styleString(styles)}">${content}</div>`;
}

function renderCardCaption(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = context.theme ?? 'light';
  const styles = [
    `font-size:${fontSizeValue(attrs.get('size'), '12px')}`,
    `color:${resolveColor(attrs.get('color'), theme) ?? resolveColor('muted', theme) ?? '#64748b'}`,
    `font-weight:${weightValue(attrs.get('weight'), 400)}`
  ];
  const textAlign = asTextAlign(attrs.get('text-align'));
  if (textAlign) styles.push(`text-align:${textAlign}`);
  return `<div class="rich-card-caption" style="${styleString(styles)}">${renderInlineContent(node, context)}</div>`;
}

function renderCardSpacer(node, context) {
  const attrs = resolveAttributes(node, context);
  const minSize = spacingValue(attrs.get('min-size') ?? attrs.get('size')) ?? '4px';
  const flex = 'flex:1 1 0';
  if (context.direction === 'row') {
    return `<div class="rich-card-spacer" style="${flex};width:0;min-width:${minSize}"></div>`;
  }
  return `<div class="rich-card-spacer" style="${flex};height:0;min-height:${minSize}"></div>`;
}

function renderCardDivider(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = context.theme ?? 'light';
  const color = resolveColor(attrs.get('color'), theme) ?? resolveColor('border', theme) ?? '#e2e8f0';
  return `<div class="rich-card-divider" style="border-top:1px solid ${color}"></div>`;
}

function renderCardIcon(node, context) {
  const attrs = resolveAttributes(node, context);
  const name = String(attrs.get('name') ?? '').toLowerCase();
  const paths = ICON_PATHS[name] ?? ICON_PATHS.dot;
  const size = iconSize(attrs.get('size'));
  const color = resolveColor(attrs.get('color'), context.theme ?? 'light') ?? 'currentColor';
  return `<svg class="rich-card-icon" viewBox="0 0 24 24" ` +
    `style="width:${size};height:${size};color:${color}" fill="none" stroke="currentColor" ` +
    `stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `${paths}</svg>`;
}

function displayText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function tintColor(color) {
  if (/^#[0-9a-f]{6}$/i.test(color)) return `${color}1f`;
  return 'rgba(127,127,127,0.14)';
}

function normalizeOptions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(option => option && typeof option === 'object')
    .slice(0, MAX_EACH_ITEMS)
    .map(option => ({
      label: option.label ?? option.value,
      value: option.value ?? option.label
    }))
    .filter(option => option.label !== undefined || option.value !== undefined);
}

function cardTheme(context) {
  return context.theme === 'dark' ? 'dark' : 'light';
}

function renderCardLabel(node, context) {
  return `<div class="rich-card-label">${renderInlineContent(node, context)}</div>`;
}

function renderCardTable(node, context) {
  const children = renderCardChildren(node.children, { ...context, direction: 'column' });
  return `<table class="rich-card-table">${children}</table>`;
}

function renderCardTableRow(node, context) {
  const children = renderCardChildren(node.children, { ...context, direction: 'row' });
  return `<tr class="rich-card-table-row">${children}</tr>`;
}

function renderCardTableCell(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const styles = [
    'padding:8px 10px',
    'vertical-align:middle',
    'text-align:left',
    `border-bottom:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`
  ];
  const align = asTextAlign(attrs.get('text-align') ?? attrs.get('align'));
  if (align) styles.push(`text-align:${align}`);
  const children = renderCardChildren(node.children, { ...context, theme, direction: 'column' });
  return `<td class="rich-card-table-cell" style="${styleString(styles)}">${children}</td>`;
}

function renderCardDatePicker(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const raw = attrs.get('value');
  const muted = raw === undefined || raw === null || raw === '';
  const text = muted ? 'YYYY-MM-DD' : displayText(raw);
  const styles = [
    'display:inline-flex',
    'align-items:center',
    'gap:6px',
    `border:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`,
    `background-color:${resolveColor('background', theme) ?? '#ffffff'}`,
    `color:${muted ? (resolveColor('muted', theme) ?? '#64748b') : (resolveColor('text', theme) ?? '#1e293b')}`,
    'border-radius:8px',
    'padding:8px 10px',
    'font-size:13px',
    'min-height:18px',
    'box-sizing:border-box'
  ];
  return `<span class="rich-card-date-picker${muted ? ' is-placeholder' : ''}" ` +
    `style="${styleString(styles)}">${escapeHtml(text)}</span>`;
}

function renderCardBadge(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const tone = resolveColor(attrs.get('color'), theme) ??
    resolveColor('primary', theme) ?? '#16867e';
  const styles = [`background-color:${tintColor(tone)}`, `color:${tone}`];
  return `<span class="rich-card-badge" style="${styleString(styles)}">` +
    `${renderInlineContent(node, context)}</span>`;
}

function renderCardButton(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const variant = String(attrs.get('variant') ?? 'solid').toLowerCase();
  const size = String(attrs.get('size') ?? 'md').toLowerCase();
  const tone = resolveColor(attrs.get('color'), theme) ??
    resolveColor('primary', theme) ?? '#16867e';
  const muted = resolveColor('secondary', theme) ?? '#64748b';
  const border = resolveColor('border', theme) ?? '#e2e8f0';
  const styles = [
    'display:inline-flex',
    'align-items:center',
    'justify-content:center',
    'gap:6px',
    'box-sizing:border-box',
    'border-radius:10px',
    'font-weight:600'
  ];

  if (variant === 'outline') {
    styles.push('background-color:transparent', `border:1px solid ${border}`, `color:${tone}`);
  } else if (variant === 'ghost') {
    styles.push('background-color:transparent', 'border:1px solid transparent', `color:${muted}`);
  } else {
    styles.push(`background-color:${tone}`, 'border:1px solid transparent', 'color:#ffffff');
  }

  if (size === 'sm') styles.push('font-size:12px', 'padding:6px 10px');
  else if (size === 'lg') styles.push('font-size:15px', 'padding:10px 18px');
  else styles.push('font-size:13px', 'padding:8px 14px');

  const block = attrs.get('block') === true || attrs.get('full-width') === true;
  if (block) styles.push('width:100%');
  if (attrs.get('disabled') === true) styles.push('opacity:0.55');

  const cls = block ? 'rich-card-button is-block' : 'rich-card-button';
  return `<div class="${cls}" style="${styleString(styles)}">` +
    `${renderCardChildren(node.children, context)}</div>`;
}

function renderCardCheckbox(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const checked = attrs.get('checked') === true;
  const strike = attrs.get('line-through') === true;
  const tone = resolveColor('primary', theme) ?? '#16867e';
  const border = resolveColor('border', theme) ?? '#cbd5e1';
  const boxStyle = checked
    ? `background-color:${tone};border-color:${tone};color:#ffffff`
    : `background-color:transparent;border-color:${border};color:transparent`;
  return `<div class="rich-card-checkbox">` +
    `<span class="rich-card-checkbox-box${checked ? ' is-checked' : ''}" ` +
    `style="${boxStyle}">✓</span>` +
    `<div class="rich-card-checkbox-content${strike ? ' is-struck' : ''}">` +
    `${renderCardChildren(node.children, context)}</div></div>`;
}

function renderCardInput(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const raw = attrs.get('value');
  const muted = raw === undefined || raw === null || raw === '';
  const text = muted ? displayText(attrs.get('placeholder')) : displayText(raw);
  const styles = [
    `border:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`,
    `background-color:${resolveColor('background', theme) ?? '#ffffff'}`,
    `color:${muted ? (resolveColor('muted', theme) ?? '#64748b') : (resolveColor('text', theme) ?? '#1e293b')}`,
    'border-radius:8px',
    'padding:8px 10px',
    'font-size:13px',
    'min-height:18px',
    'box-sizing:border-box'
  ];
  return `<div class="rich-card-input${muted ? ' is-placeholder' : ''}" ` +
    `style="${styleString(styles)}">${escapeHtml(text)}</div>`;
}

function renderCardTextarea(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const raw = attrs.get('value');
  const muted = raw === undefined || raw === null || raw === '';
  const text = muted ? displayText(attrs.get('placeholder')) : displayText(raw);
  const styles = [
    `border:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`,
    `background-color:${resolveColor('background', theme) ?? '#ffffff'}`,
    `color:${muted ? (resolveColor('muted', theme) ?? '#64748b') : (resolveColor('text', theme) ?? '#1e293b')}`,
    'border-radius:8px',
    'padding:8px 10px',
    'font-size:13px',
    'box-sizing:border-box',
    'white-space:pre-wrap'
  ];
  return `<div class="rich-card-textarea${muted ? ' is-placeholder' : ''}" ` +
    `style="${styleString(styles)}">${escapeHtml(text)}</div>`;
}

function renderCardSelect(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const value = displayText(attrs.get('value'));
  const options = normalizeOptions(attrs.get('options'));
  const selected = options.find(option => String(option.value) === value);
  const label = selected ? displayText(selected.label) : value;
  const styles = [
    `border:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`,
    `background-color:${resolveColor('background', theme) ?? '#ffffff'}`,
    `color:${resolveColor('text', theme) ?? '#1e293b'}`,
    'border-radius:8px',
    'padding:8px 10px',
    'font-size:13px',
    'box-sizing:border-box'
  ];
  return `<div class="rich-card-select" style="${styleString(styles)}">` +
    `<span class="rich-card-select-value">${escapeHtml(label)}</span>` +
    `<span class="rich-card-select-arrow">▾</span></div>`;
}

function renderCardSlider(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const tone = resolveColor('primary', theme) ?? '#16867e';
  const track = resolveColor('border', theme) ?? '#e2e8f0';
  const min = asNumber(attrs.get('min')) ?? 0;
  const requestedMax = asNumber(attrs.get('max')) ?? 100;
  const max = requestedMax > min ? requestedMax : min + 1;
  const value = asNumber(attrs.get('value')) ?? min;
  const percent = Math.round(Math.max(0, Math.min(1, (value - min) / (max - min))) * 100);
  return `<div class="rich-card-slider">` +
    `<div class="rich-card-slider-track" style="background-color:${track}">` +
    `<div class="rich-card-slider-fill" style="width:${percent}%;background-color:${tone}"></div></div>` +
    `<span class="rich-card-slider-knob" style="left:${percent}%;border-color:${tone}"></span>` +
    `</div>`;
}

function renderCardRadioGroup(node, context) {
  const attrs = resolveAttributes(node, context);
  const direction = String(attrs.get('direction') ?? 'col').toLowerCase();
  const scope = { ...context, __radioValue: attrs.get('value') };
  const styles = [
    'display:flex',
    `flex-direction:${direction === 'row' ? 'row' : 'column'}`,
    'gap:8px'
  ];
  return `<div class="rich-card-radio-group" style="${styleString(styles)}">` +
    `${renderCardChildren(node.children, scope)}</div>`;
}

function renderCardRadio(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const value = attrs.get('value');
  const active = attrs.get('checked') === true ||
    (context.__radioValue !== undefined && String(value) === String(context.__radioValue));
  const tone = resolveColor('primary', theme) ?? '#16867e';
  const border = resolveColor('border', theme) ?? '#cbd5e1';
  const dotStyle = active
    ? `border-color:${tone};background-color:${tone};box-shadow:inset 0 0 0 3px ${resolveColor('background', theme) ?? '#ffffff'}`
    : `border-color:${border};background-color:transparent`;
  return `<div class="rich-card-radio${active ? ' is-active' : ''}">` +
    `<span class="rich-card-radio-dot" style="${dotStyle}"></span>` +
    `<div class="rich-card-radio-content">${renderCardChildren(node.children, context)}</div></div>`;
}

function renderCardSegmentedControl(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const value = displayText(attrs.get('value'));
  const options = normalizeOptions(attrs.get('options'));
  const tone = resolveColor('primary', theme) ?? '#16867e';
  const muted = resolveColor('muted', theme) ?? '#64748b';
  const border = resolveColor('border', theme) ?? '#e2e8f0';

  if (options.length === 0) {
    return `<div class="rich-card-segmented">${renderCardChildren(node.children, context)}</div>`;
  }

  const segments = options.map(option => {
    const active = String(option.value) === value;
    const styles = active
      ? [`background-color:${tone}`, 'color:#ffffff']
      : ['background-color:transparent', `color:${muted}`];
    return `<span class="rich-card-segment${active ? ' is-active' : ''}" ` +
      `style="${styleString(styles)}">${escapeHtml(displayText(option.label))}</span>`;
  }).join('');

  return `<div class="rich-card-segmented" ` +
    `style="border:1px solid ${border};background-color:${resolveColor('surface-secondary', theme) ?? '#eef2f6'}">` +
    `${segments}</div>`;
}

function renderCardPressable(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const styles = [
    'display:flex',
    'flex-direction:column',
    'box-sizing:border-box',
    'min-width:0'
  ];
  applyContainerPaint(styles, attrs, theme);
  return `<div class="rich-card-pressable" style="${styleString(styles)}">` +
    `${renderCardChildren(node.children, { ...context, theme })}</div>`;
}

function renderCardList(node, context) {
  const attrs = resolveAttributes(node, context);
  const theme = cardTheme(context);
  const marker = String(attrs.get('marker') ?? 'dot').toLowerCase();
  const connector = String(attrs.get('connector') ?? '').toLowerCase();
  const styles = ['display:flex', 'flex-direction:column', `gap:${spacingValue(attrs.get('gap')) ?? '8px'}`];
  if (connector === 'solid') {
    styles.push(`border-left:1px solid ${resolveColor('border', theme) ?? '#e2e8f0'}`, 'padding-left:12px');
  }

  let html = '';
  let index = 0;
  for (const child of node.children) {
    if (child.type === 'tag' && child.name === 'list-item') {
      html += renderCardListItem(child, { ...context, theme, __listMarker: marker, __listIndex: index });
      index++;
    } else if (!(child.type === 'text' && !child.value.trim())) {
      html += renderCardChildren([child], { ...context, theme });
    }
  }

  return `<div class="rich-card-list" style="${styleString(styles)}">${html}</div>`;
}

function renderCardListItem(node, context) {
  const theme = cardTheme(context);
  const marker = context.__listMarker ?? 'dot';
  const index = context.__listIndex ?? 0;
  const tone = resolveColor('primary', theme) ?? '#16867e';
  const muted = resolveColor('muted', theme) ?? '#64748b';
  const markerStyle = marker === 'number'
    ? `color:${muted};font-size:12px;font-weight:600;min-width:16px;text-align:right`
    : `color:${tone};font-size:16px;line-height:1.2;min-width:16px;text-align:center`;
  const markerText = marker === 'number' ? String(index + 1) : '•';
  return `<div class="rich-card-list-item">` +
    `<span class="rich-card-list-marker" style="${markerStyle}">${markerText}</span>` +
    `<div class="rich-card-list-content">${renderCardChildren(node.children, context)}</div></div>`;
}


function svgWidgetClassAttr(attrs) {
  const raw = attrs.get('class');
  if (typeof raw !== 'string') return '';
  const kept = raw.split(/\s+/).filter(name =>
    SVG_WIDGET_CLASSES.has(name) ||
    (name.startsWith('c-') && SVG_WIDGET_RAMPS.has(name.slice(2)))
  );
  return kept.length ? ` class="${kept.join(' ')}"` : '';
}

function svgMarkerAttrs(attrs) {
  let out = '';
  for (const name of ['marker-start', 'marker-mid', 'marker-end']) {
    const value = attrs.get(name);
    if (typeof value !== 'string') continue;
    const match = SVG_MARKER_REF_RE.exec(value.trim());
    if (match) out += ` ${name}="url(#${escapeHtml(match[1])})"`;
  }
  return out;
}

function svgPaintAttrs(attrs) {
  const parts = [];
  const fill = asColor(attrs.get('fill'));
  if (fill) parts.push(`fill="${fill}"`);
  const stroke = asColor(attrs.get('stroke'));
  if (stroke) parts.push(`stroke="${stroke}"`);
  for (const name of ['opacity', 'fill-opacity', 'stroke-opacity']) {
    const opacity = asOpacity(attrs.get(name));
    if (opacity !== null) parts.push(`${name}="${opacity}"`);
  }
  const strokeWidth = asNumber(attrs.get('stroke-width'));
  if (strokeWidth !== null && strokeWidth >= 0) parts.push(`stroke-width="${strokeWidth}"`);
  const dashArray = attrs.get('stroke-dasharray');
  if (typeof dashArray === 'string' && DASH_ARRAY_RE.test(dashArray.trim())) {
    parts.push(`stroke-dasharray="${escapeHtml(dashArray.trim())}"`);
  }
  const dashOffset = asNumber(attrs.get('stroke-dashoffset'));
  if (dashOffset !== null) parts.push(`stroke-dashoffset="${dashOffset}"`);
  const linecap = String(attrs.get('stroke-linecap') ?? '').toLowerCase();
  if (linecap === 'butt' || linecap === 'round' || linecap === 'square') {
    parts.push(`stroke-linecap="${linecap}"`);
  }
  const linejoin = String(attrs.get('stroke-linejoin') ?? '').toLowerCase();
  if (linejoin === 'miter' || linejoin === 'round' || linejoin === 'bevel') {
    parts.push(`stroke-linejoin="${linejoin}"`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function svgTextElement(node, attrs, context, inheritedFontSize = null) {
  const x = asNumber(attrs.get('x'));
  const y = asNumber(attrs.get('y'));
  if (x === null || y === null) throw new Error('invalid svg text');
  const parts = [`x="${x}"`, `y="${y}"`];
  const widgetClass = svgWidgetClassAttr(attrs);
  if (widgetClass) parts.push(widgetClass.trim());
  const fill = asColor(attrs.get('fill'));
  if (fill) parts.push(`fill="${fill}"`);
  const fontSize = fontSizeValue(
    attrs.get('size') ?? attrs.get('font-size'),
    inheritedFontSize ?? '14px'
  );
  parts.push(`font-size="${fontSize}"`);
  const weight = weightValue(attrs.get('font-weight') ?? attrs.get('weight'), null);
  if (weight !== null) parts.push(`font-weight="${weight}"`);
  const anchor = svgTextAnchor(attrs.get('text-anchor') ?? attrs.get('text-align'));
  if (anchor) parts.push(`text-anchor="${anchor}"`);
  const baseline = String(attrs.get('dominant-baseline') ?? '').toLowerCase();
  if (DOMINANT_BASELINES.has(baseline)) parts.push(`dominant-baseline="${baseline}"`);
  return `<text ${parts.join(' ')}>${renderPlainText(node, context)}</text>`;
}

function renderSvgElement(node, context, inheritedFontSize = null) {
  const attrs = resolveAttributes(node, context);
  const name = node.name;

  if (name === 'g') {
    const fontSize = fontSizeValue(
      attrs.get('size') ?? attrs.get('font-size'),
      inheritedFontSize
    );
    const sizeAttr = fontSize ? ` font-size="${fontSize}"` : '';
    const children = renderSvgChildren(node.children, context, fontSize);
    return `<g${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}${sizeAttr}>${children}</g>`;
  }

  if (name === 'title') {
    return `<title>${renderPlainText(node, context)}</title>`;
  }

  if (name === 'desc') {
    return `<desc>${renderPlainText(node, context)}</desc>`;
  }

  if (name === 'defs') {
    return `<defs>${renderSvgChildren(node.children, context, inheritedFontSize)}</defs>`;
  }

  if (name === 'marker') {
    const id = attrs.get('id');
    if (typeof id !== 'string' || !SVG_ID_RE.test(id)) throw new Error('invalid marker id');
    const parts = [`id="${id}"`];
    const viewBox = attrs.get('view-box');
    if (typeof viewBox === 'string' && VIEWBOX_RE.test(viewBox.trim())) {
      parts.push(`viewBox="${viewBox.trim()}"`);
    }
    const numeric = { 'ref-x': 'refX', 'ref-y': 'refY', 'marker-width': 'markerWidth', 'marker-height': 'markerHeight' };
    for (const [attr, svgName] of Object.entries(numeric)) {
      const value = asNumber(attrs.get(attr));
      if (value !== null && value >= 0) parts.push(`${svgName}="${value}"`);
    }
    const orient = attrs.get('orient');
    if (typeof orient === 'string' && SVG_ORIENT_RE.test(orient.trim())) {
      parts.push(`orient="${orient.trim()}"`);
    }
    const children = renderSvgChildren(node.children, context, inheritedFontSize);
    return `<marker ${parts.join(' ')}>${children}</marker>`;
  }

  if (name === 'circle') {
    const cx = asNumber(attrs.get('cx'));
    const cy = asNumber(attrs.get('cy'));
    const r = asNumber(attrs.get('r'));
    if (cx === null || cy === null || r === null || r < 0) throw new Error('invalid circle');
    return `<circle cx="${cx}" cy="${cy}" r="${r}"${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'ellipse') {
    const cx = asNumber(attrs.get('cx'));
    const cy = asNumber(attrs.get('cy'));
    const rx = asNumber(attrs.get('rx'));
    const ry = asNumber(attrs.get('ry'));
    if (cx === null || cy === null || rx === null || ry === null || rx < 0 || ry < 0) {
      throw new Error('invalid ellipse');
    }
    return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'rect') {
    const x = asNumber(attrs.get('x')) ?? 0;
    const y = asNumber(attrs.get('y')) ?? 0;
    const width = asNumber(attrs.get('width'));
    const height = asNumber(attrs.get('height'));
    if (width === null || height === null || width < 0 || height < 0) {
      throw new Error('invalid rect');
    }
    const radius = asNumber(attrs.get('rx'));
    const radiusY = asNumber(attrs.get('ry'));
    const rounded = radius !== null && radius >= 0
      ? ` rx="${radius}"${radiusY !== null && radiusY >= 0 ? ` ry="${radiusY}"` : ''}`
      : '';
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}"${rounded}${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'line') {
    const x1 = asNumber(attrs.get('x1'));
    const y1 = asNumber(attrs.get('y1'));
    const x2 = asNumber(attrs.get('x2'));
    const y2 = asNumber(attrs.get('y2'));
    if (x1 === null || y1 === null || x2 === null || y2 === null) throw new Error('invalid line');
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}${svgMarkerAttrs(attrs)}/>`;
  }

  if (name === 'polyline' || name === 'polygon') {
    const points = typeof attrs.get('points') === 'string' ? attrs.get('points').trim() : '';
    if (!POINTS_RE.test(points)) throw new Error('invalid points');
    return `<${name} points="${escapeHtml(points)}"${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}${svgMarkerAttrs(attrs)}/>`;
  }

  if (name === 'path') {
    const data = typeof attrs.get('d') === 'string' ? attrs.get('d').trim() : '';
    if (!data || !PATH_DATA_RE.test(data)) throw new Error('invalid path');
    return `<path d="${escapeHtml(data)}"${svgWidgetClassAttr(attrs)}${svgPaintAttrs(attrs)}${svgMarkerAttrs(attrs)}/>`;
  }

  if (name === 'text') {
    return svgTextElement(node, attrs, context, inheritedFontSize);
  }

  throw new Error(`unsupported svg element: ${name}`);
}

function renderSvgChildren(children, context, inheritedFontSize = null) {
  let html = '';
  for (const child of children) {
    if (child.type === 'text') {
      if (child.value.trim()) throw new Error('unexpected text inside svg');
      continue;
    }
    if (child.type === 'expr') throw new Error('unexpected expression inside svg');
    if (child.type === 'each') {
      html += renderEach(child, context, (items, scope) => renderSvgChildren(items, scope, inheritedFontSize));
      continue;
    }
    if (child.type === 'if') {
      html += renderIf(child, context, (items, scope) => renderSvgChildren(items, scope, inheritedFontSize));
      continue;
    }
    html += renderSvgElement(child, context, inheritedFontSize);
  }
  return html;
}

function renderCardSvg(node, context) {
  const attrs = resolveAttributes(node, context);
  const viewBox = typeof attrs.get('view-box') === 'string'
    ? attrs.get('view-box').trim()
    : '0 0 100 100';
  if (!VIEWBOX_RE.test(viewBox)) throw new Error('invalid viewBox');
  const width = asLength(attrs.get('size')) ?? asLength(attrs.get('width')) ?? '100%';
  const height = asLength(attrs.get('height'));
  const sizing = height ? `width:${width};height:${height}` : `width:${width};height:auto`;
  const children = renderSvgChildren(node.children, context);
  return `<svg class="rich-card-svg" viewBox="${escapeHtml(viewBox)}" ` +
    `style="${sizing}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${children}</svg>`;
}

function renderCardElement(node, context, root = false) {
  let html;

  if (node.name === 'grid') html = renderCardGrid(node, context, root);
  else if (node.name === 'box' || node.name === 'card' || node.name === 'row' ||
      node.name === 'column' || node.name === 'grid-item') {
    html = renderCardContainer(node, context, root);
  } else if (node.name === 'title' || node.name === 'text') html = renderCardText(node, context);
  else if (node.name === 'caption') html = renderCardCaption(node, context);
  else if (node.name === 'spacer') html = renderCardSpacer(node, context);
  else if (node.name === 'divider') html = renderCardDivider(node, context);
  else if (node.name === 'icon') html = renderCardIcon(node, context);
  else if (node.name === 'svg') html = renderCardSvg(node, context);
  else if (node.name === 'button') html = renderCardButton(node, context);
  else if (node.name === 'checkbox') html = renderCardCheckbox(node, context);
  else if (node.name === 'label') html = renderCardLabel(node, context);
  else if (node.name === 'input') html = renderCardInput(node, context);
  else if (node.name === 'select') html = renderCardSelect(node, context);
  else if (node.name === 'slider') html = renderCardSlider(node, context);
  else if (node.name === 'textarea') html = renderCardTextarea(node, context);
  else if (node.name === 'radio') html = renderCardRadio(node, context);
  else if (node.name === 'radio-group') html = renderCardRadioGroup(node, context);
  else if (node.name === 'segmented-control') html = renderCardSegmentedControl(node, context);
  else if (node.name === 'pressable') html = renderCardPressable(node, context);
  else if (node.name === 'list') html = renderCardList(node, context);
  else if (node.name === 'list-item') html = renderCardListItem(node, context);
  else if (node.name === 'badge') html = renderCardBadge(node, context);
  else if (node.name === 'table') html = renderCardTable(node, context);
  else if (node.name === 'table-row') html = renderCardTableRow(node, context);
  else if (node.name === 'table-cell') html = renderCardTableCell(node, context);
  else if (node.name === 'date-picker') html = renderCardDatePicker(node, context);
  else throw new Error(`unsupported component: ${node.name}`);

  if (root && !SELF_FRAMED_ROOT_TAGS.has(node.name) && !PLAIN_ROOT_TAGS.has(node.name)) {
    html = `<div class="rich-card" style="align-items:stretch">${html}</div>`;
  }
  return html;
}

function renderComponentBlock(source, context = {}) {
  let nodes;
  try {
    nodes = parseComponentNodes(source);
  } catch {
    return null;
  }

  const roots = nodes.filter(node => node.type !== 'text' || node.value.trim());
  if (roots.length === 0) return null;

  try {
    return roots.map(node => {
      if (node.type !== 'tag' || !COMPONENT_ROOT_TAGS.has(node.name)) {
        throw new Error('unsupported root');
      }
      return renderCardElement(node, context, true);
    }).join('\n');
  } catch {
    return null;
  }
}

function findBodyStart(source, from) {
  const match = /(^|\n)([ \t]*)\{@body\b/.exec(source.slice(from));
  if (!match) return null;
  return from + match.index + match[1].length + match[2].length;
}

function applyBodyDeclaration(statement, context) {
  const declaration = statement.match(/^(?:const|let|var)\s+([\s\S]+?)\s*=\s*([\s\S]+)$/);
  if (!declaration) return;
  const target = declaration[1].trim();
  const valueSource = declaration[2].trim().replace(/;+\s*$/, '');
  if (!valueSource) return;

  let name;
  if (target.startsWith('[')) {
    const close = target.indexOf(']');
    if (close < 0) return;
    name = target.slice(1, close).split(',')[0].trim();
  } else {
    name = target;
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(name) || FORBIDDEN_IDENTIFIERS.has(name)) return;

  const state = valueSource.match(/^(?:[A-Za-z_$][\w$]*\.)*useState\s*\(([\s\S]*)\)$/);
  if (state) {
    const initial = state[1].trim();
    if (!initial) {
      context[name] = undefined;
      return;
    }
    try {
      context[name] = evaluateExpression(initial, context);
    } catch {
      // Initializers that rely on unsupported syntax stay undefined.
    }
    return;
  }

  try {
    context[name] = evaluateExpression(valueSource, context);
  } catch {
    // Declarations such as handlers are not needed for static rendering.
  }
}

function applyBodyDeclarations(body, context) {
  for (const line of body.split('\n')) {
    const statement = line.trim();
    if (statement) applyBodyDeclaration(statement, context);
  }
}

function extractBodyDeclarations(source) {
  const context = {};
  const chunks = [];
  let cursor = 0;

  while (cursor < source.length) {
    const start = findBodyStart(source, cursor);
    if (start === null) break;
    const end = findBraceEnd(source, start);
    if (end < 0) break;
    const body = source.slice(start + '{@body'.length, end);
    applyBodyDeclarations(body, context);
    chunks.push(source.slice(cursor, start));
    chunks.push('\n'.repeat((body.match(/\n/g) ?? []).length));
    cursor = end + 1;
  }

  chunks.push(source.slice(cursor));
  return { text: chunks.join(''), context };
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

  const prepared = extractBodyDeclarations(input.replace(/\r\n?/g, '\n'));
  const lines = prepared.text.split('\n');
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
      const isComponent = COMPONENT_ROOT_TAGS.has(raw.tag);
      const end = isComponent
        ? componentBlockEnd(lines, i, raw.tag, raw.selfClosing)
        : rawBlockEnd(lines, i, raw.tag, raw.selfClosing);
      const source = lines.slice(i, end + 1).join('\n');
      const card = isComponent ? renderComponentBlock(source, prepared.context) : null;
      html.push(card ?? `<pre class="raw-markup"><code>${escapeHtml(source)}</code></pre>`);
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
