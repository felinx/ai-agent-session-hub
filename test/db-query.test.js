import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, initSchema, replaceSession } from '../src/db.js';
import { listSessions, getSession, getFacets, getAgentStats } from '../src/db.js';

function session(key, agent, nativeId, chatId, cwd, updatedAt, messageCount = 2) {
  return {
    key, agent, nativeId, title: `title-${nativeId}`, cwd, chatId,
    createdAt: 1, updatedAt, sourcePath: `${cwd}/${agent}-${nativeId}.jsonl`,
    archived: 0, messageCount, tokens: null, extraJson: null
  };
}

function seed(db) {
  replaceSession(db, session('claude:a', 'claude', 'a', 'oc_A', '/p1', 300), [
    { role: 'user', text: '这个项目为什么构建失败' },
    {
      role: 'assistant', text: '我看一下',
      toolCalls: [{ id: 'c1', name: 'bash', input: { cmd: 'ls' } }],
      toolResults: [{ callId: 'c1', output: 'ok' }]
    }
  ], { mtimeMs: 300, size: 1 });

  replaceSession(db, session('codex:b', 'codex', 'b', 'oc_B', '/p2', 200), [
    { role: 'user', text: '会话聚合' },
    { role: 'assistant', text: '好的' }
  ], { mtimeMs: 200, size: 1 });

  replaceSession(db, session('dsh:c', 'dsh', 'c', null, '/p1', 100), [
    { role: 'user', text: '扩展这个库' }
  ], { mtimeMs: 100, size: 1 });
}

function freshDb() {
  const db = openDb(':memory:');
  initSchema(db);
  seed(db);
  return db;
}

test('listSessions filters, sorts, and applies limit', () => {
  const db = freshDb();
  assert.deepEqual(listSessions(db, {}).map(s => s.key), ['claude:a', 'codex:b', 'dsh:c']);
  assert.deepEqual(listSessions(db, { agent: 'codex' }).map(s => s.key), ['codex:b']);
  assert.deepEqual(listSessions(db, { chat: 'oc_A' }).map(s => s.key), ['claude:a']);
  assert.deepEqual(listSessions(db, { cwd: '/p1' }).map(s => s.key), ['claude:a', 'dsh:c']);
  assert.deepEqual(listSessions(db, { since: 150 }).map(s => s.key), ['claude:a', 'codex:b']);
  assert.equal(listSessions(db, { limit: 2 }).length, 2);
  assert.equal(listSessions(db, { q: '构建失败' }).length, 1);
  assert.deepEqual(listSessions(db, { q: '构建失败' }).map(s => s.key), ['claude:a']);
  assert.deepEqual(listSessions(db, { q: '会话' }).map(s => s.key), ['codex:b']);
  db.close();
});

test('parentKey round-trips through listSessions and getSession', () => {
  const db = openDb(':memory:');
  initSchema(db);
  replaceSession(db, session('dsh:p', 'dsh', 'p', null, '/p1', 300), [
    { role: 'user', text: '父会话' }
  ], { mtimeMs: 300, size: 1 });
  replaceSession(db, {
    ...session('dsh:c', 'dsh', 'c', null, '/p1', 200), parentKey: 'dsh:p'
  }, [
    { role: 'user', text: '子会话' }
  ], { mtimeMs: 200, size: 1 });

  const rows = listSessions(db, {});
  assert.equal(rows.find(row => row.key === 'dsh:c').parentKey, 'dsh:p');
  assert.equal(rows.find(row => row.key === 'dsh:p').parentKey, null);
  assert.equal(getSession(db, 'dsh:c').session.parentKey, 'dsh:p');
  db.close();
});

test('getSession assembles messages, tools, and the archived boolean', () => {  const db = freshDb();
  const detail = getSession(db, 'claude:a');
  assert.equal(detail.session.key, 'claude:a');
  assert.equal(detail.session.archived, false);
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[0].text, '这个项目为什么构建失败');
  assert.equal(detail.messages[1].toolCalls[0].name, 'bash');
  assert.deepEqual(detail.messages[1].toolCalls[0].input, { cmd: 'ls' });
  assert.equal(detail.messages[1].toolResults[0].output, 'ok');
  assert.equal(getSession(db, 'nope'), null);
  db.close();
});

test('getFacets counts all three dimensions', () => {
  const db = freshDb();
  const facets = getFacets(db);
  assert.deepEqual(facets.agents.map(a => a.agent).sort(), ['claude', 'codex', 'dsh']);
  assert.deepEqual(facets.chats.map(c => c.chatId).sort(), ['oc_A', 'oc_B']);
  const p1 = facets.cwds.find(c => c.cwd === '/p1');
  assert.equal(p1.count, 2);
  db.close();
});

