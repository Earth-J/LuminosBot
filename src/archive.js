import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { AttachmentBuilder, ContainerBuilder, FileBuilder, MessageFlags, TextDisplayBuilder } from 'discord.js';
import { icon } from './emojis.js';

const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const DEFAULT_UPLOAD_LIMIT = 8 * 1024 * 1024;
// Keep each multipart request below Discord's 25 MiB request-body ceiling.
const MAX_UPLOAD_LIMIT = 20 * 1024 * 1024;

export function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function safeFilename(value = 'file') {
  const name = String(value).normalize('NFKC')
    .replace(/[\\/<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/\.+/g, '.').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100);
  return name || 'file';
}

function safeKey(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
}

function positiveInteger(value, fallback, name) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1) throw new Error(`${name} ต้องเป็นจำนวนเต็มบวก`);
  return result;
}

function asArray(collection) {
  if (!collection) return [];
  return Array.isArray(collection) ? collection : [...collection.values()];
}

function serializable(component) {
  return typeof component?.toJSON === 'function' ? component.toJSON() : component;
}

export function componentText(components = []) {
  const text = [];
  for (const raw of components) {
    const component = serializable(raw);
    if (!component) continue;
    if (component.content) text.push(component.content);
    if (component.label) text.push(`[${component.label}]`);
    if (component.description) text.push(component.description);
    if (component.placeholder) text.push(component.placeholder);
    if (component.components) text.push(componentText(component.components));
    if (component.accessory) text.push(componentText([component.accessory]));
    if (component.component) text.push(componentText([component.component]));
    for (const item of component.items ?? []) {
      if (item.description) text.push(item.description);
      if (item.media?.url) text.push(item.media.url);
    }
    if (component.file?.url) text.push(component.file.url);
    if (component.media?.url) text.push(component.media.url);
  }
  return text.filter(Boolean).join('\n');
}

function embedText(embeds = []) {
  return embeds.map((raw) => {
    const embed = serializable(raw);
    return [embed.author?.name, embed.title, embed.description,
      ...(embed.fields ?? []).map((field) => `${field.name}\n${field.value}`),
      embed.footer?.text, embed.image?.url, embed.thumbnail?.url,
    ].filter(Boolean).join('\n');
  }).filter(Boolean).join('\n');
}

export async function collectMessages(channel, maxMessages = 10000) {
  positiveInteger(maxMessages, 10000, 'archiveMaxMessages');
  const messages = new Map();
  let before;
  for (let pageNumber = 0; pageNumber <= Math.ceil(maxMessages / 100); pageNumber += 1) {
    const page = asArray(await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }));
    if (page.length === 0) return [...messages.values()].sort(compareMessages);
    for (const message of page) messages.set(message.id, message);
    if (messages.size > maxMessages) {
      throw new Error(`แชทเกิน ${maxMessages} ข้อความ: เพิ่ม ARCHIVE_MAX_MESSAGES แล้วปิดดีลอีกครั้ง`);
    }
    const oldest = page.reduce((result, message) => compareMessages(message, result) < 0 ? message : result);
    if (oldest.id === before) throw new Error('อ่านประวัติแชทไม่คืบหน้า จึงยังปิดห้องไม่ได้');
    before = oldest.id;
    if (page.length < 100) return [...messages.values()].sort(compareMessages);
  }
  throw new Error('อ่านประวัติแชทไม่ครบ จึงยังปิดห้องไม่ได้');
}

function compareMessages(first, second) {
  const timestamp = (first.createdTimestamp ?? 0) - (second.createdTimestamp ?? 0);
  if (timestamp) return timestamp;
  if (/^\d+$/.test(String(first.id)) && /^\d+$/.test(String(second.id))) {
    return BigInt(first.id) < BigInt(second.id) ? -1 : BigInt(first.id) > BigInt(second.id) ? 1 : 0;
  }
  return String(first.id).localeCompare(String(second.id));
}

function checkedCdnUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !CDN_HOSTS.has(url.hostname)
      || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('ไฟล์แนบต้องอยู่บน Discord CDN ที่อนุญาตเท่านั้น');
  }
  return url;
}

