import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { InviteService } from '../src/invite-service.js';
import { createVerifyServer, extractClientIp } from '../src/verify-server.js';

const GUILD_ID = '111111111111111111';
const INVITER_ID = '333333333333333333';
const USER_ID = '444444444444444444';

test('extractClientIp respects trustProxy settings', () => {
  const req = {
    socket: { remoteAddress: '10.0.0.2' },
    headers: {
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '203.0.113.5, 198.51.100.7',
    },
  };
  assert.equal(extractClientIp(req, 'false'), '10.0.0.2');
  assert.equal(extractClientIp(req, 'cloudflare'), '198.51.100.7');
  assert.equal(extractClientIp(req, 'true'), '198.51.100.7');
  assert.equal(extractClientIp(req, '2'), '203.0.113.5');
});

test('verify server handles /health, /verify, PoW verification, and blocks replay & VPN', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'verify-server-'));
  const store = new Store(dir);
  let blockNextIp = false;
  const now = Date.now();

  const guild = {
    id: GUILD_ID,
    invites: { fetch: async () => new Map([['abc', { code: 'abc', inviterId: INVITER_ID, uses: 0, maxUses: 0 }]]) },
    members: { cache: new Map(), fetch: async () => null },
  };
  const client = {
    user: { id: '555555555555555555' },
    guilds: { fetch: async () => guild },
    channels: { fetch: async () => null },
  };
  const config = {
    guildId: GUILD_ID,
    adminUserIds: ['222222222222222222'],
    adminRoleIds: [],
    shopName: 'Luminos',
    emojis: {},
    verify: {
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'http://127.0.0.1',
      trustProxy: 'cloudflare',
      hashSecret: 'test-hash-secret-at-least-16-chars',
      turnstileSiteKey: '',
      turnstileSecretKey: '',
    },
    inviteDefaults: { minAccountDays: 0, minStayHours: 0, minMessages: 0 },
  };

  const inviteService = new InviteService({
    client,
    config,
    store,
    intel: {
      checkIpIntelligence: async () => ({
        checked: true,
        isVpnOrProxy: blockNextIp,
        provider: 'mock',
        score: blockNextIp ? 95 : 0,
        asnOrg: 'TestISP',
      }),
    },
    now: () => now,
  });
  await inviteService.init(guild);

  const server = createVerifyServer({ config, store, inviteService });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  config.verify.publicUrl = baseUrl;

  t.after(async () => {
    inviteService.stop();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  // Simulate join
  guild.invites.fetch = async () => new Map([['abc', { code: 'abc', inviterId: INVITER_ID, uses: 1, maxUses: 0 }]]);
  await inviteService.onMemberAdd({
    id: USER_ID,
    guild,
    user: { id: USER_ID, username: 'legit_buyer', bot: false, avatar: 'av', createdTimestamp: now - 100 * 86_400_000 },
  });

  // Start web verification
  let linkPayload = null;
  await inviteService.startVerification({
    inGuild: () => true,
    guildId: GUILD_ID,
    user: { id: USER_ID, username: 'legit_buyer' },
    reply: async p => { linkPayload = p; },
  });
  const verifyUrl = new URL(linkPayload.components[0].toJSON().components.at(-1).components[0].url);
  const token = verifyUrl.searchParams.get('t');
  const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));

  const pageRes = await fetch(`${baseUrl}/verify?t=${encodeURIComponent(token)}`, {
    headers: { 'cf-connecting-ip': '198.51.100.20' },
  });
  assert.equal(pageRes.status, 200);
  const setCookie = pageRes.headers.get('set-cookie');
  assert.match(setCookie, /lum_dev=/);
  const cookieHeader = setCookie.split(';')[0];

  // Solve PoW
  let sol = 0;
  while (!createHash('sha256').update(`${payload.nonce}:${sol}`).digest('hex').startsWith('0000')) sol++;

  const postRes = await fetch(`${baseUrl}/api/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': '198.51.100.20',
      cookie: cookieHeader,
    },
    body: JSON.stringify({
      token,
      powSolution: String(sol),
      deviceHash: 'b'.repeat(64),
      clientBrowserToken: 'local-123',
      webdriverDetected: false,
      elapsedMs: 1200,
    }),
  });
  assert.equal(postRes.status, 200);
  const postData = await postRes.json();
  assert.equal(postData.ok, true);
  assert.equal(postData.status, 'verified');
  assert.equal(store.getInviterStats(GUILD_ID, INVITER_ID).verified, 1);

  // Token replay is rejected
  const replayRes = await fetch(`${baseUrl}/api/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.20' },
    body: JSON.stringify({ token, powSolution: String(sol), elapsedMs: 1200 }),
  });
  assert.equal(replayRes.status, 400);

  // Second user on VPN is rejected
  blockNextIp = true;
  const vpnUser = '444444444444444499';
  guild.invites.fetch = async () => new Map([['abc', { code: 'abc', inviterId: INVITER_ID, uses: 2, maxUses: 0 }]]);
  await inviteService.onMemberAdd({
    id: vpnUser,
    guild,
    user: { id: vpnUser, username: 'vpn_buyer', bot: false, avatar: 'av', createdTimestamp: now - 100 * 86_400_000 },
  });
  let vpnReply = null;
  await inviteService.startVerification({
    inGuild: () => true,
    guildId: GUILD_ID,
    user: { id: vpnUser, username: 'vpn_buyer' },
    reply: async p => { vpnReply = p; },
  });
  const vpnToken = new URL(vpnReply.components[0].toJSON().components.at(-1).components[0].url).searchParams.get('t');
  const vpnPayload = JSON.parse(Buffer.from(vpnToken.split('.')[0], 'base64url').toString('utf8'));
  let vpnSol = 0;
  while (!createHash('sha256').update(`${vpnPayload.nonce}:${vpnSol}`).digest('hex').startsWith('0000')) vpnSol++;

  const vpnRes = await fetch(`${baseUrl}/api/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
    body: JSON.stringify({
      token: vpnToken,
      powSolution: String(vpnSol),
      deviceHash: 'c'.repeat(64),
      clientBrowserToken: 'local-vpn',
      elapsedMs: 1200,
    }),
  });
  const vpnData = await vpnRes.json();
  assert.equal(vpnData.ok, false);
  assert.equal(vpnData.status, 'rejected');
  assert.equal(store.getInviteJoin(GUILD_ID, vpnUser).status, 'rejected');
});
