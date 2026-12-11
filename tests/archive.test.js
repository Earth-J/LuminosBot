import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MessageFlags } from 'discord.js';
import {
  archiveTicket, collectMessages, componentText, downloadDiscordFile,
  escapeHtml, packArchiveEntries, renderTranscript, safeFilename,
} from '../src/archive.js';

function message(id, extra = {}) {
  return { id: String(id), createdTimestamp: Number(id) * 1000,
    content: `ข้อความ ${id}`, author: { id: '1234', username: 'customer' },
    attachments: new Map(), components: [], embeds: [], ...extra };
}

function channelFor(messages, onFetch = () => {}) {
  return { id: '7000', messages: { fetch: async ({ limit, before }) => {
    onFetch({ limit, before });
    const ordered = [...messages].sort((a, b) => Number(b.id) - Number(a.id));
    return new Map(ordered.filter((item) => !before || BigInt(item.id) < BigInt(before))
      .slice(0, limit).map((item) => [item.id, item]));
  } } };
}

function storeFor() {
  const checkpoints = new Map();
  return { getArchiveUploads: async () => [...checkpoints].map(([key, message_id]) => ({ key, message_id })),
    recordArchiveUpload: async (_ticket, key, messageId) => checkpoints.set(key, messageId), checkpoints };
}

const ticket = { id: 'order-123', user_id: '1234', guild_id: '6000', channel_id: '7000',
  kind: 'order', product: '<script>alert(1)</script>', quantity: '2', created_at: '2026-12-10T00:00:00Z' };

// Archive output deliberately uses ZIP STORE so these assertions inspect the
// actual local ZIP entries without depending on an unzip program on the host.
function zipEntries(buffer) {
  const entries = new Map();
  const eocd = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(eocd), 0x06054b50);
  let offset = buffer.readUInt32LE(eocd + 16);
  const count = buffer.readUInt16LE(eocd + 10);
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    assert.equal(buffer.readUInt16LE(offset + 10), 0, 'ZIP entry must retain original bytes');
    const bytes = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.set(name, buffer.subarray(dataStart, dataStart + bytes));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ticket-archive-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return { dataDir, uploadLimitBytes: 8 * 1024 * 1024, archiveMaxBytes: 16 * 1024 * 1024 };
}

