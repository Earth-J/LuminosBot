import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApplicationCommandOptionType, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';
import { keyCommand } from '../src/key-commands.js';
import { KeyServerClient } from '../src/key-server.js';
import { KeyService } from '../src/key-service.js';
import { TicketService } from '../src/service.js';
import { Store } from '../src/store.js';

const GUILD_ID = '111111111111111111';
const ADMIN_ID = '222222222222222222';
const CUSTOMER_ID = '333333333333333333';
const LOG_CHANNEL_ID = '999999999999999999';

test('keyCommand serializes valid staff-only subcommands with Discord ordering rules', () => {
  const builder = keyCommand();
  assert.ok(builder instanceof SlashCommandBuilder);
  const cmd = builder.toJSON();
  assert.equal(cmd.name, 'key');
  assert.equal(cmd.default_member_permissions, String(P.ManageGuild));
  assert.deepEqual(
    cmd.options.map(o => o.name),
    ['gen', 'list', 'stats', 'revoke', 'unrevoke', 'extend', 'reset-hwid'],
  );
  for (const sub of cmd.options) {
    assert.equal(sub.type, ApplicationCommandOptionType.Subcommand);
    assert.ok(sub.description.length <= 100);
    const optIdx = sub.options?.findIndex(o => !o.required) ?? -1;
    if (optIdx >= 0) {
      assert.ok(sub.options.slice(optIdx).every(o => !o.required), `Optional options must follow required in ${sub.name}`);
    }
    for (const opt of sub.options || []) {
      assert.ok(opt.description.length <= 100);
    }
  }
});

test('KeyServerClient caches Bearer token, re-authenticates once on 401, and avoids login retry on 429', async () => {
  const calls = [];
  let tokenVersion = 0;
  let force401Once = false;
  let force429Login = false;

  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, pathname, headers: init.headers, body });

    if (pathname === '/v1/admin/login') {
      if (force429Login) {
        return new Response(JSON.stringify({ error: 'TOO_MANY_ATTEMPTS' }), { status: 429 });
      }
      tokenVersion++;
      return new Response(JSON.stringify({ status: 'ok', username: 'admin', token: `tok-${tokenVersion}` }), { status: 200 });
    }

    if (force401Once) {
      force401Once = false;
      return new Response(JSON.stringify({ detail: { error: 'ADMIN_UNAUTHORIZED' } }), { status: 401 });
    }

    if (pathname === '/v1/admin/keys' && init.method === 'POST') {
      return new Response(JSON.stringify({
        created: [{
          id: 101,
          key: 'LUM-ABCD-1234-EFGH-5678',
          key_prefix: 'LUM-ABCD',
          product: body.product,
          plan_name: body.plan_name,
          duration_hours: body.duration_hours,
          is_trial: body.is_trial,
          max_hwid_resets: body.max_hwid_resets,
          status: 'unused',
        }],
      }), { status: 200 });
    }

    if (pathname === '/v1/admin/stats') {
      return new Response(JSON.stringify({
        total_keys: 10, unused_keys: 4, active_keys: 5, expired_keys: 1, revoked_keys: 0, active_sessions: 2, trial_claims: 1,
      }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
  };

  const client = new KeyServerClient({
    baseUrl: 'https://api.kitsakorn.online',
    username: 'admin',
    password: 'secret-password',
    product: 'luminos-pp',
    fetchImpl,
  });

  const created = await client.createKeys({
    count: 1,
    durationHours: 720,
    planName: 'Standard',
    maxHwidResets: 2,
    note: 'vip',
    isTrial: false,
  });
  assert.equal(created.created[0].key, 'LUM-ABCD-1234-EFGH-5678');
  assert.equal(calls.filter(c => c.pathname === '/v1/admin/login').length, 1);
  assert.deepEqual(calls[1].body, {
    count: 1,
    duration_hours: 720,
    plan_name: 'Standard',
    product: 'luminos-pp',
    max_hwid_resets: 2,
    note: 'vip',
    is_trial: false,
  });

  // Token cached for subsequent call
  await client.getStats();
  assert.equal(calls.filter(c => c.pathname === '/v1/admin/login').length, 1);

  // 401 refreshes token once and retries
  force401Once = true;
  const stats = await client.getStats();
  assert.equal(stats.total_keys, 10);
  assert.equal(calls.filter(c => c.pathname === '/v1/admin/login').length, 2);

  // 429 on login fails immediately without retrying
  client.clearToken();
  force429Login = true;
  const loginsBefore = calls.filter(c => c.pathname === '/v1/admin/login').length;
  await assert.rejects(() => client.getStats(), /15 นาที|15 minutes/);
  assert.equal(calls.filter(c => c.pathname === '/v1/admin/login').length, loginsBefore + 1);
});

