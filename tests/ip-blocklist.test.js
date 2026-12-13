import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalIpBlocklist, parseCidrRanges, parseIpv4ToUint32, rangeContains } from '../src/ip-blocklist.js';
import { checkIpIntelligence } from '../src/invite-intel.js';
import { hashSignal } from '../src/invite-risk.js';
import { Store } from '../src/store.js';

test('parseCidrRanges merges overlapping/adjacent ranges and rangeContains handles IPv4 and ::ffff:', () => {
  const table = parseCidrRanges(`
    # comment
    203.0.113.0/25
    203.0.113.128/25
    198.51.100.42
    invalid-line
  `);
  assert.equal(table.count, 2); // 203.0.113.0/24 merged + 198.51.100.42
  assert.equal(rangeContains(table, parseIpv4ToUint32('203.0.113.200')), true);
  assert.equal(rangeContains(table, parseIpv4ToUint32('::ffff:198.51.100.42')), true);
  assert.equal(rangeContains(table, parseIpv4ToUint32('198.51.100.43')), false);
});

test('LocalIpBlocklist downloads feeds, persists to disk, supports offline reload and custom.txt', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ip-blocklist-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  let failFetch = false;
  const sources = [
    { name: 'vpn', url: 'https://example.test/vpn.txt' },
    { name: 'tor', url: 'https://example.test/tor.txt' },
  ];
  const fetchImpl = async url => {
    if (failFetch) throw new Error('network down');
    if (url.endsWith('vpn.txt')) return new Response('198.51.100.0/24\n', { status: 200 });
    return new Response('203.0.113.7\n', { status: 200 });
  };

  const list1 = new LocalIpBlocklist({ dataDir: dir, sources, fetchImpl });
  t.after(() => list1.stop());
  await list1.init({ waitForInitialRefresh: true });
  assert.equal(list1.check('198.51.100.55').matched, true);
  assert.equal(list1.check('198.51.100.55').source, 'vpn');
  assert.equal(list1.check('203.0.113.7').matched, true);
  assert.equal(list1.check('8.8.8.8').matched, false);

  // Add custom.txt and restart with failing network -> loads cached disk feeds + custom.txt
  await writeFile(path.join(dir, 'ip-blocklists', 'custom.txt'), '45.10.20.0/24\n', 'utf8');
  failFetch = true;
  const list2 = new LocalIpBlocklist({ dataDir: dir, sources, fetchImpl });
  t.after(() => list2.stop());
  await list2.init({ waitForInitialRefresh: true });
  assert.equal(list2.check('198.51.100.55').matched, true);
  assert.equal(list2.check('45.10.20.9').source, 'custom');
  assert.equal(list2.stats().totalRanges, 3);
});

test('checkIpIntelligence uses local blocklist, 24h SQLite cache, and waterfall fallback cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'intel-waterfall-'));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const blocklist = new LocalIpBlocklist({
    dataDir: dir,
    sources: [{ name: 'vpn', url: 'https://example.test/vpn.txt' }],
    fetchImpl: async () => new Response('198.51.100.0/24\n', { status: 200 }),
  });
  t.after(() => blocklist.stop());
  await blocklist.init({ waitForInitialRefresh: true });

  const calls = [];
  let proxycheckDenied = false;
  const fetchImpl = async url => {
    calls.push(url);
    if (url.includes('proxycheck.io')) {
      if (proxycheckDenied) {
        return new Response(JSON.stringify({ status: 'denied', message: 'Daily limit exceeded' }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: 'ok',
        '8.8.4.4': { proxy: 'no', type: 'Residential', risk: 0, provider: 'CleanISP' },
      }), { status: 200 });
    }
    if (url.includes('api.ipapi.is')) {
      return new Response(JSON.stringify({
        is_vpn: true,
        is_proxy: false,
        is_tor: false,
        is_datacenter: true,
        asn: { org: 'Bulletproof Hosting' },
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const config = {
    verify: {
      proxycheckApiKey: 'pc-key',
      ipapiIsApiKey: 'ipapi-key',
    },
  };

  // 1. Local blocklist match -> 0 external calls
  const localHit = await checkIpIntelligence({
    ip: '198.51.100.12',
    ipHash: hashSignal('s', 'ip', '198.51.100.12'),
    config,
    store,
    blocklist,
    fetchImpl,
  });
  assert.equal(localHit.isVpnOrProxy, true);
  assert.equal(localHit.provider, 'local:vpn');
  assert.equal(calls.length, 0);

  // 2. Clean IP -> queries proxycheck once, caches for 24h, second call hits SQLite cache with 0 HTTP calls
  const cleanHash = hashSignal('s', 'ip', '8.8.4.4');
  const first = await checkIpIntelligence({
    ip: '8.8.4.4',
    ipHash: cleanHash,
    config,
    store,
    blocklist,
    fetchImpl,
    now: () => 1_760_000_000_000,
  });
  assert.equal(first.isVpnOrProxy, false);
  assert.equal(first.provider, 'proxycheck');
  assert.equal(first.cached, false);
  assert.equal(calls.length, 1);

  const second = await checkIpIntelligence({
    ip: '8.8.4.4',
    ipHash: cleanHash,
    config,
    store,
    blocklist,
    fetchImpl,
    now: () => 1_760_000_100_000,
  });
  assert.equal(second.isVpnOrProxy, false);
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1);

  // 3. Provider 1 quota denied -> falls through to Provider 2 (ipapi.is) and caches verdict
  proxycheckDenied = true;
  const fallbackIpHash = hashSignal('s', 'ip', '9.9.9.9');
  const fallback = await checkIpIntelligence({
    ip: '9.9.9.9',
    ipHash: fallbackIpHash,
    config,
    store,
    blocklist,
    fetchImpl,
    now: () => 1_760_000_000_000,
  });
  assert.equal(fallback.isVpnOrProxy, true);
  assert.equal(fallback.provider, 'ipapi.is');
  assert.equal(fallback.asnOrg, 'Bulletproof Hosting');
  assert.equal(calls.length, 3); // proxycheck + ipapi.is
});
