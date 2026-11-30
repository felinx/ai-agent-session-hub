import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { deriveTitle, toEpochMs } from '../normalize.js';
import { getSyncMeta } from '../db.js';
import { isSettled } from '../turns.js';

// Chromium's Simple Cache entry header: magic, version, key length, key hash.
const CACHE_MAGIC = 0xfcfb6d1ba7725c30n;
const ENTRY_HEADER_SIZE = 24;
const MAX_KEY_LENGTH = 8192;
// A cache stream ends with this magic; the first occurrence after the body starts
// safely bounds the Brotli payload (the decoder ignores any bytes after the stream).
const EOF_MAGIC = Buffer.from([0xd8, 0x41, 0x0d, 0x97, 0x45, 0x6f, 0xfa, 0xf4]);
const SOURCE_PREFIX = 'chatgpt://';

// Cache file metadata is stable between scans; keep decoded keys so the periodic sync
// does not re-read the header of every entry in the cache directory.
const KEY_CACHE = new Map();

function isMissing(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

function classifyKey(key) {
  const urls = [...key.matchAll(/https?:\/\/\S+/g)].map(match => match[0]);
  const raw = urls.at(-1);
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname !== 'chatgpt.com') return null;

  const match = url.pathname.match(/^\/backend-api\/conversations\/([^/]+)(\/messages)?\/?$/);
  if (!match) return null;

  let id;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    id = match[1];
  }
  return { id, kind: match[2] ? 'messages' : 'detail' };
}

async function readCacheKey(file) {
  const stats = await stat(file);
  const cached = KEY_CACHE.get(file);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.entry
      ? { ...cached.entry, mtimeMs: cached.mtimeMs, size: cached.size }
      : null;
  }

  let entry = null;
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(ENTRY_HEADER_SIZE);
    const headRead = await handle.read(head, 0, ENTRY_HEADER_SIZE, 0);
    if (headRead.bytesRead === ENTRY_HEADER_SIZE && head.readBigUInt64LE(0) === CACHE_MAGIC) {
      const keyLength = head.readUInt32LE(12);
      if (keyLength > 0 && keyLength <= MAX_KEY_LENGTH &&
          ENTRY_HEADER_SIZE + keyLength <= stats.size) {
        const keyBytes = Buffer.alloc(keyLength);
        const keyRead = await handle.read(keyBytes, 0, keyLength, ENTRY_HEADER_SIZE);
        if (keyRead.bytesRead === keyLength) {
          entry = classifyKey(keyBytes.toString('utf8'));
        }
      }
    }
  } finally {
    await handle.close();
  }

  KEY_CACHE.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, entry });
  return entry ? { ...entry, mtimeMs: stats.mtimeMs, size: stats.size } : null;
}

function preservedDescriptors(db, present) {
  if (!db) return [];
  const rows = db.prepare(
    "SELECT source_path AS sourcePath, updated_at AS updatedAt FROM sessions WHERE agent = 'chatgpt'"
  ).all();
  const descriptors = [];
  for (const row of rows) {
    if (present.has(row.sourcePath)) continue;
    // Keep metadata for conversations whose cache entry has been evicted. The sync
    // state matches the last complete import, so the unchanged content is not replaced
    // by an empty parse.
    const state = getSyncMeta(db, row.sourcePath);
    descriptors.push({
      agent: 'chatgpt',
      sourcePath: row.sourcePath,
      nativeId: row.sourcePath.slice(SOURCE_PREFIX.length),
      mtimeMs: state?.mtimeMs ?? row.updatedAt ?? 0,
      size: state?.size ?? 0,
      cacheFiles: []
    });
  }
  return descriptors;
}