export async function downloadDiscordFile(attachment, destination, {
  maxBytes, timeoutMs = 30000, fetchImpl = globalThis.fetch,
}) {
  positiveInteger(maxBytes, DEFAULT_UPLOAD_LIMIT, 'maxBytes');
  positiveInteger(timeoutMs, 30000, 'timeoutMs');
  const expected = attachment.size;
  if (Number.isSafeInteger(expected) && expected > maxBytes) {
    throw new Error(`ไฟล์ ${safeFilename(attachment.name)} ใหญ่เกินขนาดที่จัดเก็บได้`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('ดาวน์โหลดไฟล์แนบหมดเวลา')), timeoutMs);
  timer.unref?.();
  let handle;
  let opened = false;
  try {
    let url = checkedCdnUrl(attachment.url);
    let response;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      response = await fetchImpl(url, { signal: controller.signal, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel?.();
      if (!location || redirects === 3) throw new Error('ไฟล์แนบเปลี่ยนเส้นทางมากเกินไป');
      url = checkedCdnUrl(new URL(location, url).href);
    }
    if (!response.ok) throw new Error(`ดาวน์โหลด ${safeFilename(attachment.name)} ไม่สำเร็จ (HTTP ${response.status})`);
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel?.();
      throw new Error(`ไฟล์ ${safeFilename(attachment.name)} ใหญ่เกินขนาดที่จัดเก็บได้`);
    }
    handle = await open(destination, 'wx');
    opened = true;
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      controller.signal.throwIfAborted();
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        controller.abort();
        throw new Error(`ไฟล์ ${safeFilename(attachment.name)} ใหญ่เกินขนาดที่จัดเก็บได้`);
      }
      hash.update(buffer);
      await handle.writeFile(buffer);
    }
    controller.signal.throwIfAborted();
    if (Number.isSafeInteger(expected) && expected !== bytes) {
      throw new Error(`ไฟล์ ${safeFilename(attachment.name)} ดาวน์โหลดไม่ครบ (${bytes}/${expected} bytes)`);
    }
    return { bytes, sha256: hash.digest('hex') };
  } catch (error) {
    if (handle) { await handle.close(); handle = null; }
    if (opened) await unlink(destination).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (handle) await handle.close();
  }
}

function messageRecord(message) {
  return {
    id: message.id,
    authorId: message.author?.id ?? 'unknown',
    authorName: message.member?.displayName ?? message.author?.globalName ?? message.author?.username ?? 'ระบบ',
    bot: Boolean(message.author?.bot),
    createdAt: new Date(message.createdTimestamp ?? 0).toISOString(),
    editedAt: message.editedTimestamp ? new Date(message.editedTimestamp).toISOString() : null,
    replyTo: message.reference?.messageId ?? null,
    text: [message.content, componentText(message.components), embedText(message.embeds)].filter(Boolean).join('\n\n'),
    attachments: [],
  };
}