async function serviceFixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'key-service-'));
  const store = new Store(dir);
  const logMessages = [];
  const dmMessages = [];
  let dmShouldFail = false;

  store.setSetting('shop', { logChannelId: LOG_CHANNEL_ID });
  const logChannel = {
    id: LOG_CHANNEL_ID,
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async p => { logMessages.push(p); return { id: 'log-1' }; },
  };
  const client = {
    user: { id: '555555555555555555' },
    channels: { fetch: async id => (id === LOG_CHANNEL_ID ? logChannel : null) },
  };
  const config = {
    guildId: GUILD_ID,
    adminUserIds: [ADMIN_ID],
    adminRoleIds: [],
    shopName: 'Luminos',
    emojis: {},
  };

  const apiCalls = [];
  const keyClient = new KeyServerClient({
    baseUrl: 'https://api.kitsakorn.online',
    username: 'admin',
    password: 'pw',
    product: 'luminos-pp',
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      apiCalls.push({ method: init.method, pathname, body });
      if (pathname === '/v1/admin/login') {
        return new Response(JSON.stringify({ status: 'ok', token: 'tok-1' }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys' && init.method === 'POST') {
        const created = Array.from({ length: body.count }, (_, i) => ({
          id: 500 + i,
          key: `LUM-TEST-${String(i).padStart(4, '0')}-AAAA-BBBB`,
          key_prefix: 'LUM-TEST',
          product: body.product,
          plan_name: body.plan_name,
          duration_hours: body.duration_hours,
          is_trial: body.is_trial,
          max_hwid_resets: body.max_hwid_resets,
          status: 'unused',
        }));
        return new Response(JSON.stringify({ created }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys' && init.method === 'GET') {
        return new Response(JSON.stringify({
          items: [{
            id: 500, key_prefix: 'LUM-TEST', status: 'unused', plan_name: 'Standard',
            duration_hours: 720, hwid_bound: false, hwid_reset_count: 0, max_hwid_resets: 2, note: 'vip',
          }],
        }), { status: 200 });
      }
      if (pathname === '/v1/admin/stats') {
        return new Response(JSON.stringify({
          total_keys: 5, unused_keys: 2, active_keys: 2, expired_keys: 1, revoked_keys: 0, active_sessions: 1, trial_claims: 3,
        }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys/500/revoke') {
        return new Response(JSON.stringify({ status: 'ok', id: 500, new_status: 'revoked' }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys/500/unrevoke') {
        return new Response(JSON.stringify({ status: 'ok', id: 500, new_status: 'unused' }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys/500/extend') {
        return new Response(JSON.stringify({ status: 'ok', id: 500, new_status: 'active', expires_at: '2027-01-01T00:00:00Z' }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys/500/reset-hwid') {
        return new Response(JSON.stringify({ status: 'ok', id: 500, hwid_reset_count: 1, max_hwid_resets: 3 }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const keyService = new KeyService({ client, config, store, keyClient });
  const ticketService = new TicketService({ client, config, store, keyService });

  const makeInteraction = (sub, opts = {}, userId = ADMIN_ID) => {
    const replies = [];
    const targetCustomer = {
      id: CUSTOMER_ID,
      username: 'buyer',
      createDM: async () => {
        if (dmShouldFail) throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
        return { send: async p => { dmMessages.push(p); return { id: 'dm-1' }; } };
      },
    };
    const i = {
      guild: { id: GUILD_ID, ownerId: ADMIN_ID },
      guildId: GUILD_ID,
      user: { id: userId, username: 'admin' },
      member: { roles: [] },
      commandName: 'key',
      deferred: false,
      replied: false,
      replies,
      inGuild: () => true,
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      options: {
        getSubcommand: () => sub,
        getInteger: name => (Object.hasOwn(opts, name) ? opts[name] : null),
        getString: name => (Object.hasOwn(opts, name) ? opts[name] : null),
        getBoolean: name => (Object.hasOwn(opts, name) ? opts[name] : null),
        getUser: name => (opts[name] ? targetCustomer : null),
      },
      deferReply: async flags => { i.deferred = true; i.deferFlags = flags; },
      reply: async p => { i.replied = true; replies.push(p); },
      editReply: async p => { replies.push(p); return { id: 'reply-1' }; },
    };
    return i;
  };

  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    ticketService,
    keyClient,
    apiCalls,
    logMessages,
    dmMessages,
    makeInteraction,
    setDmShouldFail: v => { dmShouldFail = v; },
  };
}

test('/key gen creates trial and standard keys, DMs recipient, and never leaks plaintext keys to log channel', async t => {
  const f = await serviceFixture(t);

  // 1h trial key with send_to DM
  const trialInt = f.makeInteraction('gen', { duration: 1, send_to: true });
  await f.ticketService.onInteraction(trialInt);
  assert.equal(trialInt.deferFlags.flags, MessageFlags.Ephemeral);
  const createCall = f.apiCalls.find(c => c.pathname === '/v1/admin/keys' && c.method === 'POST');
  assert.equal(createCall.body.is_trial, true);
  assert.equal(createCall.body.max_hwid_resets, 0);
  assert.equal(createCall.body.plan_name, 'Trial');
  assert.equal(f.dmMessages.length, 1);
  assert.match(JSON.stringify(f.dmMessages[0]), /LUM-TEST-0000-AAAA-BBBB/);
  assert.match(JSON.stringify(trialInt.replies[0]), /LUM-TEST-0000-AAAA-BBBB/);
  // Sanitized audit log must include prefix only, never plaintext key
  assert.match(JSON.stringify(f.logMessages[0]), /LUM-TEST/);
  assert.doesNotMatch(JSON.stringify(f.logMessages[0]), /LUM-TEST-0000-AAAA-BBBB/);

  // DM failure still returns key privately to admin
  f.setDmShouldFail(true);
  const dmFailInt = f.makeInteraction('gen', { duration: 720, send_to: true });
  await f.ticketService.onInteraction(dmFailInt);
  assert.match(JSON.stringify(dmFailInt.replies[0]), /ไม่สำเร็จ|DM failed/);
  assert.match(JSON.stringify(dmFailInt.replies[0]), /LUM-TEST-0000-AAAA-BBBB/);

  // send_to with count > 1 rejected
  const badSendTo = f.makeInteraction('gen', { duration: 720, count: 2, send_to: true });
  await f.ticketService.onInteraction(badSendTo);
  assert.match(JSON.stringify(badSendTo.replies[0]), /count = 1/);

  // Bulk > 10 attaches luminos-keys.txt
  const bulkInt = f.makeInteraction('gen', { duration: 168, count: 12 });
  await f.ticketService.onInteraction(bulkInt);
  assert.equal(bulkInt.replies[0].files.length, 1);
  assert.equal(bulkInt.replies[0].files[0].name, 'luminos-keys.txt');
});

test('/key list, stats, revoke, unrevoke, extend, reset-hwid and non-admin protection', async t => {
  const f = await serviceFixture(t);

  // Non-admin blocked
  const nonAdmin = f.makeInteraction('stats', {}, CUSTOMER_ID);
  await f.ticketService.onInteraction(nonAdmin);
  assert.match(JSON.stringify(nonAdmin.replies[0]), /แอดมิน|staff/);

  const listInt = f.makeInteraction('list', { status: 'unused' });
  await f.ticketService.onInteraction(listInt);
  assert.match(JSON.stringify(listInt.replies[0]), /#500/);

  const statsInt = f.makeInteraction('stats');
  await f.ticketService.onInteraction(statsInt);
  assert.match(JSON.stringify(statsInt.replies[0]), /Trial Claims:\*\* 3/);

  const revInt = f.makeInteraction('revoke', { id: 500, reason: 'chargeback' });
  await f.ticketService.onInteraction(revInt);
  assert.match(JSON.stringify(revInt.replies[0]), /revoked/);

  const unrevInt = f.makeInteraction('unrevoke', { id: 500 });
  await f.ticketService.onInteraction(unrevInt);
  assert.match(JSON.stringify(unrevInt.replies[0]), /unused/);

  const extInt = f.makeInteraction('extend', { id: 500, hours: 48 });
  await f.ticketService.onInteraction(extInt);
  assert.match(JSON.stringify(extInt.replies[0]), /active/);

  const resetInt = f.makeInteraction('reset-hwid', { id: 500, increase_max: 1 });
  await f.ticketService.onInteraction(resetInt);
  assert.match(JSON.stringify(resetInt.replies[0]), /1\/3/);
});
