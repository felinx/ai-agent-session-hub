import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { openDb, initSchema, replaceSession } from '../src/db.js';
import { discoverChatgpt, parseChatgpt } from '../src/sources/chatgpt.js';

const MAGIC = 0xfcfb6d1ba7725c30n;
const EOF_MAGIC = Buffer.from([0xd8, 0x41, 0x0d, 0x97, 0x45, 0x6f, 0xfa, 0xf4]);
const ID = '6b0cfc27-20f8-83ea-9ce8-8b292d47bb90';
const OTHER_ID = 't_6b0be7f104c4819189ba8e3068fe3d43';
const BASE = 1_795_000_000;

function cacheEntry(url, json, { compress = true } = {}) {
  const key = Buffer.from(
    `1/0/_dk_https://chatgpt.com https://chatgpt.com ${url}`
  );
  const raw = Buffer.from(JSON.stringify(json));
  const body = compress ? brotliCompressSync(raw) : raw;
  const head = Buffer.alloc(24);
  head.writeBigUInt64LE(MAGIC, 0);
  head.writeUInt32LE(5, 8);
  head.writeUInt32LE(key.length, 12);
  head.writeUInt32LE(0x1234, 16);
  return Buffer.concat([head, key, body, Buffer.from('tail'), EOF_MAGIC]);
}

function message(id, role, text, seconds, extra = {}) {
  return {
    id,
    author: { role },
    create_time: seconds,
    update_time: seconds,
    content: { content_type: 'text', parts: [text] },
    status: 'finished_successfully',
    ...extra
  };
}

function makeCacheDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'session-hub-chatgpt-'));
  mkdirSync(path.join(dir, 'Cache_Data'), { recursive: true });
  return path.join(dir, 'Cache_Data');
}

function writeEntry(dir, name, url, json, options) {
  const file = path.join(dir, name);
  writeFileSync(file, cacheEntry(url, json, options));
  return file;
}

function touch(file, seconds) {
  const date = new Date(seconds * 1000);
  utimesSync(file, date, date);
}

const detailUrl = id => `https://chatgpt.com/backend-api/conversations/${id}?num_turns=10`;
const messagesUrl = id => `https://chatgpt.com/backend-api/conversations/${id}/messages?before=x`;

test('discoverChatgpt groups cached pages by conversation and ignores list pages', async () => {
  const dir = makeCacheDir();
  const detail = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    messages: [message('u1', 'user', 'hi', BASE)]
  });
  const messages = writeEntry(dir, 'b_0', messagesUrl(ID), {
    conversation_id: ID,
    messages: [message('u0', 'user', 'older', BASE - 10)]
  });
  writeEntry(dir, 'c_0', `https://chatgpt.com/backend-api/conversations/${OTHER_ID}?num_turns=10`, {
    conversation_id: OTHER_ID,
    messages: [message('o1', 'user', 'other', BASE)]
  });
  writeEntry(dir, 'list_0', 'https://chatgpt.com/backend-api/conversations?offset=0&limit=100', {
    items: []
  });
  touch(detail, BASE + 20);
  touch(messages, BASE + 10);

  const found = await discoverChatgpt({ roots: { chatgpt: dir } });
  assert.equal(found.length, 2);

  const first = found.find(file => file.nativeId === ID);
  assert.equal(first.sourcePath, `chatgpt://${ID}`);
  assert.equal(first.agent, 'chatgpt');
  assert.deepEqual(first.cacheFiles.map(file => file.kind).sort(), ['detail', 'messages']);
  assert.equal(first.mtimeMs, (BASE + 20) * 1000);
  assert.equal(
    first.size,
    first.cacheFiles.reduce((sum, file) => sum + file.size, 0)
  );

  const other = found.find(file => file.nativeId === OTHER_ID);
  assert.equal(other.cacheFiles.length, 1);
});

test('discoverChatgpt ignores files that are not readable cache entries', async () => {
  const dir = makeCacheDir();
  writeFileSync(path.join(dir, 'notes.txt'), 'not a cache entry');
  writeFileSync(path.join(dir, 'bad_0'), Buffer.from('garbage'));
  writeFileSync(path.join(dir, 'fragment_1'), cacheEntry(detailUrl(ID), { messages: [] }));

  assert.deepEqual(await discoverChatgpt({ roots: { chatgpt: dir } }), []);
});

test('discoverChatgpt keeps sessions whose cache entries were evicted', async () => {
  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    title: 'Cached chat',
    messages: [message('u1', 'user', 'hi', BASE)]
  });
  touch(file, BASE + 5);

  const [discovered] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovered.sourcePath, discovered);

  const db = openDb(':memory:');
  initSchema(db);
  replaceSession(db, {
    key: `chatgpt:${ID}`,
    agent: 'chatgpt',
    nativeId: ID,
    title: parsed.title,
    cwd: null,
    chatId: null,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    sourcePath: discovered.sourcePath,
    archived: 0,
    messageCount: parsed.messages.length
  }, parsed.messages, {
    mtimeMs: discovered.mtimeMs,
    size: discovered.size
  }, { turns: parsed.turns });

  unlinkSync(file);

  const kept = await discoverChatgpt({ roots: { chatgpt: dir } }, { db });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sourcePath, `chatgpt://${ID}`);
  assert.equal(kept[0].nativeId, ID);
  assert.deepEqual(kept[0].cacheFiles, []);
  assert.equal(kept[0].mtimeMs, discovered.mtimeMs);
  assert.equal(kept[0].size, discovered.size);
  db.close();
});