export function renderTranscript(ticket, messages) {
  const rows = messages.map((message) => {
    const files = message.attachments.map((file) => {
      const href = file.archivePath.split('/').map(encodeURIComponent).join('/');
      const image = /^image\/(png|jpeg|gif|webp)$/i.test(file.contentType ?? '')
        ? `<a href="${escapeHtml(href)}"><img loading="lazy" src="${escapeHtml(href)}" alt="${escapeHtml(file.name)}"></a>` : '';
      return `<li><a href="${escapeHtml(href)}" download>${escapeHtml(file.name)}</a> (${file.bytes} bytes)<code>SHA-256: ${escapeHtml(file.sha256)}</code>${image}</li>`;
    }).join('');
    return `<article id="message-${escapeHtml(message.id)}"><header><strong>${escapeHtml(message.authorName)}</strong> <span>${escapeHtml(message.authorId)}${message.bot ? ' · บอท' : ''}</span><time>${escapeHtml(message.createdAt)}</time></header>${message.replyTo ? `<p>ตอบกลับข้อความ ${escapeHtml(message.replyTo)}</p>` : ''}<pre>${escapeHtml(message.text || '(ไม่มีข้อความ)')}</pre>${message.editedAt ? `<p>แก้ไขล่าสุด: ${escapeHtml(message.editedAt)}</p>` : ''}${files ? `<ul>${files}</ul>` : ''}</article>`;
  }).join('\n');
  return `<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>ประวัติ Ticket ${escapeHtml(ticket.id)}</title><style>body{font:16px/1.65 system-ui,sans-serif;background:#f3f4f8;color:#202534;max-width:980px;margin:32px auto;padding:0 20px}h1{font-size:26px}article,.summary{background:white;border:1px solid #dce1e9;border-radius:12px;padding:18px;margin:16px 0}header{display:flex;gap:10px;flex-wrap:wrap}header span,time,footer{color:#5c6472;font-size:13px}time{margin-left:auto}pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}img{display:block;max-width:min(100%,600px);max-height:700px;margin:12px 0}a{color:#2455aa;overflow-wrap:anywhere}code{display:block;font-size:11px;overflow-wrap:anywhere}ul{padding-left:20px}</style></head><body><h1>ประวัติการซื้อขาย / Ticket</h1><section class="summary"><p>รหัส: ${escapeHtml(ticket.id)}<br>ลูกค้า: ${escapeHtml(ticket.user_id)}<br>รายการ: ${escapeHtml(ticket.product ?? 'สอบถาม / แจ้งปัญหา')}<br>จำนวน: ${escapeHtml(ticket.quantity ?? '-')}<br>เปิดเมื่อ: ${escapeHtml(ticket.created_at)}<br>ข้อความ: ${messages.length}</p><p>หากมี ZIP หลายส่วน ให้แตกไฟล์ทุกส่วนลงโฟลเดอร์เดียวกันก่อนเปิด transcript.html เพื่อแสดงไฟล์แนบทั้งหมด</p><p>ประวัตินี้เก็บข้อความที่ยังอยู่ในห้อง ณ เวลาปิดดีล ข้อความหรือไฟล์ที่ถูกลบก่อนหน้านั้นไม่อยู่ในบันทึก</p></section>${rows}</body></html>`;
}

async function zipFiles(destination, entries) {
  await new Promise((resolve, reject) => {
    const output = createWriteStream(destination, { flags: 'wx' });
    const zip = new ZipArchive({ store: true });
    const fail = (error) => { zip.abort(); output.destroy(); reject(error); };
    output.on('close', resolve);
    output.on('error', fail);
    zip.on('error', fail);
    zip.on('warning', fail);
    zip.pipe(output);
    for (const entry of entries) zip.file(entry.absolutePath, { name: entry.name, date: new Date('2000-01-01T00:00:00Z') });
    zip.finalize().catch(fail);
  });
}

function estimatedZipBytes(entries) {
  return 1024 + entries.reduce((total, entry) => total + entry.bytes + 512 + 4 * Buffer.byteLength(entry.name), 0);
}

export function packArchiveEntries(baseEntries, attachments, limitBytes) {
  if (estimatedZipBytes(baseEntries) > limitBytes) {
    throw new Error('ประวัติแชทและรายการไฟล์ใหญ่เกินหนึ่งไฟล์แนบ Discord: เพิ่ม UPLOAD_LIMIT_MB ก่อนปิดดีล');
  }
  const groups = [];
  let current = [...baseEntries];
  for (const entry of attachments) {
    if (estimatedZipBytes([...baseEntries, entry]) > limitBytes) {
      throw new Error(`ไฟล์ ${safeFilename(entry.name)} รวมประวัติแล้วใหญ่เกินหนึ่งไฟล์แนบ Discord จึงยังไม่ลบห้อง`);
    }
    if (estimatedZipBytes([...current, entry]) > limitBytes) {
      groups.push(current);
      current = [...baseEntries];
    }
    current.push(entry);
  }
  groups.push(current);
  return groups;
}

function childPath(root, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) throw new Error('ตำแหน่งไฟล์บันทึกไม่ถูกต้อง');
  const resolved = path.resolve(root, relativePath);
  if (!resolved.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('ตำแหน่งไฟล์บันทึกอยู่นอกโฟลเดอร์');
  return resolved;
}

