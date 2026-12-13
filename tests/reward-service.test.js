import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApplicationCommandOptionType, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';
import { claimCommand, rewardCommand } from '../src/reward-commands.js';
import { RewardService } from '../src/reward-service.js';
import { InviteService } from '../src/invite-service.js';
import { KeyServerClient } from '../src/key-server.js';
import { TicketService } from '../src/service.js';
import { Store } from '../src/store.js';

const GUILD_ID = '111111111111111111';
const ADMIN_ID = '222222222222222222';
const USER_ID = '333333333333333333';
const ROLE_5 = '444444444444444441';
const ROLE_10 = '444444444444444442';
const GRANT_ROLE = '1580936126863118337';
const LOG_CHANNEL_ID = '999999999999999999';
const PANEL_CHANNEL_ID = '888888888888888888';

test('claimCommand and rewardCommand serialize cleanly within Discord constraints', () => {
  const claim = claimCommand();
  assert.ok(claim instanceof SlashCommandBuilder);
  const claimJson = claim.toJSON();
  assert.equal(claimJson.name, 'claim');
  assert.equal(claimJson.default_member_permissions, undefined);

  const reward = rewardCommand();
  assert.ok(reward instanceof SlashCommandBuilder);
  const rewardJson = reward.toJSON();
  assert.equal(rewardJson.name, 'reward');
  assert.equal(rewardJson.default_member_permissions, String(P.ManageGuild));
  assert.deepEqual(
    rewardJson.options.map(o => o.name),
    ['add', 'list', 'remove', 'panel', 'claims', 'reset-claim'],
  );
  for (const sub of rewardJson.options) {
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

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reward-service-'));
  const store = new Store(dir);
  const logMessages = [];
  const panelMessages = [];
  const dmMessages = [];
  const userRoles = new Set();
  let failKeyServer = false;
  let failRoleAdd = false;
  let memberFetchErrorCode = null;
  let createCalls = 0;
  let currentTime = Date.now();
  const roleAddCalls = [];
  const roleRemoveCalls = [];

  store.setSetting('shop', { logChannelId: LOG_CHANNEL_ID });
  const logChannel = {
    id: LOG_CHANNEL_ID,
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async p => { logMessages.push(p); return { id: 'log-1' }; },
  };
  const panelChannel = {
    id: PANEL_CHANNEL_ID,
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async p => { panelMessages.push(p); return { id: 'panel-1' }; },
  };

  const inviteMap = new Map([['code3', { code: 'code3', inviterId: USER_ID, inviter: { id: USER_ID, username: 'claimer' }, uses: 0, maxUses: 0 }]]);
  const memberRoleManager = {
    cache: userRoles,
    add: async (roleId, reason) => {
      roleAddCalls.push({ roleId, reason });
      if (failRoleAdd) {
        const err = new Error('Missing Permissions');
        err.code = 50013;
        throw err;
      }
      userRoles.add(roleId);
    },
    remove: async (roleId, reason) => {
      roleRemoveCalls.push({ roleId, reason });
      userRoles.delete(roleId);
    },
  };
  const memberObj = { id: USER_ID, roles: memberRoleManager };
  const guild = {
    id: GUILD_ID,
    ownerId: ADMIN_ID,
    invites: {
      fetch: async () => new Map([...inviteMap.entries()].map(([k, v]) => [k, { ...v }])),
    },
    members: {
      cache: new Map(),
      fetch: async id => {
        if (memberFetchErrorCode) {
          const err = new Error('Unknown Member');
          err.code = memberFetchErrorCode;
          throw err;
        }
        return id === USER_ID ? memberObj : null;
      },
    },
  };

  const client = {
    user: { id: '555555555555555555' },
    guilds: { fetch: async () => guild },
    users: {
      fetch: async id => (id === USER_ID
        ? { id: USER_ID, createDM: async () => ({ send: async p => { dmMessages.push(p); return { id: 'dm-1' }; } }) }
        : null),
    },
    channels: {
      fetch: async id => {
        if (id === LOG_CHANNEL_ID) return logChannel;
        if (id === PANEL_CHANNEL_ID) return panelChannel;
        return null;
      },
    },
  };

  const config = {
    guildId: GUILD_ID,
    adminUserIds: [ADMIN_ID],
    adminRoleIds: [],
    shopName: 'Luminos',
    emojis: {},
    verify: { port: 0, publicUrl: '' },
    inviteDefaults: { minAccountDays: 0, minStayHours: 0, minMessages: 0 },
  };

  const keyClient = new KeyServerClient({
    baseUrl: 'https://api.kitsakorn.online',
    username: 'admin',
    password: 'pw',
    product: 'luminos-pp',
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      if (pathname === '/v1/admin/login') {
        return new Response(JSON.stringify({ status: 'ok', token: 'tok-1' }), { status: 200 });
      }
      if (pathname === '/v1/admin/keys' && init.method === 'POST') {
        createCalls++;
        if (failKeyServer) {
          return new Response(JSON.stringify({ error: 'DB_BUSY' }), { status: 503 });
        }
        return new Response(JSON.stringify({
          created: [{
            id: 700 + createCalls,
            key: `LUM-REW${createCalls}-1111-2222-3333`,
            key_prefix: `LUM-REW${createCalls}`,
            product: body.product,
            plan_name: body.plan_name,
            duration_hours: body.duration_hours,
            is_trial: body.is_trial,
            max_hwid_resets: body.max_hwid_resets,
            status: 'unused',
          }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const rewardService = new RewardService({ client, config, store, keyClient, now: () => currentTime });
  const inviteService = new InviteService({
    client,
    config,
    store,
    onInviterVerified: (guildId, inviterId) => rewardService.checkInviterUnlocked(guildId, inviterId),
  });
  await inviteService.init(guild);
  const ticketService = new TicketService({ client, config, store, inviteService, rewardService });

  const makeCommand = (commandName, sub, opts = {}, userId = ADMIN_ID) => {
    const replies = [];
    const targetUser = {
      id: USER_ID,
      username: 'claimer',
      createDM: async () => ({ send: async p => { dmMessages.push(p); return { id: 'dm-1' }; } }),
    };
    const i = {
      guild,
      guildId: GUILD_ID,
      channel: panelChannel,
      channelId: PANEL_CHANNEL_ID,
      user: {
        id: userId,
        username: userId === ADMIN_ID ? 'admin' : 'claimer',
        createDM: async () => ({ send: async p => { dmMessages.push(p); return { id: 'dm-1' }; } }),
      },
      member: { roles: userId === ADMIN_ID ? [] : userRoles },
      commandName,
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
        getRole: name => (opts[name] ? { id: opts[name] } : null),
        getChannel: name => (opts[name] ? panelChannel : null),
        getUser: name => (opts[name] ? targetUser : null),
      },
      deferReply: async flags => { i.deferred = true; i.deferFlags = flags; },
      reply: async p => { i.replied = true; replies.push(p); },
      editReply: async p => { replies.push(p); return { id: 'reply-1' }; },
    };
    return i;
  };

  const makeButton = (customId, userId = USER_ID) => {
    const replies = [];
    const i = {
      guild,
      guildId: GUILD_ID,
      channel: panelChannel,
      channelId: PANEL_CHANNEL_ID,
      customId,
      user: {
        id: userId,
        username: 'claimer',
        createDM: async () => ({ send: async p => { dmMessages.push(p); return { id: 'dm-1' }; } }),
      },
      member: { roles: { cache: userRoles } },
      deferred: false,
      replied: false,
      replies,
      inGuild: () => true,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isButton: () => true,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      deferReply: async flags => { i.deferred = true; i.deferFlags = flags; },
      reply: async p => { i.replied = true; replies.push(p); },
      editReply: async p => { replies.push(p); return { id: 'reply-1' }; },
    };
    return i;
  };

  t.after(async () => {
    rewardService.stop();
    inviteService.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    store,
    client,
    config,
    keyClient,
    guild,
    inviteMap,
    inviteService,
    rewardService,
    ticketService,
    userRoles,
    logMessages,
    panelMessages,
    dmMessages,
    roleAddCalls,
    roleRemoveCalls,
    makeCommand,
    makeButton,
    getNow: () => currentTime,
    advanceMs: ms => { currentTime += ms; },
    getCreateCalls: () => createCalls,
    setFailKeyServer: v => { failKeyServer = v; },
    setFailRoleAdd: v => { failRoleAdd = v; },
    setMemberFetchErrorCode: code => { memberFetchErrorCode = code; },
  };
}

test('/reward admin configuration validates inputs, restricts non-admins, and posts panel', async t => {
  const f = await fixture(t);

  const nonAdmin = f.makeCommand('reward', 'list', {}, USER_ID);
  await f.ticketService.onInteraction(nonAdmin);
  assert.match(JSON.stringify(nonAdmin.replies[0]), /แอดมิน|staff/);

  const badRole = f.makeCommand('reward', 'add', { id: 'inv5', role: GUILD_ID, duration: 1, label: 'Test' });
  await f.ticketService.onInteraction(badRole);
  assert.match(JSON.stringify(badRole.replies[0]), /@everyone/);

  const badId = f.makeCommand('reward', 'add', { id: 'BAD ID', role: ROLE_5, duration: 1, label: 'Test' });
  await f.ticketService.onInteraction(badId);
  assert.match(JSON.stringify(badId.replies[0]), /ID/);

  const add1 = f.makeCommand('reward', 'add', { id: 'inv5', role: ROLE_5, duration: 1, label: 'Invite 5 -> 1h Trial' });
  await f.ticketService.onInteraction(add1);
  assert.equal(f.store.getRewardTier(GUILD_ID, 'inv5').is_trial, 1);
  assert.equal(f.store.getRewardTier(GUILD_ID, 'inv5').max_hwid_resets, 0);

  const add2 = f.makeCommand('reward', 'add', { id: 'inv10', role: ROLE_10, duration: 168, label: 'Invite 10 -> 7d Key' });
  await f.ticketService.onInteraction(add2);
  assert.equal(f.store.getRewardTier(GUILD_ID, 'inv10').is_trial, 0);

  const panelInt = f.makeCommand('reward', 'panel', { channel: true });
  await f.ticketService.onInteraction(panelInt);
  assert.equal(f.panelMessages.length, 1);
  assert.match(JSON.stringify(f.panelMessages[0]), /Claim Reward Key/);
});

test('/claim and reward buttons enforce role ownership, one-time claims, retry on failure, and sanitized audit logs', async t => {
  const f = await fixture(t);
  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'add', { id: 'inv5', role: ROLE_5, duration: 24, label: 'Invite 5 -> 1 Day' }),
  );
  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'add', { id: 'inv10', role: ROLE_10, duration: 168, label: 'Invite 10 -> 7 Days' }),
  );

  const noRoleClaim = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(noRoleClaim);
  assert.equal(noRoleClaim.deferFlags.flags, MessageFlags.Ephemeral);
  assert.match(JSON.stringify(noRoleClaim.replies[0]), /Not Eligible Yet|ยังไม่ครบเงื่อนไข/);
  assert.equal(f.getCreateCalls(), 0);

  await f.rewardService.onMemberUpdate(
    { id: USER_ID, guild: { id: GUILD_ID }, user: { bot: false }, roles: { cache: new Set() } },
    {
      id: USER_ID,
      guild: { id: GUILD_ID },
      user: { bot: false },
      roles: { cache: new Map([[ROLE_5, {}]]) },
      createDM: async () => ({ send: async p => { f.dmMessages.push(p); } }),
    },
  );
  assert.equal(f.dmMessages.length, 1);
  assert.equal(f.getCreateCalls(), 0);

  f.userRoles.add(ROLE_5);
  f.setFailKeyServer(true);
  const failedClaim = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(failedClaim);
  assert.equal(f.store.getRewardClaim(GUILD_ID, USER_ID, 'inv5'), undefined);

  f.setFailKeyServer(false);
  const okClaim = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(okClaim);
  assert.equal(f.getCreateCalls(), 2);
  assert.match(JSON.stringify(okClaim.replies[0]), /LUM-REW2-1111-2222-3333/);
  assert.match(JSON.stringify(f.dmMessages.at(-1)), /LUM-REW2-1111-2222-3333/);
  assert.match(JSON.stringify(f.logMessages[0]), /LUM-REW2/);
  assert.doesNotMatch(JSON.stringify(f.logMessages[0]), /LUM-REW2-1111-2222-3333/);

  const secondClaim = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(secondClaim);
  assert.match(JSON.stringify(secondClaim.replies[0]), /already claimed|รับรางวัลที่ปลดล็อกแล้วครบ/);

  f.userRoles.add(ROLE_10);
  const btnOpen = f.makeButton('reward:open', USER_ID);
  await f.ticketService.onInteraction(btnOpen);
  assert.match(JSON.stringify(btnOpen.replies[0]), /LUM-REW3-1111-2222-3333/);

  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'reset-claim', { user: true, id: 'inv5' }),
  );
  const reclaim = f.makeButton('reward:claim:inv5', USER_ID);
  await f.ticketService.onInteraction(reclaim);
  assert.match(JSON.stringify(reclaim.replies[0]), /LUM-REW4-1111-2222-3333/);
});

test('native verified invites unlock 3-invite 1h trial key reward and notify inviter via DM', async t => {
  const f = await fixture(t);
  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'add', { id: 'inv3', duration: 1, min_invites: 3, label: 'Invite 3 -> 1 Hour Key' }),
  );
  // Set requireVerify: false for this test fixture so verified invites increment upon join
  f.store.setSetting('invitePolicy', { requireVerify: false });

  for (let i = 1; i <= 2; i++) {
    f.inviteMap.get('code3').uses = i;
    await f.inviteService.onMemberAdd({
      id: `66666666666666660${i}`,
      guild: f.guild,
      user: { id: `66666666666666660${i}`, username: `friend_${i}`, bot: false, avatar: 'av', createdTimestamp: Date.now() - 100 * 86_400_000 },
    });
  }
  assert.equal(f.store.getInviterStats(GUILD_ID, USER_ID).verified, 2);
  const notYet = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(notYet);
  assert.match(JSON.stringify(notYet.replies[0]), /Not Eligible Yet|ยังไม่ครบเงื่อนไข/);

  // 3rd verified join unlocks tier & sends DM notification
  f.inviteMap.get('code3').uses = 3;
  await f.inviteService.onMemberAdd({
    id: '666666666666666603',
    guild: f.guild,
    user: { id: '666666666666666603', username: 'friend_3', bot: false, avatar: 'av', createdTimestamp: Date.now() - 100 * 86_400_000 },
  });
  assert.equal(f.store.getInviterStats(GUILD_ID, USER_ID).verified, 3);
  assert.equal(f.dmMessages.length, 1);
  assert.match(JSON.stringify(f.dmMessages[0]), /Invite 3 -> 1 Hour Key/);

  const claimOk = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(claimOk);
  assert.match(JSON.stringify(claimOk.replies[0]), /LUM-REW1-1111-2222-3333/);
});

test('/reward add validates grant_role and defaults/preserves grant_role_hours', async t => {
  const f = await fixture(t);

  const badGrantRole = f.makeCommand('reward', 'add', {
    id: 'inv3',
    min_invites: 3,
    duration: 1,
    label: 'Invite 3 -> 1h + Role',
    grant_role: GUILD_ID,
  });
  await f.ticketService.onInteraction(badGrantRole);
  assert.match(JSON.stringify(badGrantRole.replies[0]), /@everyone/);

  const addDefaultHours = f.makeCommand('reward', 'add', {
    id: 'inv3',
    min_invites: 3,
    duration: 1,
    label: 'Invite 3 -> 1h + Role',
    grant_role: GRANT_ROLE,
  });
  await f.ticketService.onInteraction(addDefaultHours);
  const tier1 = f.store.getRewardTier(GUILD_ID, 'inv3');
  assert.equal(tier1.grant_role_id, GRANT_ROLE);
  assert.equal(tier1.grant_role_hours, 1);

  const addPermanent = f.makeCommand('reward', 'add', {
    id: 'inv10',
    min_invites: 10,
    duration: 24,
    label: 'Invite 10 -> 1d + Perm Role',
    grant_role: ROLE_10,
    grant_role_hours: 0,
  });
  await f.ticketService.onInteraction(addPermanent);
  const tier2 = f.store.getRewardTier(GUILD_ID, 'inv10');
  assert.equal(tier2.grant_role_id, ROLE_10);
  assert.equal(tier2.grant_role_hours, 0);
});

test('claiming reward with grant_role assigns temp role, persists expiry across restarts, and sweeps on expiration', async t => {
  const f = await fixture(t);
  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'add', {
      id: 'inv3',
      min_invites: 3,
      duration: 1,
      label: 'Invite 3 -> 1 Hour Key + Role',
      grant_role: GRANT_ROLE,
    }),
  );
  f.store.setSetting('invitePolicy', { requireVerify: false });

  for (let i = 1; i <= 3; i++) {
    f.inviteMap.get('code3').uses = i;
    await f.inviteService.onMemberAdd({
      id: `77777777777777770${i}`,
      guild: f.guild,
      user: { id: `77777777777777770${i}`, username: `guest_${i}`, bot: false, avatar: 'av', createdTimestamp: f.getNow() - 100 * 86_400_000 },
    });
  }

  const claimAt = f.getNow();
  const claimInt = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(claimInt);

  assert.equal(f.userRoles.has(GRANT_ROLE), true);
  assert.equal(f.roleAddCalls.length, 1);
  assert.equal(f.roleAddCalls[0].roleId, GRANT_ROLE);
  assert.match(JSON.stringify(claimInt.replies[0]), new RegExp(GRANT_ROLE));
  assert.match(JSON.stringify(f.dmMessages.at(-1)), new RegExp(GRANT_ROLE));
  assert.match(JSON.stringify(f.logMessages.at(-1)), new RegExp(GRANT_ROLE));

  const tempRow = f.store.getTempRole(GUILD_ID, USER_ID, GRANT_ROLE);
  assert.ok(tempRow);
  assert.equal(tempRow.expires_at, claimAt + 3_600_000);
  assert.equal(tempRow.removed_at, null);

  // Before 1 hour: sweep leaves role intact
  f.advanceMs(3_599_000);
  const earlySweep = await f.rewardService.sweepExpiredRoles();
  assert.deepEqual(earlySweep, { removed: 0, failed: 0 });
  assert.equal(f.userRoles.has(GRANT_ROLE), true);

  // Simulate restart with a fresh RewardService using the same SQLite store
  f.advanceMs(2_000);
  const restartedRewardService = new RewardService({
    client: f.client,
    config: f.config,
    store: f.store,
    keyClient: f.keyClient,
    now: () => f.getNow(),
  });
  const sweepResult = await restartedRewardService.sweepExpiredRoles();
  assert.deepEqual(sweepResult, { removed: 1, failed: 0 });
  assert.equal(f.userRoles.has(GRANT_ROLE), false);
  assert.equal(f.roleRemoveCalls.length, 1);
  assert.equal(f.roleRemoveCalls[0].roleId, GRANT_ROLE);
  assert.ok(f.store.getTempRole(GUILD_ID, USER_ID, GRANT_ROLE).removed_at);

  // Second sweep is a no-op
  const secondSweep = await restartedRewardService.sweepExpiredRoles();
  assert.deepEqual(secondSweep, { removed: 0, failed: 0 });
});

