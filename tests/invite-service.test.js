import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { InviteService } from '../src/invite-service.js';
import { TicketService } from '../src/service.js';

const GUILD_ID = '111111111111111111';
const ADMIN_ID = '222222222222222222';
const INVITER_ID = '333333333333333333';
const DAY_MS = 86_400_000;

async function fixture(t, { initialInvites = [], nowFn } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'invite-service-'));
  const store = new Store(dir);
  let clock = 1_760_000_000_000;
  const getNow = nowFn || (() => clock);

  const inviteMap = new Map(initialInvites.map(inv => [inv.code, { ...inv }]));
  const sentLogs = [];
  const addedRoles = [];
  const membersMap = new Map();

  const logChannel = {
    id: '999999999999999999',
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async payload => { sentLogs.push(payload); return { id: 'log1' }; },
  };
  store.setSetting('shop', { logChannelId: logChannel.id });

  const guild = {
    id: GUILD_ID,
    ownerId: ADMIN_ID,
    vanityURLCode: null,
    invites: {
      fetch: async () => new Map([...inviteMap.entries()].map(([k, v]) => [k, { ...v }])),
    },
    members: {
      cache: membersMap,
      fetch: async id => membersMap.get(id) || null,
    },
  };

  const client = {
    user: { id: '555555555555555555' },
    guilds: { fetch: async () => guild },
    channels: { fetch: async id => (id === logChannel.id ? logChannel : null) },
  };

  const config = {
    guildId: GUILD_ID,
    adminUserIds: [ADMIN_ID],
    adminRoleIds: [],
    shopName: 'Luminos',
    emojis: {},
    verify: { port: 0, publicUrl: '' },
    inviteDefaults: {},
  };

  const inviteService = new InviteService({
    client,
    config,
    store,
    intel: { checkIpIntelligence: async () => ({ checked: false, isVpnOrProxy: false, provider: 'none', score: 0, asnOrg: null }) },
    now: getNow,
  });
  await inviteService.init(guild);

  const ticketService = new TicketService({ client, config, store, inviteService });

  t.after(async () => {
    inviteService.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    store,
    guild,
    config,
    inviteMap,
    membersMap,
    sentLogs,
    addedRoles,
    inviteService,
    ticketService,
    setNow: v => { clock = v; },
    advanceMs: ms => { clock += ms; },
    getNow,
  };
}

test('single-use invite attribution, probation lifecycle, message dedup, leave deduction, and rejoin anti-farm', async t => {
  const f = await fixture(t, {
    initialInvites: [
      { code: 'oneuse', inviterId: INVITER_ID, inviter: { id: INVITER_ID, username: 'alice' }, uses: 0, maxUses: 1 },
      { code: 'perm', inviterId: INVITER_ID, inviter: { id: INVITER_ID, username: 'alice' }, uses: 2, maxUses: 0 },
    ],
  });

  // Simulate single-use invite consumed and auto-deleted by Discord
  f.inviteMap.delete('oneuse');
  const member1 = {
    id: '444444444444444441',
    guild: f.guild,
    user: { id: '444444444444444441', username: 'bob_real', bot: false, avatar: 'av1', createdTimestamp: f.getNow() - 120 * DAY_MS },
    roles: { cache: new Set(), add: async r => f.addedRoles.push(r) },
  };
  f.membersMap.set(member1.id, member1);

  const join1 = await f.inviteService.onMemberAdd(member1);
  assert.equal(join1.invite_code, 'oneuse');
  assert.equal(join1.join_source, 'single_use_invite');
  assert.equal(join1.inviter_id, INVITER_ID);
  assert.equal(join1.status, 'pending');

  // Duplicate messages within cooldown do not increment beyond 1
  await f.inviteService.onMessageCreate({ guildId: GUILD_ID, author: member1.user, content: 'สวัสดีครับทุกคน' });
  await f.inviteService.onMessageCreate({ guildId: GUILD_ID, author: member1.user, content: 'ข้อความสองทันที' });
  assert.equal(f.store.getInviteJoin(GUILD_ID, member1.id).message_count, 1);

  f.advanceMs(20_000);
  await f.inviteService.onMessageCreate({ guildId: GUILD_ID, author: member1.user, content: 'สวัสดีครับทุกคน' }); // identical content rejected
  assert.equal(f.store.getInviteJoin(GUILD_ID, member1.id).message_count, 1);

  await f.inviteService.onMessageCreate({ guildId: GUILD_ID, author: member1.user, content: 'มาดูสินค้าครับ' });
  f.advanceMs(20_000);
  await f.inviteService.onMessageCreate({ guildId: GUILD_ID, author: member1.user, content: 'ร้านเปิดกี่โมงครับ' });
  assert.equal(f.store.getInviteJoin(GUILD_ID, member1.id).message_count, 3);

  // Still pending until verified and 24h stay met
  assert.equal(f.store.getInviteJoin(GUILD_ID, member1.id).status, 'pending');

  // Verify via Discord captcha challenge
  let shownModal = null;
  await f.inviteService.startVerification({
    inGuild: () => true,
    guildId: GUILD_ID,
    user: member1.user,
    showModal: async modal => { shownModal = modal; },
  });
  assert.ok(shownModal);
  const challengeId = shownModal.data.custom_id.slice('invite:verify:modal:'.length);
  const promptDesc = shownModal.components[0].data.description;
  const match = promptDesc.match(/(\d+)\s*\+\s*(\d+).*?([A-Z2-9]{4})/);
  const answer = `${Number(match[1]) + Number(match[2])}${match[3]}`;

  f.advanceMs(3000);
  const modalReplies = [];
  await f.inviteService.completeDiscordCaptcha({
    customId: `invite:verify:modal:${challengeId}`,
    guildId: GUILD_ID,
    user: member1.user,
    fields: { getTextInputValue: () => answer },
    deferReply: async () => {},
    editReply: async p => modalReplies.push(p),
  });
  assert.ok(f.store.getInviteJoin(GUILD_ID, member1.id).verified_at);

  // Advance past 24 hours and sweep
  f.advanceMs(25 * 3_600_000);
  const promoted = await f.inviteService.sweepPending(GUILD_ID);
  assert.equal(promoted, 1);

  let stats = f.store.getInviterStats(GUILD_ID, INVITER_ID);
  assert.equal(stats.verified, 1);
  assert.equal(stats.pending, 0);

  // Leave deducts verified count
  await f.inviteService.onMemberRemove(member1);
  stats = f.store.getInviterStats(GUILD_ID, INVITER_ID);
  assert.equal(stats.verified, 0);
  assert.equal(stats.left, 1);

  // Rejoin using perm invite never creates a second row or double credit
  f.inviteMap.get('perm').uses = 3;
  await f.inviteService.onMemberAdd(member1);
  stats = f.store.getInviterStats(GUILD_ID, INVITER_ID);
  assert.equal(stats.total, 1);
  assert.equal(stats.verified, 1);
  assert.equal(f.store.getInviteJoin(GUILD_ID, member1.id).rejoin_count, 1);
});