async function digestFile(filename) {
  const handle = await open(filename, 'r');
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of handle.createReadStream()) { hash.update(chunk); bytes += chunk.length; }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

async function verifySnapshot(snapshot, archiveDir, ticket, uploadLimitBytes) {
  if (snapshot.version !== 1 || snapshot.ticketId !== ticket.id || snapshot.channelId !== ticket.channel_id
      || !Array.isArray(snapshot.artifacts) || !Array.isArray(snapshot.parts) || snapshot.parts.length === 0) {
    throw new Error('บันทึก Ticket เดิมไม่สมบูรณ์ จึงยังไม่ลบห้อง');
  }
  for (const artifact of snapshot.artifacts) {
    let current;
    try { current = await digestFile(childPath(archiveDir, artifact.relativePath)); }
    catch { throw new Error('ไฟล์บันทึก Ticket เดิมหายหรืออ่านไม่ได้ จึงยังไม่ลบห้อง'); }
    if (current.bytes !== artifact.bytes || current.sha256 !== artifact.sha256) {
      throw new Error('ไฟล์บันทึก Ticket เดิมเสียหาย จึงยังไม่ลบห้อง');
    }
  }
  for (const part of snapshot.parts) {
    if (part.bytes > uploadLimitBytes
        || !snapshot.artifacts.some((item) => item.relativePath === part.relativePath && item.sha256 === part.sha256)) {
      throw new Error('ไฟล์ ZIP เดิมเกินขนาดหรือไม่สมบูรณ์ จึงยังไม่ลบห้อง');
    }
  }
}

async function readJson(filename, fallback) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function writeJsonAtomic(filename, value) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { flag: 'wx' });
  await rename(temporary, filename);
}

function hasMarker(message, marker) {
  return [message?.content, componentText(message?.components)].filter(Boolean).join('\n').includes(marker);
}

async function knownUpload(logChannel, messageId, marker) {
  if (!logChannel.messages?.fetch) return null;
  try {
    const message = await logChannel.messages.fetch(messageId);
    return hasMarker(message, marker) ? message : null;
  } catch (error) {
    if (error.code === 10008 || error.status === 404) return null;
    throw error;
  }
}

async function reconcilePendingUpload(logChannel, attempt, marker) {
  if (!logChannel.messages?.fetch) throw new Error('ยังตรวจสอบผลการส่ง Log ครั้งก่อนไม่ได้ จึงยังไม่ส่งซ้ำหรือลบห้อง');
  if (attempt.messageId) {
    const known = await knownUpload(logChannel, attempt.messageId, marker);
    if (known) return known;
  }
  let before;
  // The journal timestamps the first attempt before sending. Reconcile every
  // message since that moment after a lost response or a database write failure.
  const oldestTime = attempt.attemptedAt - 5 * 60 * 1000;
  for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
    const page = asArray(await logChannel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }));
    for (const message of page) if (hasMarker(message, marker)) return message;
    if (page.length < 100) return null;
    const oldest = page.reduce((result, message) => compareMessages(message, result) < 0 ? message : result);
    const timestamp = oldest.createdTimestamp
      ?? (/^\d+$/.test(String(oldest.id)) ? Number((BigInt(oldest.id) >> 22n) + 1420070400000n) : 0);
    if (timestamp < oldestTime) return null;
    if (oldest.id === before) throw new Error('อ่าน Log ไม่คืบหน้า จึงยังไม่ส่งซ้ำหรือลบห้อง');
    before = oldest.id;
  }
  throw new Error('Log หลังการส่งครั้งก่อนเกิน 10000 ข้อความ จึงยังไม่ส่งซ้ำหรือลบห้อง');
}

