import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupSessionsByProject, nestSessions } from '../web/group.js';

function s(key, cwd, updatedAt) {
  return { key, cwd, updatedAt };
}

function n(key, parentKey, updatedAt) {
  return { key, parentKey, updatedAt };
}

function flatten(nodes) {
  return nodes.flatMap(node => [node.session.key, ...flatten(node.children)]);
}

test('groups by cwd and sorts both groups and sessions by most recently updated first', () => {
  const groups = groupSessionsByProject([
    s('a1', '/p1', 100),
    s('b1', '/p2', 300),
    s('a2', '/p1', 200),
    s('b2', '/p2', 150)
  ]);
  assert.deepEqual(groups.map(g => g.cwd), ['/p2', '/p1']);
  assert.deepEqual(groups[0].sessions.map(x => x.key), ['b1', 'b2']);
  assert.deepEqual(groups[1].sessions.map(x => x.key), ['a2', 'a1']);
});

test('sessions without a cwd go into the last group', () => {
  const groups = groupSessionsByProject([
    s('none', null, 999),
    s('a', '/p1', 100)
  ]);
  assert.deepEqual(groups.map(g => g.cwd), ['/p1', null]);
  assert.deepEqual(groups[1].sessions.map(x => x.key), ['none']);
});

test('WorkBuddy date-time directories go into workbuddy-default but preserve the original cwd of each session', () => {
  const groups = groupSessionsByProject([
    { key: 'wb1', agent: 'workbuddy', cwd: '/Users/felinx/WorkBuddy/2026-10-02-11-25-23', updatedAt: 200 },
    { key: 'wb2', agent: 'workbuddy', cwd: '/Users/felinx/WorkBuddy/2026-10-11-07-20-59', updatedAt: 100 },
    { key: 'wb3', agent: 'workbuddy', cwd: '/Users/felinx/WorkBuddy/misc', updatedAt: 300 },
    { key: 'claude1', agent: 'claude', cwd: '/Users/felinx/project/2026-10-02-11-25-23', updatedAt: 400 }
  ]);

  const fallback = groups.find(group => group.cwd === 'workbuddy-default');
  assert.ok(fallback);
  assert.deepEqual(fallback.sessions.map(session => session.key), ['wb1', 'wb2']);
  assert.equal(fallback.sessions[0].cwd, '/Users/felinx/WorkBuddy/2026-10-02-11-25-23');

  assert.ok(groups.some(group => group.cwd === '/Users/felinx/WorkBuddy/misc'));
  assert.ok(groups.some(group => group.cwd === '/Users/felinx/project/2026-10-02-11-25-23'));
});

test('returns an empty array for empty input and does not modify input order', () => {
  assert.deepEqual(groupSessionsByProject([]), []);
  const input = [s('a1', '/p1', 100), s('a2', '/p1', 200)];
  groupSessionsByProject(input);
  assert.deepEqual(input.map(x => x.key), ['a1', 'a2']);
});

test('nestSessions puts children under their parent and sorts roots by subtree recency', () => {
  const trees = nestSessions([
    n('child', 'parent', 300),
    n('parent', null, 100),
    n('root2', null, 200)
  ]);
  assert.deepEqual(trees.map(node => node.session.key), ['parent', 'root2']);
  assert.deepEqual(trees[0].children.map(node => node.session.key), ['child']);
  assert.deepEqual(trees[0].children[0].children, []);
});

test('nestSessions sorts siblings by their own subtree recency', () => {
  const trees = nestSessions([
    n('parent', null, 100),
    n('older', 'parent', 150),
    n('newer', 'parent', 400),
    n('grandchild', 'older', 500)
  ]);
  assert.deepEqual(
    trees[0].children.map(node => node.session.key),
    ['older', 'newer']
  );
  assert.deepEqual(trees[0].children[0].children.map(node => node.session.key), ['grandchild']);
});

test('nestSessions keeps children whose parent is not in the list at the root', () => {
  const trees = nestSessions([n('orphan', 'missing', 300), n('root', null, 100)]);
  assert.deepEqual(trees.map(node => node.session.key), ['orphan', 'root']);
});

test('nestSessions survives a parent cycle without losing or duplicating sessions', () => {
  const trees = nestSessions([n('a', 'c', 100), n('b', 'a', 200), n('c', 'b', 300)]);
  assert.deepEqual(flatten(trees).sort(), ['a', 'b', 'c']);
});
