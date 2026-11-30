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

// Known UI component DSL used by some agents: render a small whitelist as a real card.
// Everything else falls back to the escaped source block. SVG shapes and simple {#each}
// loops are supported; arbitrary markup, scripts, event handlers and remote URLs are not.
const COMPONENT_ROOT_TAGS = new Set(['box', 'card', 'row', 'column']);
const COMPONENT_ATTR_RE = /([A-Za-z_][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^{}]*)\}|([^\s"'=<>`]+)))?/g;
const COMPONENT_TAG_RE = /^<\s*(\/?)\s*([A-Za-z][\w-]*)/;
const FORBIDDEN_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const EXPRESSION_MAX_LENGTH = 2000;
const MAX_EACH_ITEMS = 500;
const SPACE_UNIT = 4;
const SPACE_NAMED = { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, '2xl': 48 };
const RADIUS_MAP = {
  none: '0', sm: '6px', md: '10px', lg: '16px', xl: '24px', '2xl': '32px', full: '9999px'
};
const FONT_SIZE_MAP = {
  xs: '11px', sm: '13px', md: '15px', lg: '18px', xl: '22px', '2xl': '28px', '3xl': '36px', '4xl': '44px'
};
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const CSS_LENGTH_RE = /^-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw)$/;
const VIEWBOX_RE = /^-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/;
const PATH_DATA_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const POINTS_RE = /^-?\d+(?:\.\d+)?(?:[,\s]+-?\d+(?:\.\d+)?)+$/;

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

function parseComponentTag(raw) {
  const match = raw.match(COMPONENT_TAG_RE);
  if (!match) throw new Error('invalid tag');
  const closing = match[1] === '/';
  const name = match[2].toLowerCase();
  const selfClosing = /\/\s*>$/.test(raw);
  const attrs = [];

  if (!closing) {
    const bodyStart = match[0].length;
    const bodyEnd = raw.length - 1 - (selfClosing ? 1 : 0);
    const body = raw.slice(bodyStart, bodyEnd).replace(/\/\s*$/, '');
    COMPONENT_ATTR_RE.lastIndex = 0;
    let attr;
    while ((attr = COMPONENT_ATTR_RE.exec(body))) {
      if (attr[2] !== undefined) attrs.push({ name: attr[1], value: attr[2], expr: false });
      else if (attr[3] !== undefined) attrs.push({ name: attr[1], value: attr[3], expr: false });
      else if (attr[4] !== undefined) attrs.push({ name: attr[1], value: attr[4], expr: true });
      else if (attr[5] !== undefined) attrs.push({ name: attr[1], value: attr[5], expr: false });
      else attrs.push({ name: attr[1], value: null, expr: false });
    }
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

  while (index < source.length) {
    if (source.startsWith('{/each}', index)) {
      if (current().type !== 'each') throw new Error('unexpected each end');
      stack.pop();
      index += '{/each}'.length;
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
      current().children.push(node);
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
      current().children.push(node);
      if (!tag.selfClosing) stack.push(node);
      continue;
    }

    if (source[index] === '{') {
      const end = findBraceEnd(source, index);
      if (end < 0) throw new Error('unterminated expression');
      const expr = source.slice(index + 1, end).trim();
      if (!expr || expr.startsWith('#') || expr.startsWith('/')) {
        throw new Error('invalid expression');
      }
      current().children.push({ type: 'expr', expr });
      index = end + 1;
      continue;
    }

    let end = index;
    while (end < source.length && source[end] !== '<' && source[end] !== '{') end++;
    current().children.push({ type: 'text', value: source.slice(index, end) });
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

function evaluateExpression(source, context) {
  const text = String(source);
  if (text.length > EXPRESSION_MAX_LENGTH) throw new Error('expression too long');
  let index = 0;

  function skip() {
    while (index < text.length && /\s/.test(text[index])) index++;
  }

  function parsePrimary() {
    skip();
    const char = text[index];

    if (char === '(') {
      index++;
      const value = parseAdditive();
      skip();
      if (text[index] !== ')') throw new Error('expected )');
      index++;
      return value;
    }

    if (char === '[') {
      index++;
      const values = [];
      skip();
      if (text[index] === ']') {
        index++;
        return values;
      }
      while (true) {
        values.push(parseAdditive());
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

    if (char === '-' || char === '+') {
      index++;
      const value = parsePrimary();
      return char === '-' ? -value : value;
    }

    const rest = text.slice(index);
    const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if (number) {
      index += number[0].length;
      return Number(number[0]);
    }

    const identifier = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (identifier) {
      if (FORBIDDEN_IDENTIFIERS.has(identifier[0])) throw new Error('forbidden identifier');
      if (!Object.hasOwn(context, identifier[0])) throw new Error('unknown identifier');
      index += identifier[0].length;
      let value = context[identifier[0]];
      while (true) {
        skip();
        if (text[index] === '.') {
          index++;
          const property = /^[A-Za-z_$][\w$]*/.exec(text.slice(index));
          if (!property || FORBIDDEN_IDENTIFIERS.has(property[0])) {
            throw new Error('invalid property');
          }
          index += property[0].length;
          value = value?.[property[0]];
          continue;
        }
        if (text[index] === '[') {
          index++;
          const key = parseAdditive();
          skip();
          if (text[index] !== ']') throw new Error('expected ]');
          index++;
          value = value?.[key];
          continue;
        }
        break;
      }
      return value;
    }

    throw new Error('unexpected token');
  }

  function parseMultiplicative() {
    let value = parsePrimary();
    while (true) {
      skip();
      const op = text[index];
      if (op !== '*' && op !== '/' && op !== '%') break;
      index++;
      const right = parsePrimary();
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

  const value = parseAdditive();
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
    const name = attr.name.toLowerCase();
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
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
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
  if (/^(?:none|transparent|currentcolor)$/i.test(text)) return text;
  return null;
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

function spacingValue(value) {
  if (value === undefined || value === null) return null;
  const number = asNumber(value);
  if (number !== null) return number >= 0 ? `${number * SPACE_UNIT}px` : null;
  return SPACE_NAMED[String(value).toLowerCase()] ? `${SPACE_NAMED[String(value).toLowerCase()]}px` : null;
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

function styleString(styles) {
  return escapeHtml(styles.filter(Boolean).join(';'));
}

function renderPlainText(node, context) {
  let text = '';
  for (const child of node.children) {
    if (child.type === 'text') {
      text += child.value;
    } else if (child.type === 'expr') {
      const value = evaluateExpression(child.expr, context);
      if (value === undefined || value === null || typeof value === 'object') {
        throw new Error('unrenderable expression');
      }
      text += String(value);
    } else {
      throw new Error('unexpected nested element');
    }
  }
  return escapeHtml(text.trim());
}

function renderEach(node, context, renderer) {
  const value = evaluateExpression(node.expr, context);
  if (!Array.isArray(value)) throw new Error('each expects an array');
  if (value.length > MAX_EACH_ITEMS) throw new Error('each is too large');
  return value.map((item, index) => {
    const scope = { ...context, [node.item]: item };
    if (node.indexVar) scope[node.indexVar] = index;
    return node.children.map(child => renderer(child, scope)).join('');
  }).join('');
}

function renderCardChild(node, context) {
  if (node.type === 'text') {
    const text = node.value.trim();
    return text ? `<div class="rich-card-text">${escapeHtml(text)}</div>` : '';
  }
  if (node.type === 'expr') {
    const value = evaluateExpression(node.expr, context);
    if (value === undefined || value === null || typeof value === 'object') {
      throw new Error('unrenderable expression');
    }
    return `<div class="rich-card-text">${escapeHtml(String(value))}</div>`;
  }
  if (node.type === 'each') return renderEach(node, context, renderCardChild);
  return renderCardElement(node, context);
}

function renderCardContainer(node, context) {
  const attrs = resolveAttributes(node, context);
  const alignItems = {
    start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch'
  }[String(attrs.get('align') ?? '').toLowerCase()] ?? 'center';
  const justifyContent = {
    start: 'flex-start', center: 'center', end: 'flex-end',
    between: 'space-between', around: 'space-around'
  }[String(attrs.get('justify') ?? '').toLowerCase()] ?? 'center';

  const styles = [
    'display:flex',
    `flex-direction:${node.name === 'row' ? 'row' : 'column'}`,
    `align-items:${alignItems}`,
    `justify-content:${justifyContent}`,
    'box-sizing:border-box'
  ];
  const background = asColor(attrs.get('background') ?? attrs.get('bg'));
  if (background) styles.push(`background-color:${background}`);
  const theme = String(attrs.get('theme') ?? '').toLowerCase();
  const color = asColor(attrs.get('color')) ?? (theme === 'dark' ? '#ffffff' : null);
  if (color) styles.push(`color:${color}`);
  const radius = radiusValue(attrs.get('radius'));
  if (radius) styles.push(`border-radius:${radius}`);
  const padding = spacingValue(attrs.get('padding'));
  if (padding) styles.push(`padding:${padding}`);
  const gap = spacingValue(attrs.get('gap'));
  if (gap) styles.push(`gap:${gap}`);
  const textAlign = asTextAlign(attrs.get('textalign'));
  if (textAlign) styles.push(`text-align:${textAlign}`);

  const children = node.children.map(child => renderCardChild(child, context)).join('');
  return `<div class="rich-card" style="${styleString(styles)}">${children}</div>`;
}

function renderCardText(node, context) {
  const attrs = resolveAttributes(node, context);
  const isTitle = node.name === 'title';
  const styles = [`font-size:${fontSizeValue(attrs.get('size'), isTitle ? '18px' : '14px')}`];
  const color = asColor(attrs.get('color'));
  if (color) styles.push(`color:${color}`);
  const textAlign = asTextAlign(attrs.get('textalign'));
  if (textAlign) styles.push(`text-align:${textAlign}`);
  styles.push(`font-weight:${isTitle ? 600 : 400}`);
  const content = renderPlainText(node, context);
  return `<div class="rich-card-${isTitle ? 'title' : 'text'}" style="${styleString(styles)}">${content}</div>`;
}

function renderCardSpacer(node, context) {
  const attrs = resolveAttributes(node, context);
  const height = spacingValue(attrs.get('minsize') ?? attrs.get('size')) ?? '4px';
  return `<div class="rich-card-spacer" style="height:${height}"></div>`;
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

function renderSvgElement(node, context) {
  const attrs = resolveAttributes(node, context);
  const name = node.name;

  if (name === 'g') {
    const children = node.children.map(child => renderSvgChild(child, context)).join('');
    return `<g>${children}</g>`;
  }

  if (name === 'title') {
    return `<title>${renderPlainText(node, context)}</title>`;
  }

  if (name === 'circle') {
    const cx = asNumber(attrs.get('cx'));
    const cy = asNumber(attrs.get('cy'));
    const r = asNumber(attrs.get('r'));
    if (cx === null || cy === null || r === null || r < 0) throw new Error('invalid circle');
    return `<circle cx="${cx}" cy="${cy}" r="${r}"${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'ellipse') {
    const cx = asNumber(attrs.get('cx'));
    const cy = asNumber(attrs.get('cy'));
    const rx = asNumber(attrs.get('rx'));
    const ry = asNumber(attrs.get('ry'));
    if (cx === null || cy === null || rx === null || ry === null || rx < 0 || ry < 0) {
      throw new Error('invalid ellipse');
    }
    return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"${svgPaintAttrs(attrs)}/>`;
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
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}"${rounded}${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'line') {
    const x1 = asNumber(attrs.get('x1'));
    const y1 = asNumber(attrs.get('y1'));
    const x2 = asNumber(attrs.get('x2'));
    const y2 = asNumber(attrs.get('y2'));
    if (x1 === null || y1 === null || x2 === null || y2 === null) throw new Error('invalid line');
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'polyline' || name === 'polygon') {
    const points = typeof attrs.get('points') === 'string' ? attrs.get('points').trim() : '';
    if (!POINTS_RE.test(points)) throw new Error('invalid points');
    return `<${name} points="${escapeHtml(points)}"${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'path') {
    const data = typeof attrs.get('d') === 'string' ? attrs.get('d').trim() : '';
    if (!data || !PATH_DATA_RE.test(data)) throw new Error('invalid path');
    return `<path d="${escapeHtml(data)}"${svgPaintAttrs(attrs)}/>`;
  }

  if (name === 'text') {
    const x = asNumber(attrs.get('x'));
    const y = asNumber(attrs.get('y'));
    if (x === null || y === null) throw new Error('invalid svg text');
    const parts = [`x="${x}"`, `y="${y}"`];
    const fill = asColor(attrs.get('fill'));
    if (fill) parts.push(`fill="${fill}"`);
    parts.push(`font-size="${fontSizeValue(attrs.get('size') ?? attrs.get('font-size'), '14px')}"`);
    const anchor = svgTextAnchor(attrs.get('textalign') ?? attrs.get('text-anchor'));
    if (anchor) parts.push(`text-anchor="${anchor}"`);
    return `<text ${parts.join(' ')}>${renderPlainText(node, context)}</text>`;
  }

  throw new Error(`unsupported svg element: ${name}`);
}

function renderSvgChild(node, context) {
  if (node.type === 'text') {
    if (node.value.trim()) throw new Error('unexpected text inside svg');
    return '';
  }
  if (node.type === 'expr') throw new Error('unexpected expression inside svg');
  if (node.type === 'each') return renderEach(node, context, renderSvgChild);
  return renderSvgElement(node, context);
}

function renderCardSvg(node, context) {
  const attrs = resolveAttributes(node, context);
  const viewBox = typeof attrs.get('viewbox') === 'string' ? attrs.get('viewbox').trim() : '0 0 100 100';
  if (!VIEWBOX_RE.test(viewBox)) throw new Error('invalid viewBox');
  const width = asLength(attrs.get('size')) ?? asLength(attrs.get('width')) ?? '160px';
  const height = asLength(attrs.get('height')) ?? width;
  const children = node.children.map(child => renderSvgChild(child, context)).join('');
  return `<svg class="rich-card-svg" viewBox="${escapeHtml(viewBox)}" ` +
    `style="width:${width};height:${height}" xmlns="http://www.w3.org/2000/svg" ` +
    `aria-hidden="true">${children}</svg>`;
}

function renderCardElement(node, context) {
  if (COMPONENT_ROOT_TAGS.has(node.name)) return renderCardContainer(node, context);
  if (node.name === 'title' || node.name === 'text') return renderCardText(node, context);
  if (node.name === 'spacer') return renderCardSpacer(node, context);
  if (node.name === 'svg') return renderCardSvg(node, context);
  throw new Error(`unsupported component: ${node.name}`);
}

function renderComponentBlock(source) {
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
      return renderCardElement(node, {});
    }).join('\n');
  } catch {
    return null;
  }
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
      const isComponent = COMPONENT_ROOT_TAGS.has(raw.tag);
      const end = isComponent
        ? componentBlockEnd(lines, i, raw.tag, raw.selfClosing)
        : rawBlockEnd(lines, i, raw.tag, raw.selfClosing);
      const source = lines.slice(i, end + 1).join('\n');
      const card = isComponent ? renderComponentBlock(source) : null;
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