test('zero-message sessions and /tmp temp directory sessions are hidden by default', () => {
  const db = freshDb();
  replaceSession(db, session('claude:empty', 'claude', 'empty', 'oc_E', '/p1', 900, 0), [], { mtimeMs: 900, size: 1 });
  replaceSession(db, session('claude:tmp', 'claude', 'tmp', 'oc_T', '/tmp', 800), [{ role: 'user', text: 'x' }], { mtimeMs: 800, size: 1 });
  replaceSession(db, session('claude:tmp-sub', 'claude', 'tmp-sub', 'oc_S', '/private/tmp/work', 700), [{ role: 'user', text: 'x' }], { mtimeMs: 700, size: 1 });
  replaceSession(db, session('claude:tmpish', 'claude', 'tmpish', 'oc_I', '/tmpfoo', 600), [{ role: 'user', text: 'x' }], { mtimeMs: 600, size: 1 });

  assert.deepEqual(
    listSessions(db, {}).map(s => s.key),
    ['claude:tmpish', 'claude:a', 'codex:b', 'dsh:c']
  );
  assert.deepEqual(
    listSessions(db, { includeHidden: true }).map(s => s.key),
    ['claude:empty', 'claude:tmp', 'claude:tmp-sub', 'claude:tmpish', 'claude:a', 'codex:b', 'dsh:c']
  );

  const facets = getFacets(db);
  assert.equal(facets.agents.find(a => a.agent === 'claude').count, 2);
  assert.deepEqual(facets.chats.map(c => c.chatId).sort(), ['oc_A', 'oc_B', 'oc_I']);
  assert.equal(facets.cwds.some(c => c.cwd === '/tmp'), false);
  assert.equal(facets.cwds.some(c => c.cwd === '/tmpfoo'), true);

  assert.deepEqual(
    listSessions(db, { includeHidden: true, agent: 'claude' }).length,
    5
  );

  assert.deepEqual(
    listSessions(db, { showEmpty: true }).map(s => s.key),
    ['claude:empty', 'claude:tmpish', 'claude:a', 'codex:b', 'dsh:c']
  );
  assert.deepEqual(
    listSessions(db, { showTemp: true }).map(s => s.key),
    ['claude:tmp', 'claude:tmp-sub', 'claude:tmpish', 'claude:a', 'codex:b', 'dsh:c']
  );
  assert.equal(getFacets(db, { showEmpty: true }).agents.find(a => a.agent === 'claude').count, 3);
  db.close();
});

test('filter the list and facets by the set of enabled agents', () => {
  const db = freshDb();
  assert.deepEqual(
    listSessions(db, { agents: ['claude', 'dsh'] }).map(s => s.key),
    ['claude:a', 'dsh:c']
  );
  assert.deepEqual(listSessions(db, { agents: [] }), []);
  assert.deepEqual(
    getFacets(db, { agents: ['claude'] }).agents.map(row => ({ ...row })),
    [{ agent: 'claude', count: 1 }]
  );
  assert.deepEqual(getFacets(db, { agents: [] }), { agents: [], chats: [], cwds: [] });
  db.close();
});

test('getAgentStats reports per-agent counts and the latest session summary', () => {
  const db = freshDb();
  replaceSession(db, session('claude:d', 'claude', 'd', null, '/p1', 400), [
    { role: 'user', text: '旧的问题' },
    { role: 'assistant', text: '最新的回答\n第二行' }
  ], { mtimeMs: 400, size: 1 });

  const stats = getAgentStats(db);
  const claude = stats.find(row => row.agent === 'claude');
  assert.equal(claude.sessions, 2);
  assert.equal(claude.messages, 4);
  assert.equal(claude.lastSyncAt, 400);
  assert.equal(claude.latest.key, 'claude:d');
  assert.match(claude.latest.id, /^[0-9a-f]{8}$/);
  assert.equal(claude.latest.summary, '最新的回答');

  const codex = stats.find(row => row.agent === 'codex');
  assert.deepEqual(
    { sessions: codex.sessions, messages: codex.messages, summary: codex.latest.summary },
    { sessions: 1, messages: 2, summary: '好的' }
  );
  assert.equal(getAgentStats(db).find(row => row.agent === 'dsh').latest.summary, '扩展这个库');
  db.close();
});
