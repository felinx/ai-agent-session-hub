// WorkBuddy renders visuals through a show_widget tool call whose widget_code is a full SVG
// document. Pull it out so the message can show the picture instead of the raw markup.
const WIDGET_TOOL = 'show_widget';
const SVG_START_RE = /^<svg[\s>]/i;

export function widgetFromToolCall(call) {
  if (!call || call.name !== WIDGET_TOOL) return null;
  const input = call.input;
  if (!input || typeof input !== 'object') return null;
  if (typeof input.widget_code !== 'string') return null;
  const svg = input.widget_code.trim();
  if (!SVG_START_RE.test(svg)) return null;
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  return { title: title.slice(0, 200), svg };
}
