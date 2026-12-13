import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeIp } from './invite-risk.js';

export const DEFAULT_BLOCKLIST_SOURCES = Object.freeze([
  { name: 'x4bnet_vpn_dc', url: 'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/output/vpn/ipv4.txt' },
  { name: 'tor_exit', url: 'https://check.torproject.org/torbulkexitlist' },
]);

const MAX_FEED_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;

export function parseIpv4ToUint32(ip) {
  const clean = normalizeIp(ip);
  const parts = clean.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

export function parseCidrRanges(text) {
  const ranges = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0].trim();
    if (!line) continue;
    const slash = line.indexOf('/');
    if (slash === -1) {
      const ipInt = parseIpv4ToUint32(line);
      if (ipInt !== null) ranges.push([ipInt, ipInt]);
      continue;
    }
    const ipPart = line.slice(0, slash).trim();
    const prefixPart = line.slice(slash + 1).trim();
    if (!/^\d{1,2}$/.test(prefixPart)) continue;
    const prefix = Number(prefixPart);
    if (prefix < 0 || prefix > 32) continue;
    const ipInt = parseIpv4ToUint32(ipPart);
    if (ipInt === null) continue;
    if (prefix === 0) {
      ranges.push([0, 0xFFFFFFFF]);
    } else if (prefix === 32) {
      ranges.push([ipInt, ipInt]);
    } else {
      const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0;
      const start = (ipInt & mask) >>> 0;
      const end = (start | (~mask >>> 0)) >>> 0;
      ranges.push([start, end]);
    }
  }

  if (!ranges.length) {
    return { starts: new Uint32Array(0), ends: new Uint32Array(0), count: 0 };
  }

  ranges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const [start, end] = ranges[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }

  const starts = new Uint32Array(merged.length);
  const ends = new Uint32Array(merged.length);
  for (let i = 0; i < merged.length; i++) {
    starts[i] = merged[i][0];
    ends[i] = merged[i][1];
  }
  return { starts, ends, count: merged.length };
}

export function rangeContains(table, ipInt) {
  if (!table || !table.count || ipInt === null || ipInt === undefined) return false;
  let lo = 0;
  let hi = table.count - 1;
  const { starts, ends } = table;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = starts[mid];
    if (ipInt < s) {
      hi = mid - 1;
    } else if (ipInt > ends[mid]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export class LocalIpBlocklist {
  constructor({
    dataDir,
    sources = DEFAULT_BLOCKLIST_SOURCES,
    fetchImpl = fetch,
    refreshIntervalMs = 12 * 3_600_000,
    enabled = true,
    now = () => Date.now(),
  }) {
    this.dir = path.join(dataDir, 'ip-blocklists');
    this.sources = sources;
    this.fetch = fetchImpl;
    this.refreshIntervalMs = refreshIntervalMs;
    this.enabled = Boolean(enabled);
    this.now = now;
    this.tables = new Map();
    this.meta = {};
    this.timer = null;
  }

  loadFromDisk() {
    mkdirSync(this.dir, { recursive: true });
    const metaPath = path.join(this.dir, 'meta.json');
    if (existsSync(metaPath)) {
      try { this.meta = JSON.parse(readFileSync(metaPath, 'utf8')) || {}; }
      catch { this.meta = {}; }
    }

    const names = [...this.sources.map(s => s.name), 'custom'];
    for (const name of names) {
      const filePath = path.join(this.dir, `${name}.txt`);
      if (!existsSync(filePath)) continue;
      try {
        const table = parseCidrRanges(readFileSync(filePath, 'utf8'));
        if (table.count > 0) this.tables.set(name, table);
      } catch { /* ignore unreadable file */ }
    }
  }

  async refresh() {
    if (!this.enabled) return { updated: [], failed: [], totalRanges: this.stats().totalRanges };
    mkdirSync(this.dir, { recursive: true });
    const updated = [];
    const failed = [];
    const ts = this.now();

    for (const source of this.sources) {
      try {
        const response = await this.fetch(source.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!response.ok) {
          failed.push({ name: source.name, error: `HTTP ${response.status}` });
          continue;
        }
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > MAX_FEED_BYTES) {
          failed.push({ name: source.name, error: 'Feed exceeds 8 MiB limit' });
          continue;
        }
        const text = buf.toString('utf8');
        const table = parseCidrRanges(text);
        if (!table.count) {
          failed.push({ name: source.name, error: 'Feed contained 0 valid CIDR/IP ranges' });
          continue;
        }
        const target = path.join(this.dir, `${source.name}.txt`);
        const tmp = `${target}.tmp`;
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, target);
        this.tables.set(source.name, table);
        this.meta[source.name] = { updatedAt: ts, ranges: table.count };
        updated.push(source.name);
      } catch (error) {
        failed.push({ name: source.name, error: error.message });
      }
    }

    const metaPath = path.join(this.dir, 'meta.json');
    const metaTmp = `${metaPath}.tmp`;
    writeFileSync(metaTmp, JSON.stringify(this.meta, null, 2), 'utf8');
    renameSync(metaTmp, metaPath);

    return { updated, failed, totalRanges: this.stats().totalRanges };
  }

  async init({ waitForInitialRefresh = false } = {}) {
    this.loadFromDisk();
    if (!this.enabled) return this.stats();

    const ts = this.now();
    const needsRefresh = this.sources.some(source => {
      if (!this.tables.has(source.name)) return true;
      const last = Number(this.meta?.[source.name]?.updatedAt || 0);
      return (ts - last) >= this.refreshIntervalMs;
    });

    if (needsRefresh) {
      const pending = this.refresh().catch(error => {
        console.warn('Local IP blocklist refresh warning:', error.message);
      });
      if (waitForInitialRefresh) await pending;
    }

    if (!this.timer && this.refreshIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.refresh().catch(error => console.warn('Scheduled IP blocklist refresh failed:', error.message));
      }, this.refreshIntervalMs);
      this.timer.unref();
    }

    return this.stats();
  }

  check(ip) {
    if (!this.enabled) return { matched: false, source: null };
    const ipInt = parseIpv4ToUint32(ip);
    if (ipInt === null) return { matched: false, source: null };
    for (const [name, table] of this.tables) {
      if (rangeContains(table, ipInt)) {
        return { matched: true, source: name };
      }
    }
    return { matched: false, source: null };
  }

  stats() {
    let totalRanges = 0;
    const sources = [];
    for (const [name, table] of this.tables) {
      totalRanges += table.count;
      sources.push({
        name,
        ranges: table.count,
        updatedAt: this.meta?.[name]?.updatedAt ?? null,
      });
    }
    return { enabled: this.enabled, totalRanges, sources };
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