test('role add failure does not roll back key claim, and unknown member during sweep marks temp role removed', async t => {
  const f = await fixture(t);
  await f.ticketService.onInteraction(
    f.makeCommand('reward', 'add', {
      id: 'inv_fail',
      role: ROLE_5,
      duration: 1,
      label: 'Role Grant Fail Safe',
      grant_role: GRANT_ROLE,
    }),
  );
  f.userRoles.add(ROLE_5);
  f.setFailRoleAdd(true);

  const claimInt = f.makeCommand('claim', null, {}, USER_ID);
  await f.ticketService.onInteraction(claimInt);
  assert.match(JSON.stringify(claimInt.replies[0]), /LUM-REW1-1111-2222-3333/);
  assert.match(JSON.stringify(claimInt.replies[0]), /ไม่สามารถให้ยศ/);
  assert.equal(f.store.getRewardClaim(GUILD_ID, USER_ID, 'inv_fail').status, 'claimed');
  assert.equal(f.store.getTempRole(GUILD_ID, USER_ID, GRANT_ROLE), undefined);

  // Unknown member (10007) during sweep marks the temp role as removed cleanly
  f.store.upsertTempRole({
    id: 'temp-unknown-1',
    guildId: GUILD_ID,
    userId: USER_ID,
    roleId: GRANT_ROLE,
    reason: 'reward:inv_fail',
    grantedAt: f.getNow() - 7_200_000,
    expiresAt: f.getNow() - 3_600_000,
  });
  f.setMemberFetchErrorCode(10007);
  const sweepResult = await f.rewardService.sweepExpiredRoles();
  assert.deepEqual(sweepResult, { removed: 1, failed: 0 });
  assert.ok(f.store.getTempRole(GUILD_ID, USER_ID, GRANT_ROLE).removed_at);
});