test('parseChatgpt merges pages, dedupes messages, and keeps visible content in order', async () => {
  const dir = makeCacheDir();
  const older = writeEntry(dir, 'a_0', messagesUrl(ID), {
    conversation_id: ID,
    create_time: BASE,
    update_time: BASE + 3,
    page_info: { has_previous_page: false, has_next_page: true },
    messages: [
      message('u1', 'user', 'first question', BASE),
      message('a1', 'assistant', 'first answer', BASE + 1),
      message('u2', 'user', 'second question', BASE + 2)
    ]
  });
  const detail = writeEntry(dir, 'b_0', detailUrl(ID), {
    conversation_id: ID,
    title: 'Branch · Hively - AI Workspace',
    create_time: BASE,
    update_time: BASE + 4,
    is_archived: true,
    page_info: { has_previous_page: true, has_next_page: false },
    messages: [
      message('u2', 'user', 'second question', BASE + 2),
      { id: 's1', author: { role: 'system' }, create_time: BASE + 2, content: { content_type: 'text', parts: ['ignored'] } },
      message('empty', 'assistant', '', BASE + 3),
      {
        id: 'a2',
        author: { role: 'assistant' },
        create_time: BASE + 3,
        content: { content_type: 'code', language: 'js', text: 'const x = 1;' }
      },
      {
        id: 'r1',
        author: { role: 'assistant' },
        create_time: BASE + 4,
        content: { content_type: 'reasoning_recap', content: 'ignored recap' }
      }
    ]
  });
  touch(older, BASE + 10);
  touch(detail, BASE + 20);

  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovery.sourcePath, discovery);

  assert.deepEqual(parsed.messages.map(m => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(parsed.messages.map(m => m.text), [
    'first question', 'first answer', 'second question', 'const x = 1;'
  ]);
  assert.equal(parsed.title, 'Branch · Hively - AI Workspace');
  assert.equal(parsed.archived, true);
  assert.equal(parsed.createdAt, BASE * 1000);
  assert.equal(parsed.updatedAt, (BASE + 4) * 1000);
  assert.deepEqual(parsed.extra, { chatgptCache: { pages: 2, partial: false } });
  assert.deepEqual(parsed.turns.map(turn => turn.status), ['completed', 'completed']);
  assert.equal(parsed.turns[0].finalIndex, 1);
  assert.equal(parsed.turns[1].finalIndex, 3);
});

test('parseChatgpt marks conversations with missing turns as partial', async () => {
  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    title: 'Recent turns only',
    page_info: { has_previous_page: true, has_next_page: false },
    messages: [message('u2', 'user', 'second question', BASE)]
  });
  touch(file, BASE + 5);

  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovery.sourcePath, discovery);
  assert.equal(parsed.extra.chatgptCache.partial, true);
});

test('parseChatgpt falls back to the first user line for the title', async () => {
  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [message('u1', 'user', 'Help me plan a trip\nwith two stops', BASE)]
  });
  touch(file, BASE + 5);

  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovery.sourcePath, discovery);
  assert.equal(parsed.title, 'Help me plan a trip');
});

test('parseChatgpt infers completed and interrupted turns once the cache settles', async () => {
  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    title: 'Turns',
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      message('u1', 'user', 'first question', BASE),
      message('a1', 'assistant', 'first answer', BASE + 1),
      message('u2', 'user', 'no answer yet', BASE + 2)
    ]
  });
  const old = new Date(Date.now() - 60_000);
  utimesSync(file, old, old);

  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovery.sourcePath, discovery);

  assert.deepEqual(parsed.turns.map(turn => turn.status), ['completed', 'interrupted']);
  assert.equal(parsed.turns[0].promptIndex, 0);
  assert.equal(parsed.turns[0].finalIndex, 1);
  assert.equal(parsed.turns[1].promptIndex, 2);
  assert.equal(parsed.turns[1].finalIndex, null);
  assert.ok(parsed.turns.every(turn => turn.signal === 'inferred'));
});

test('parseChatgpt leaves the open turn pending while the cache is still settling', async () => {
  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), {
    conversation_id: ID,
    title: 'Fresh',
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      message('u1', 'user', 'first question', BASE),
      message('a1', 'assistant', 'first answer', BASE + 1),
      message('u2', 'user', 'still streaming', BASE + 2)
    ]
  });
  touch(file, Math.floor(Date.now() / 1000));

  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  const parsed = await parseChatgpt(discovery.sourcePath, discovery);
  assert.deepEqual(parsed.turns.map(turn => turn.status), ['completed']);
});

test('parseChatgpt returns null when there is nothing readable to parse', async () => {
  assert.equal(await parseChatgpt('chatgpt://x', { cacheFiles: [] }), null);

  const dir = makeCacheDir();
  const file = writeEntry(dir, 'a_0', detailUrl(ID), { messages: [] }, { compress: false });
  touch(file, BASE + 5);
  const [discovery] = await discoverChatgpt({ roots: { chatgpt: dir } });
  assert.equal(await parseChatgpt(discovery.sourcePath, discovery), null);
});