test('web verification detects inviter IP/device collision and rejects alt automatically', async t => {
  const f = await fixture(t, {
    initialInvites: [
      { code: 'ref1', inviterId: INVITER_ID, inviter: { id: INVITER_ID, username: 'alice' }, uses: 0, maxUses: 0 },
    ],
  });
  f.config.verify.publicUrl = 'https://verify.example.com';

  // Inviter verifies first on their own device & IP
  let inviterReply = null;
  await f.inviteService.startVerification({
    inGuild: () => true,
    guildId: GUILD_ID,
    user: { id: INVITER_ID, username: 'alice' },
    reply: async p => { inviterReply = p; },
  });
  const inviterUrl = new URL(inviterReply.components[0].toJSON().components.at(-1).components[0].url);
  const inviterToken = inviterUrl.searchParams.get('t');
  const inviterChallengeId = JSON.parse(Buffer.from(inviterToken.split('.')[0], 'base64url').toString('utf8')).cid;

  const inviterRes = await f.inviteService.completeWebVerification({
    challengeId: inviterChallengeId,
    ip: '203.0.113.10',
    deviceHash: 'a'.repeat(64),
    browserToken: 'browser-alice-1',
    powPassed: true,
  });
  assert.equal(inviterRes.ok, true);

  // Alt joins using ref1
  f.inviteMap.get('ref1').uses = 1;
  const altUser = { id: '444444444444444449', username: 'random_person', bot: false, avatar: 'av2', createdTimestamp: f.getNow() - 200 * DAY_MS };
  await f.inviteService.onMemberAdd({ id: altUser.id, guild: f.guild, user: altUser });

  let altReply = null;
  await f.inviteService.startVerification({
    inGuild: () => true,
    guildId: GUILD_ID,
    user: altUser,
    reply: async p => { altReply = p; },
  });
  const altUrl = new URL(altReply.components[0].toJSON().components.at(-1).components[0].url);
  const altToken = altUrl.searchParams.get('t');
  const altChallengeId = JSON.parse(Buffer.from(altToken.split('.')[0], 'base64url').toString('utf8')).cid;

  // Alt verifies from same IP/device as inviter -> hard reject + admin alert
  const altRes = await f.inviteService.completeWebVerification({
    challengeId: altChallengeId,
    ip: '203.0.113.10',
    deviceHash: 'a'.repeat(64),
    browserToken: 'browser-alt-2',
    powPassed: true,
  });
  assert.equal(altRes.ok, false);
  assert.equal(altRes.status, 'rejected');
  assert.equal(f.store.getInviteJoin(GUILD_ID, altUser.id).status, 'rejected');
  assert.equal(f.store.getInviterStats(GUILD_ID, INVITER_ID).rejected, 1);
  assert.equal(f.sentLogs.length, 1);
});

test('non-admin cannot run /invite-admin and /invites renders Components V2 stats', async t => {
  const f = await fixture(t);
  const nonAdminReplies = [];
  await f.ticketService.onInteraction({
    commandName: 'invite-admin',
    guildId: GUILD_ID,
    guild: f.guild,
    user: { id: '777777777777777777', username: 'user' },
    member: { roles: [] },
    inGuild: () => true,
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    isStringSelectMenu: () => false,
    reply: async p => { nonAdminReplies.push(p); },
  });
  assert.match(JSON.stringify(nonAdminReplies), /แอดมิน|staff/);

  const statsReplies = [];
  await f.ticketService.onInteraction({
    commandName: 'invites',
    guildId: GUILD_ID,
    guild: f.guild,
    user: { id: INVITER_ID, username: 'alice' },
    options: { getUser: () => null },
    inGuild: () => true,
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    isStringSelectMenu: () => false,
    reply: async p => { statsReplies.push(p); },
  });
  assert.match(JSON.stringify(statsReplies), /Invite Tracker/);
});