async function makeSnapshot(channel, ticket, archiveDir, config) {
  const messages = await collectMessages(channel, config.archiveMaxMessages);
  const attempt = `snapshot-${randomUUID()}`;
  const workingDir = childPath(archiveDir, attempt);
  await mkdir(path.join(workingDir, 'attachments'), { recursive: true });
  const records = [];
  const attachments = [];
  let totalBytes = 0;
  for (const message of messages) {
    const record = messageRecord(message);
    for (const attachment of asArray(message.attachments)) {
      const name = safeFilename(attachment.name);
      const archivePath = `attachments/${safeKey(`${message.id}:${attachment.id}`)}-${name}`;
      const absolutePath = childPath(workingDir, archivePath);
      const remaining = config.archiveMaxBytes - totalBytes;
      if (remaining < 1) throw new Error('ไฟล์แนบรวมเกิน ARCHIVE_MAX_MB จึงยังไม่ลบห้อง');
      const saved = await downloadDiscordFile(attachment, absolutePath, {
        maxBytes: Math.min(config.uploadLimitBytes, remaining), timeoutMs: config.archiveDownloadTimeoutMs,
      });
      totalBytes += saved.bytes;
      const metadata = { id: attachment.id, messageId: message.id, name, archivePath,
        contentType: attachment.contentType ?? null, ...saved };
      record.attachments.push(metadata);
      attachments.push({ absolutePath, name: archivePath, ...saved });
    }
    records.push(record);
  }
  const manifest = { schemaVersion: 1, ticket, exportedAt: new Date().toISOString(),
    messageCount: records.length, attachmentCount: attachments.length, messages: records };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const htmlBytes = Buffer.from(renderTranscript(ticket, records));
  if (totalBytes + manifestBytes.length + htmlBytes.length > config.archiveMaxBytes) {
    throw new Error('บันทึกรวมเกิน ARCHIVE_MAX_MB จึงยังไม่ลบห้อง');
  }
  const baseEntries = [];
  for (const [name, data] of [['transcript.html', htmlBytes], ['manifest.json', manifestBytes]]) {
    const absolutePath = path.join(workingDir, name);
    await writeFile(absolutePath, data, { flag: 'wx' });
    baseEntries.push({ name, absolutePath, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  }
  const groups = packArchiveEntries(baseEntries, attachments, config.uploadLimitBytes);
  const parts = [];
  for (let index = 0; index < groups.length; index += 1) {
    const name = `ticket-${ticket.id}-part-${index + 1}.zip`;
    const absolutePath = path.join(workingDir, name);
    await zipFiles(absolutePath, groups[index]);
    const metadata = await digestFile(absolutePath);
    if (metadata.bytes > config.uploadLimitBytes) throw new Error('ไฟล์ ZIP เกินขนาด Discord จึงยังไม่ลบห้อง');
    parts.push({ name, relativePath: `${attempt}/${name}`, ...metadata });
  }
  const artifacts = [...baseEntries, ...attachments].map((entry) => ({
    relativePath: `${attempt}/${entry.name}`, bytes: entry.bytes, sha256: entry.sha256,
  }));
  artifacts.push(...parts.map(({ relativePath, bytes, sha256 }) => ({ relativePath, bytes, sha256 })));
  const snapshot = { version: 1, ticketId: ticket.id, channelId: ticket.channel_id,
    messageCount: records.length, attachmentCount: attachments.length, parts, artifacts };
  const temporary = path.join(archiveDir, `complete-${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(snapshot, null, 2), { flag: 'wx' });
  await rename(temporary, path.join(archiveDir, 'complete.json'));
  return snapshot;
}

export async function archiveTicket({ channel, ticket, store, config, logChannel }) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(String(ticket.id))) throw new Error('รหัส Ticket ไม่ถูกต้อง');
  if (channel && String(channel.id) !== String(ticket.channel_id)) throw new Error('ห้อง Ticket ไม่ตรงกับบันทึก');
  if (!logChannel?.send || String(logChannel.id) === String(ticket.channel_id)
      || String(logChannel.guildId ?? logChannel.guild?.id) !== String(ticket.guild_id)) {
    throw new Error('ห้อง Log ไม่ถูกต้อง จึงยังไม่ลบ Ticket');
  }
  const settings = {
    ...config,
    uploadLimitBytes: Math.min(MAX_UPLOAD_LIMIT, positiveInteger(config.uploadLimitBytes, DEFAULT_UPLOAD_LIMIT, 'uploadLimitBytes')),
    archiveMaxMessages: positiveInteger(config.archiveMaxMessages, 10000, 'archiveMaxMessages'),
    archiveMaxBytes: positiveInteger(config.archiveMaxBytes, 512 * 1024 * 1024, 'archiveMaxBytes'),
    archiveDownloadTimeoutMs: positiveInteger(config.archiveDownloadTimeoutMs, 30000, 'archiveDownloadTimeoutMs'),
  };
  const archiveDir = path.resolve(config.dataDir, 'archives', String(ticket.id));
  await mkdir(archiveDir, { recursive: true });
  let snapshot;
  try { snapshot = JSON.parse(await readFile(path.join(archiveDir, 'complete.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('อ่านบันทึก Ticket เดิมไม่สำเร็จ จึงยังไม่ลบห้อง', { cause: error }); }
  if (snapshot) await verifySnapshot(snapshot, archiveDir, ticket, settings.uploadLimitBytes);
  else {
    if (!channel) throw new Error('ไม่พบห้องหรือบันทึก Ticket ที่สมบูรณ์ จึงกู้คืนไม่ได้');
    snapshot = await makeSnapshot(channel, ticket, archiveDir, settings);
  }
  const journalPath = path.join(archiveDir, 'uploads.json');
  const journal = await readJson(journalPath, {});
  const uploaded = new Map((await store.getArchiveUploads(ticket.id)).map((upload) => [upload.key, upload.message_id]));
  for (let index = 0; index < snapshot.parts.length; index += 1) {
    const part = snapshot.parts[index];
    const key = `archive:${part.name}:${part.sha256}`;
    const marker = `ARCHIVE:${ticket.id}:${part.sha256}`;
    if (uploaded.has(key)) {
      if (!logChannel.messages?.fetch) continue;
      if (await knownUpload(logChannel, uploaded.get(key), marker)) continue;
    }
    const prior = journal[key];
    if (prior?.channelId === logChannel.id) {
      const recovered = await reconcilePendingUpload(logChannel, prior, marker);
      if (recovered) {
        await store.recordArchiveUpload(ticket.id, key, recovered.id);
        journal[key] = { ...prior, messageId: recovered.id };
        await writeJsonAtomic(journalPath, journal);
        continue;
      }
    }
    journal[key] = { channelId: logChannel.id, attemptedAt: Date.now(), messageId: null };
    await writeJsonAtomic(journalPath, journal);
    const container = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `## ${icon(config,'archive')} Ticket Archive / บันทึก Ticket ${ticket.id}\nลูกค้า / Customer: <@${ticket.user_id}> · ส่วน / Part ${index + 1}/${snapshot.parts.length}\n${snapshot.messageCount} ข้อความ / messages · ${snapshot.attachmentCount} ไฟล์แนบ / attachments\nแตก ZIP ทุกส่วนลงโฟลเดอร์เดียวกันเพื่อดูสลิปทั้งหมด\nExtract all ZIP parts into the same folder to view every attachment.\n-# ${marker}`,
      ))
      .addFileComponents(new FileBuilder().setURL(`attachment://${part.name}`));
    const sent = await logChannel.send({
      flags: MessageFlags.IsComponentsV2,
      components: [container],
      files: [new AttachmentBuilder(childPath(archiveDir, part.relativePath), { name: part.name })],
      allowedMentions: { parse: [] },
      nonce: BigInt(`0x${safeKey(`${ticket.id}:${key}`).slice(0, 15)}`).toString(),
      enforceNonce: true,
    });
    if (!sent?.id) throw new Error('Discord ไม่ยืนยันการบันทึก Log จึงยังไม่ลบห้อง');
    journal[key].messageId = sent.id;
    await writeJsonAtomic(journalPath, journal);
    await store.recordArchiveUpload(ticket.id, key, sent.id);
  }
  return {
    files: snapshot.parts.map((part) => ({ attachment: childPath(archiveDir, part.relativePath), name: part.name })),
    messageCount: snapshot.messageCount, attachmentCount: snapshot.attachmentCount, archiveDir,
  };
}