export async function discoverChatgpt(config, { db } = {}) {
  const dir = config.roots.chatgpt;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (!isMissing(err)) throw err;
  }

  const groups = new Map();
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('_0')) continue;
    const file = path.join(dir, entry.name);

    let info;
    try {
      info = await readCacheKey(file);
    } catch (err) {
      if (isMissing(err)) continue;
      throw err;
    }

    seen.add(file);
    if (!info) continue;

    let group = groups.get(info.id);
    if (!group) {
      group = { id: info.id, files: [] };
      groups.set(info.id, group);
    }
    group.files.push({ path: file, mtimeMs: info.mtimeMs, size: info.size, kind: info.kind });
  }

  for (const file of KEY_CACHE.keys()) {
    if (!seen.has(file)) KEY_CACHE.delete(file);
  }

  const descriptors = [...groups.values()].map(group => ({
    agent: 'chatgpt',
    sourcePath: `${SOURCE_PREFIX}${group.id}`,
    nativeId: group.id,
    mtimeMs: Math.max(...group.files.map(file => file.mtimeMs)),
    size: group.files.reduce((sum, file) => sum + file.size, 0),
    cacheFiles: group.files.slice().sort((a, b) => a.path.localeCompare(b.path))
  }));

  const present = new Set(descriptors.map(descriptor => descriptor.sourcePath));
  descriptors.push(...preservedDescriptors(db, present));
  return descriptors.sort((a, b) => a.nativeId.localeCompare(b.nativeId));
}

function messageText(content) {
  if (!content || typeof content !== 'object') return '';
  const type = content.content_type;

  if (Array.isArray(content.parts) &&
      (type === undefined || type === 'text' || type === 'multimodal_text')) {
    return content.parts.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        if (part.content_type === 'image_asset_pointer') return '[image]';
        if (typeof part.text === 'string') return part.text;
      }
      return '';
    }).filter(Boolean).join('\n').trim();
  }

  if (typeof content.text === 'string' &&
      (type === undefined || type === 'text' || type === 'code')) {
    return content.text.trim();
  }
  return '';
}

async function readBlob(file) {
  const buffer = await readFile(file);
  if (buffer.length <= ENTRY_HEADER_SIZE ||
      buffer.readBigUInt64LE(0) !== CACHE_MAGIC) {
    return null;
  }
  const keyLength = buffer.readUInt32LE(12);
  const bodyStart = ENTRY_HEADER_SIZE + keyLength;
  if (keyLength <= 0 || keyLength > MAX_KEY_LENGTH || bodyStart >= buffer.length) {
    return null;
  }
  const eof = buffer.indexOf(EOF_MAGIC, bodyStart);
  const body = eof >= 0 ? buffer.subarray(bodyStart, eof) : buffer.subarray(bodyStart);
  return JSON.parse(brotliDecompressSync(body).toString('utf8'));
}

function blobTime(blob) {
  const times = [];
  for (const key of ['create_time', 'update_time']) {
    const time = toEpochMs(blob[key]);
    if (time !== null) times.push(time);
  }
  if (Array.isArray(blob.messages)) {
    for (const message of blob.messages) {
      const time = toEpochMs(message?.update_time ?? message?.create_time);
      if (time !== null) times.push(time);
    }
  }
  return times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
}

function isPartial(blobs) {
  const pages = blobs
    .map(blob => blob.page_info)
    .filter(info => info && typeof info === 'object');
  if (pages.length === 0) return false;
  const reachesStart = pages.some(info => info.has_previous_page === false);
  const reachesEnd = pages.some(info => info.has_next_page === false);
  return !reachesStart || !reachesEnd;
}