test('transcript escapes customer markup and preserves V2/legacy text', () => {
  assert.equal(escapeHtml('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
  assert.equal(safeFilename('../bad\\name?.png'), '_bad_name_.png');
  assert.equal(safeFilename('...'), 'file');
  const text = componentText([{ type: 17, components: [{ type: 10, content: 'ข้อมูลสินค้า' },
    { type: 1, components: [{ type: 2, label: 'ปิดดีล' }] }] }]);
  assert.match(text, /ข้อมูลสินค้า\n\[ปิดดีล\]/);
  const html = renderTranscript(ticket, [{ id: '1', authorId: '1234', authorName: '<img onerror=alert(1)>',
    createdAt: '2026-12-10', text: '<script>steal()</script>', attachments: [{
      name: 'slip #1%.png', archivePath: 'attachments/slip #1%.png', bytes: 3,
      sha256: 'abc', contentType: 'image/png',
    }], bot: false }]);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img onerror='));
  assert.ok(html.includes('&lt;script&gt;steal()&lt;/script&gt;'));
  assert.ok(!html.includes('<footer>'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('href="attachments/slip%20%231%25.png"'));
});

test('collects all pages in chronological order with exact multiples of 100', async () => {
  let calls = 0;
  const result = await collectMessages(channelFor(Array.from({ length: 200 }, (_, index) => message(index + 1)),
    () => { calls += 1; }));
  assert.equal(result.length, 200);
  assert.equal(calls, 3);
  assert.equal(result[0].id, '1');
  assert.equal(result.at(-1).id, '200');
  await assert.rejects(collectMessages(channelFor(Array.from({ length: 101 }, (_, index) => message(index + 1))), 100), /เกิน 100/);
});

test('download refuses foreign hosts, off-CDN redirects and mismatched bytes', async (t) => {
  const config = await fixture(t);
  const destination = path.join(config.dataDir, 'file.bin');
  const options = { maxBytes: 1024, fetchImpl: async () => { throw new Error('must not fetch'); } };
  await assert.rejects(downloadDiscordFile({ name: 'file', url: 'http://127.0.0.1/private' }, destination, options), /CDN/);
  await assert.rejects(downloadDiscordFile({ name: 'file', url: 'https://cdn.discordapp.com/file' }, destination, {
    maxBytes: 1024, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/file' } }),
  }), /CDN/);
  await assert.rejects(downloadDiscordFile({ name: 'file', size: 9, url: 'https://cdn.discordapp.com/file' }, destination, {
    maxBytes: 1024, fetchImpl: async () => new Response(Buffer.from('hello')),
  }), /ไม่ครบ/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  await assert.rejects(downloadDiscordFile({ name: 'file', url: 'https://cdn.discordapp.com/file' }, destination, {
    maxBytes: 3, fetchImpl: async () => new Response(Buffer.from('hello')),
  }), /ใหญ่เกิน/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
});

test('ZIP planning repeats transcript and refuses any unarchivable attachment', () => {
  const base = [{ name: 'transcript.html', bytes: 1000 }, { name: 'manifest.json', bytes: 500 }];
  const files = Array.from({ length: 4 }, (_, index) => ({ name: `attachments/${index}.png`, bytes: 3000 }));
  const groups = packArchiveEntries(base, files, 10000);
  assert.equal(groups.length, 4);
  assert.ok(groups.every((group) => group[0].name === 'transcript.html' && group[1].name === 'manifest.json'));
  assert.throws(() => packArchiveEntries(base, [{ name: 'large.png', bytes: 10000 }], 10000), /ใหญ่เกิน/);
});

test('archives full chat, original attachment bytes and valid Components V2 log payload', async (t) => {
  const config = await fixture(t);
  const originalFetch = globalThis.fetch;
  const slip = Buffer.from([137, 80, 78, 71, 0, 1, 2, 255]);
  globalThis.fetch = async () => new Response(slip);
  t.after(() => { globalThis.fetch = originalFetch; });
  const attachments = new Map([['9000', { id: '9000', name: '../สลิป.png', size: slip.length,
    contentType: 'image/png', url: 'https://cdn.discordapp.com/attachments/a/b/slip.png' }]]);
  const messages = [message(1, { content: '<script>customer()</script>', attachments }),
    message(2, { components: [{ type: 17, components: [{ type: 10, content: 'Container text' }] }],
      embeds: [{ title: 'Legacy title', description: 'Legacy description' }] })];
  const sent = [];
  const logChannel = { id: '8000', guildId: '6000', send: async (payload) => {
    sent.push(payload); return { id: String(sent.length) };
  } };
  const store = storeFor();
  const result = await archiveTicket({ channel: channelFor(messages), ticket, store, config, logChannel });
  assert.equal(result.messageCount, 2);
  assert.equal(result.attachmentCount, 1);
  assert.equal(result.files.length, 1);
  assert.equal(sent[0].flags, MessageFlags.IsComponentsV2);
  assert.equal(sent[0].content, undefined);
  assert.equal(sent[0].embeds, undefined);
  assert.equal(sent[0].components[0].toJSON().accent_color, undefined);
  assert.deepEqual(sent[0].allowedMentions, { parse: [] });
  assert.equal(sent[0].components[0].toJSON().components.at(-1).type, 13);
  const entries = zipEntries(await readFile(result.files[0].attachment));
  assert.equal(entries.size, 3);
  const manifest = JSON.parse(entries.get('manifest.json').toString());
  assert.equal(manifest.attribution, undefined);
  assert.equal(manifest.messages[1].text.includes('Container text'), true);
  assert.equal(manifest.messages[1].text.includes('Legacy title'), true);
  assert.deepEqual(entries.get(manifest.messages[0].attachments[0].archivePath), slip);
  assert.equal(manifest.messages[0].attachments[0].name, '_สลิป.png');
  assert.equal(entries.get('transcript.html').toString().includes('<script>customer()'), false);
  assert.equal(store.checkpoints.size, 1);
  assert.ok((await stat(result.files[0].attachment)).size <= config.uploadLimitBytes);
});

test('retry uses complete snapshot and does not resend checkpointed ZIPs', async (t) => {
  const config = await fixture(t);
  let fetches = 0;
  const channel = channelFor([message(1)], () => { fetches += 1; });
  const store = storeFor();
  let sends = 0;
  const logChannel = { id: '8000', guildId: '6000', messages: { fetch: async () => new Map() }, send: async (payload) => {
    sends += 1;
    if (sends === 1) throw new Error('temporary log failure');
    logChannel.messages.fetch = async (input) => typeof input === 'string'
      ? { id: 'sent-1', ...payload } : new Map([['sent-1', { id: 'sent-1', ...payload }]]);
    return { id: 'sent-1' };
  } };
  await assert.rejects(archiveTicket({ channel, ticket, store, config, logChannel }), /temporary/);
  assert.equal(fetches, 1);
  const result = await archiveTicket({ channel, ticket, store, config, logChannel });
  assert.equal(result.messageCount, 1);
  await archiveTicket({ channel, ticket, store, config, logChannel });
  assert.equal(fetches, 1);
  assert.equal(sends, 2);
});

test('lost Discord send response is reconciled before a retry and null-channel recovery works', async (t) => {
  const config = await fixture(t);
  const store = storeFor();
  let sends = 0;
  const accepted = new Map();
  const logChannel = { id: '8000', guildId: '6000', messages: {
    fetch: async (input) => typeof input === 'string' ? accepted.get(input) : accepted,
  }, send: async (payload) => {
    sends += 1;
    accepted.set('lost-1', { id: 'lost-1', createdTimestamp: Date.now(), ...payload });
    throw new Error('connection lost after Discord accepted the upload');
  } };
  await assert.rejects(archiveTicket({ channel: channelFor([message(1)]), ticket, store, config, logChannel }), /connection lost/);
  assert.equal(store.checkpoints.size, 0);
  const restored = await archiveTicket({ channel: null, ticket, store, config, logChannel });
  assert.equal(restored.messageCount, 1);
  assert.equal(restored.files.length, 1);
  assert.equal(store.checkpoints.size, 1);
  assert.equal(sends, 1);
  await archiveTicket({ channel: null, ticket, store, config, logChannel });
  assert.equal(sends, 1);
});

test('null-channel recovery refuses a missing snapshot', async (t) => {
  const config = await fixture(t);
  await assert.rejects(archiveTicket({ channel: null, ticket, store: storeFor(), config,
    logChannel: { id: '8000', guildId: '6000', send: async () => { throw new Error('must not send'); } } }), /กู้คืนไม่ได้/);
});

test('missing or corrupted completed artifacts stop closure before log writes', async (t) => {
  const config = await fixture(t);
  const store = storeFor();
  let sends = 0;
  const logChannel = { id: '8000', guildId: '6000', send: async () => { sends += 1; return { id: 'saved' }; } };
  const args = { channel: channelFor([message(1)]), ticket, store, config, logChannel };
  const result = await archiveTicket(args);
  const snapshot = JSON.parse(await readFile(path.join(result.archiveDir, 'complete.json'), 'utf8'));
  const transcript = path.join(result.archiveDir, snapshot.artifacts[0].relativePath);
  await writeFile(transcript, 'tampered');
  await assert.rejects(archiveTicket(args), /เสียหาย/);
  await unlink(transcript);
  await assert.rejects(archiveTicket(args), /หายหรืออ่านไม่ได้/);
  assert.equal(sends, 1);
});

test('oversized attachment leaves no complete snapshot and does not upload', async (t) => {
  const config = { ...await fixture(t), uploadLimitBytes: 20000 };
  const attachments = new Map([['9000', { id: '9000', name: 'huge.png', size: 100000,
    contentType: 'image/png', url: 'https://cdn.discordapp.com/attachments/a/b/huge.png' }]]);
  let sent = false;
  const logChannel = { id: '8000', guildId: '6000', send: async () => { sent = true; return { id: 'bad' }; } };
  await assert.rejects(archiveTicket({ channel: channelFor([message(1, { attachments })]), ticket,
    store: storeFor(), config, logChannel }), /ใหญ่เกิน/);
  assert.equal(sent, false);
  await assert.rejects(stat(path.join(config.dataDir, 'archives', ticket.id, 'complete.json')), { code: 'ENOENT' });
});
