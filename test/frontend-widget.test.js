import { test } from 'node:test';
import assert from 'node:assert/strict';
import { widgetFromToolCall } from '../web/widget.js';

test('widgetFromToolCall extracts the SVG from a show_widget call', () => {
  const widget = widgetFromToolCall({
    name: 'show_widget',
    input: { title: ' 触发链路 ', widget_code: ' <svg viewBox="0 0 680 396"></svg> ' }
  });
  assert.equal(widget.title, '触发链路');
  assert.equal(widget.svg, '<svg viewBox="0 0 680 396"></svg>');
});

test('widgetFromToolCall ignores calls that are not SVG widgets', () => {
  assert.equal(widgetFromToolCall(null), null);
  assert.equal(widgetFromToolCall({ name: 'Bash', input: { command: 'ls' } }), null);
  assert.equal(widgetFromToolCall({ name: 'show_widget', input: { title: 'x' } }), null);
  assert.equal(widgetFromToolCall({ name: 'show_widget', input: { widget_code: '<div>hi</div>' } }), null);
  assert.equal(widgetFromToolCall({ name: 'show_widget', input: '<svg viewBox="0 0 1 1"></svg>' }), null);
});