export async function parseChatgpt(sourcePath, discovery) {
  const cacheFiles = Array.isArray(discovery?.cacheFiles) ? discovery.cacheFiles : [];
  if (cacheFiles.length === 0) return null;

  const blobs = [];
  for (const file of cacheFiles) {
    let blob;
    try {
      blob = await readBlob(file.path);
    } catch {
      continue;
    }
    if (blob && Array.isArray(blob.messages)) blobs.push(blob);
  }
  if (blobs.length === 0) return null;

  // Older pages carry lower timestamps; appending them first keeps the merged message
  // sequence chronological even when two messages share the same second.
  const pages = blobs
    .map(blob => ({ blob, min: blobTime(blob) }))
    .sort((a, b) => a.min - b.min);

  const records = [];
  const byId = new Map();
  for (const { blob } of pages) {
    for (const message of blob.messages) {
      if (!message || typeof message !== 'object') continue;
      const role = message.author?.role;
      if (role !== 'user' && role !== 'assistant') continue;

      const text = messageText(message.content);
      if (!text) continue;

      const at = toEpochMs(message.update_time ?? message.create_time);
      const id = typeof message.id === 'string' && message.id ? message.id : null;
      if (id && byId.has(id)) {
        const existing = byId.get(id);
        if (!existing.text && text) {
          existing.text = text;
          existing.at = at;
        }
        continue;
      }

      const record = { id, role, at, text };
      if (id) byId.set(id, record);
      records.push(record);
    }
  }
  if (records.length === 0) return null;

  records.sort(
    (a, b) => (a.at ?? Number.POSITIVE_INFINITY) - (b.at ?? Number.POSITIVE_INFINITY)
  );

  let title = '';
  for (const { blob } of pages) {
    if (typeof blob.title === 'string' && blob.title.trim()) {
      title = blob.title.trim();
      break;
    }
  }
  if (!title) {
    const firstUser = records.find(record => record.role === 'user');
    title = deriveTitle(firstUser?.text ?? '');
  }

  const stamps = [];
  for (const { blob } of pages) {
    for (const key of ['create_time', 'update_time']) {
      const time = toEpochMs(blob[key]);
      if (time !== null) stamps.push(time);
    }
  }
  for (const record of records) {
    if (record.at !== null) stamps.push(record.at);
  }
  const createdAt = stamps.length ? Math.min(...stamps) : null;
  const updatedAt = stamps.length
    ? Math.max(...stamps)
    : (discovery?.mtimeMs ?? null);

  let nativeId = null;
  for (const blob of blobs) {
    if (typeof blob.conversation_id === 'string' && blob.conversation_id) {
      nativeId = blob.conversation_id;
      break;
    }
  }
  if (!nativeId) {
    nativeId = discovery?.nativeId ??
      String(sourcePath ?? '').replace(SOURCE_PREFIX, '');
  }

  const messages = records.map(record => ({
    role: record.role,
    at: record.at,
    text: record.text,
    thinking: null,
    toolCalls: [],
    toolResults: []
  }));

  const turns = [];
  let open = null;
  function close(turn) {
    const completed = turn.finalIndex !== null;
    turns.push({
      turnId: turn.turnId,
      status: completed ? 'completed' : 'interrupted',
      signal: 'inferred',
      startedAt: turn.startedAt,
      endedAt: turn.lastAt ?? turn.startedAt,
      promptIndex: turn.promptIndex,
      finalIndex: turn.finalIndex
    });
  }

  records.forEach((record, index) => {
    if (record.role === 'user') {
      if (open) close(open);
      open = {
        turnId: record.id ?? `turn-${turns.length + 1}`,
        promptIndex: index,
        startedAt: record.at,
        lastAt: record.at,
        finalIndex: null
      };
    } else if (open) {
      open.finalIndex = index;
      if (record.at !== null) open.lastAt = record.at;
    }
  });
  // The cached copy might be captured mid-stream; wait for it to settle before
  // declaring the last turn finished or interrupted.
  if (open && isSettled(discovery?.mtimeMs)) close(open);

  return {
    nativeId,
    title,
    cwd: null,
    createdAt,
    updatedAt,
    messages,
    turns,
    archived: blobs.some(blob => blob.is_archived === true),
    extra: { chatgptCache: { pages: blobs.length, partial: isPartial(blobs) } }
  };
}
