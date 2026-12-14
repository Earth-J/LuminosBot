import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { registerCommands, setupShop, unsetupShop } from '../src/setup.js';
import { Store } from '../src/store.js';
import { TicketService } from '../src/service.js';
import { EMOJI_KEYS } from '../src/emojis.js';

const ids = Object.freeze({
  guild: '111111111111111111',
  otherGuild: '222222222222222222',
  shop: '333333333333333333',
  orders: '444444444444444444',
  reviews: '555555555555555555',
  tickets: '666666666666666666',
  admin: '777777777777777777',
  logs: '888888888888888888',
  panel: '999999999999999999',
  session: '121212121212121212',
  otherSession: '131313131313131313',
  ticket: '141414141414141414',
});

const state = () => ({
  shopCategoryId: ids.shop,
  orderChannelId: ids.orders,
  reviewChannelId: ids.reviews,
  ticketCategoryId: ids.tickets,
  adminCategoryId: ids.admin,
  logChannelId: ids.logs,
  panelMessageId: ids.panel,
});

async function storeFixture(t, shopState = state()) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ticket-setup-'));
  const store = new Store(dir);
  store.setSetting('shop', shopState);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}

function channelFixture({ key, children = 0, onDelete, panel } = {}) {
  const channel = {
    id: ids[key],
    key,
    children: { cache: new Map(Array.from({ length: children }, (_, index) => [`child-${index}`, {}])) },
    delete: async (...args) => {
      channel.deleteArgs = args;
      channel.deleted = true;
      if (onDelete) await onDelete(channel);
      return channel;
    },
  };
  if (panel) {
    channel.messages = {
      fetch: async id => {
        assert.equal(id, ids.panel);
        return {
          id,
          delete: async () => { channel.panelDeleted = true; },
        };
      },
    };
  }
  return channel;
}

function guildFixture(channels, { fetchErrors = new Map() } = {}) {
  const fetches = [];
  const guild = {
    id: ids.guild,
    channels: {
      fetch: async id => {
        fetches.push(id);
        const error = fetchErrors.get(id);
        if (error) throw error;
        return channels.get(id) ?? null;
      },
    },
  };
  return { guild, fetches };
}

async function serviceFixture(t) {
  const store = await storeFixture(t);
  const config = {
    guildId: ids.guild, adminUserIds: ['232323232323232323'], adminRoleIds: [],
    shopName: 'Test shop', catalog: {}, bankAccount: '0123456789', accountName: 'Test owner', emojis: {},
  };
  const channels = new Map();
  const deletes = [], creates = [], sends = [];
  for (const [key, id] of Object.entries(state()).filter(([key]) => key !== 'panelMessageId')) {
    channels.set(id, { id, delete: async () => { deletes.push(key); channels.delete(id); } });
  }
  const emojis = new Map(EMOJI_KEYS.map((key, index) => {
    const emoji = { id: String(300000000000000000n + BigInt(index)), name: `ojb_${key}_v1`, animated: false };
    return [emoji.id, emoji];
  }));
  const client = {
    user: { id: '252525252525252525' },
    application: { id: '262626262626262626', emojis: { fetch: async () => emojis, create: async () => assert.fail('existing emojis must be reused') } },
  };
  const guild = {
    id: ids.guild, ownerId: config.adminUserIds[0], client,
    roles: { cache: new Map(), fetch: async () => new Map() },
    members: { fetchMe: async () => ({ permissions: { has: () => true } }) },
    channels: {
      fetch: async id => channels.get(id) ?? null,
      create: async options => {
        creates.push(options);
        const channel = {
          id: String(400000000000000000n + BigInt(creates.length)), type: options.type,
          send: async payload => { sends.push(payload); return { id: '272727272727272727' }; },
          delete: async () => { channels.delete(channel.id); },
        };
        channels.set(channel.id, channel);
        return channel;
      },
    },
  };
  const service = new TicketService({ client, config, store });
  const interaction = (changes = {}) => {
    const i = {
      guild, guildId: ids.guild, channelId: ids.orders, user: { id: config.adminUserIds[0], username: 'admin' },
      member: { roles: [] }, commandName: 'unsetup', customId: '',
      message: { id: ids.panel }, deferred: false, replied: false, replies: [],
      inGuild: () => true, isChatInputCommand: () => true, isButton: () => false,
      isModalSubmit: () => false, isStringSelectMenu: () => false,
      async deferReply(options) { i.deferred = true; i.deferOptions = options; },
      async reply(payload) { i.replied = true; i.replies.push(payload); },
      async editReply(payload) { i.replies.push(payload); return { id: '282828282828282828' }; },
      ...changes,
    };
    return i;
  };
  return { store, config, guild, client, channels, service, interaction, deletes, creates, sends };
}

test('registerCommands exposes setup, unsetup, setprice, payment, invite, key, claim, reward and features commands', async () => {
  let payload;
  await registerCommands({ commands: { set: async commands => { payload = commands; } } });
  assert.deepEqual(payload.map(command => command.name),
    ['setup', 'unsetup', 'setprice', 'payment', 'invites', 'invite-leaderboard', 'invite-admin', 'key', 'claim', 'reward', 'features']);
  assert.equal(payload[0].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[1].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[2].default_member_permissions, String(P.ManageGuild));
  assert.deepEqual(payload[2].options.map(option => [option.name, option.required]), [['plan', true], ['price', true]]);
  assert.equal(payload[2].options[0].autocomplete, true);
  assert.equal(payload[3].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[4].default_member_permissions, undefined);
  assert.equal(payload[5].default_member_permissions, undefined);
  assert.equal(payload[6].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[7].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[8].default_member_permissions, undefined);
  assert.equal(payload[9].default_member_permissions, String(P.ManageGuild));
  assert.equal(payload[10].default_member_permissions, undefined);
});

test('unsetup refuses while this guild has unfinished tickets before touching Discord', async t => {
  const store = await storeFixture(t);
  store.createTicket({
    id: ids.ticket,
    guild_id: ids.guild,
    user_id: '151515151515151515',
    kind: 'order',
    product: 'test',
    quantity: 1,
    amount_satang: 100,
    created_at: new Date().toISOString(),
  });
  let fetches = 0;
  const guild = { id: ids.guild, channels: { fetch: async () => { fetches++; } } };
  await assert.rejects(() => unsetupShop(guild, store), /unsetup|ticket/i);
  assert.equal(fetches, 0);
  assert.equal(store.getSetting('shop').uninstalling, undefined);
});

test('unsetup removes tracked text channels, then categories and clears only this guild state', async t => {
  const store = await storeFixture(t);
  const savedEmojis = { applicationId: '181818181818181818', emojis: { order: { id: '191919191919191919', name: 'ojb_order_v1' } } };
  store.setSetting('applicationEmojis', savedEmojis);
  store.createTicket({ id: ids.ticket, guild_id: ids.guild, user_id: '202020202020202020', kind: 'order',
    product: 'preserved', quantity: 1, amount_satang: 100, created_at: new Date().toISOString() });
  store.updateTicket(ids.ticket, { status: 'closed', closed_at: new Date().toISOString() });
  store.recordArchiveUpload(ids.ticket, 'archive-part-1', 'archive-message');
  store.createPurchaseSession({
    id: ids.session,
    guild_id: ids.guild,
    user_id: '161616161616161616',
    channel_id: ids.orders,
    product: 'test',
    expires_at: Date.now() + 60000,
  });
  store.createPurchaseSession({
    id: ids.otherSession,
    guild_id: ids.otherGuild,
    user_id: '171717171717171717',
    channel_id: ids.orders,
    product: 'other',
    expires_at: Date.now() + 60000,
  });
  const events = [];
  const channels = new Map([
    [ids.orders, channelFixture({ key: 'orders', panel: true, onDelete: () => events.push('order') })],
    [ids.reviews, channelFixture({ key: 'reviews', onDelete: () => events.push('review') })],
    [ids.logs, channelFixture({ key: 'logs', onDelete: () => events.push('log') })],
    [ids.shop, channelFixture({ key: 'shop', onDelete: () => events.push('shop') })],
    [ids.tickets, channelFixture({ key: 'tickets', onDelete: () => events.push('tickets') })],
    [ids.admin, channelFixture({ key: 'admin', onDelete: () => events.push('admin') })],
  ]);
  const { guild } = guildFixture(channels);
  const result = await unsetupShop(guild, store);
  assert.deepEqual(result.deleted, [
    'orderChannelId', 'reviewChannelId', 'logChannelId',
    'shopCategoryId', 'ticketCategoryId', 'adminCategoryId',
  ]);
  assert.deepEqual(events, ['order', 'review', 'log', 'shop', 'tickets', 'admin']);
  assert.equal(channels.get(ids.orders).deleted, true);
  assert.equal(store.getSetting('shop'), null);
  assert.equal(store.getPurchaseSession(ids.session), undefined);
  assert.ok(store.getPurchaseSession(ids.otherSession));
  assert.equal(store.getTicket(ids.ticket).status, 'closed');
  assert.equal(store.getArchiveUploads(ids.ticket)[0].message_id, 'archive-message');
  assert.deepEqual(store.getSetting('applicationEmojis'), savedEmojis);
});

test('unsetup tolerates missing tracked resources and remains idempotent', async t => {
  const store = await storeFixture(t);
  const channels = new Map([
    [ids.reviews, channelFixture({ key: 'reviews' })],
  ]);
  const missing = Object.assign(new Error('Unknown Channel'), { code: 10003 });
  const { guild } = guildFixture(channels, {
    fetchErrors: new Map([
      [ids.shop, missing], [ids.orders, missing], [ids.tickets, missing],
      [ids.admin, missing], [ids.logs, missing],
    ]),
  });
  const first = await unsetupShop(guild, store);
  assert.deepEqual(first.deleted, ['reviewChannelId']);
  assert.equal(store.getSetting('shop'), null);
  const second = await unsetupShop(guild, store);
  assert.deepEqual(second.deleted, []);
  assert.equal(store.getSetting('shop'), null);
});

test('mid-delete failure persists a tombstone and retry removes only remaining resources', async t => {
  const store = await storeFixture(t);
  let failReview = true;
  const channels = new Map([
    [ids.orders, channelFixture({ key: 'orders', panel: true })],
    [ids.reviews, channelFixture({ key: 'reviews', onDelete: () => {
      if (failReview) throw new Error('temporary Discord failure');
    } })],
    [ids.logs, channelFixture({ key: 'logs' })],
    [ids.shop, channelFixture({ key: 'shop' })],
    [ids.tickets, channelFixture({ key: 'tickets' })],
    [ids.admin, channelFixture({ key: 'admin' })],
  ]);
  const { guild } = guildFixture(channels);
  await assert.rejects(() => unsetupShop(guild, store), /unsetup/i);
  const tombstone = store.getSetting('shop');
  assert.equal(tombstone.uninstalling, true);
  assert.equal(tombstone.orderChannelId, undefined);
  assert.equal(tombstone.panelMessageId, undefined);
  assert.equal(tombstone.reviewChannelId, ids.reviews);
  assert.equal(tombstone.logChannelId, ids.logs);
  assert.equal(tombstone.shopCategoryId, ids.shop);
  assert.equal(tombstone.ticketCategoryId, ids.tickets);
  assert.equal(tombstone.adminCategoryId, ids.admin);

  failReview = false;
  const retry = await unsetupShop(guild, store);
  assert.deepEqual(retry.deleted, [
    'reviewChannelId', 'logChannelId', 'shopCategoryId', 'ticketCategoryId', 'adminCategoryId',
  ]);
  assert.equal(store.getSetting('shop'), null);
});

test('setup is blocked while an unsetup tombstone remains', async t => {
  const store = await storeFixture(t, { uninstalling: true, reviewChannelId: ids.reviews });
  let touched = false;
  const guild = {
    id: ids.guild,
    roles: { fetch: async () => { touched = true; } },
  };
  await assert.rejects(() => setupShop(guild, store, {
    guildId: ids.guild,
    adminRoleIds: [],
  }), /unsetup/i);
  assert.equal(touched, false);
});

test('tombstone is durable before the first Discord request', async t => {
  const store = await storeFixture(t);
  let firstRequest = true;
  const guild = {
    id: ids.guild,
    channels: { fetch: async () => {
      if (firstRequest) {
        firstRequest = false;
        assert.equal(store.getSetting('shop').uninstalling, true);
      }
      return null;
    } },
  };
  await unsetupShop(guild, store);
  assert.equal(firstRequest, false);
  assert.equal(store.getSetting('shop'), null);
});

test('untracked channels and category children are not deleted', async t => {
  const store = await storeFixture(t, { shopCategoryId: ids.shop });
  const unrelated = { id: '212121212121212121', name: 'สั่งซื้อสินค้า', delete: async () => assert.fail('unrelated room deleted') };
  const category = channelFixture({ key: 'shop', children: 1 });
  const channels = new Map([[ids.shop, category], [unrelated.id, unrelated]]);
  const { guild, fetches } = guildFixture(channels);
  await unsetupShop(guild, store);
  assert.equal(category.deleted, true);
  assert.deepEqual(fetches, [ids.shop]);
  assert.equal(store.getSetting('shop'), null);
});

test('all unfinished ticket states block unsetup including a channel creation still in progress', async t => {
  for (const status of ['open', 'paid', 'closing', 'archived']) {
    await t.test(status, async t => {
      const store = await storeFixture(t);
      store.createTicket({ id: ids.ticket, guild_id: ids.guild, user_id: '222222222222222222', kind: 'order',
        product: 'test', quantity: 1, amount_satang: 100, created_at: new Date().toISOString() });
      store.updateTicket(ids.ticket, { status });
      const { guild, fetches } = guildFixture(new Map());
      await assert.rejects(() => unsetupShop(guild, store));
      assert.deepEqual(fetches, []);
    });
  }
});

test('unsetup command rejects a customer and an admin in a different guild', async t => {
  const store = await storeFixture(t);
  const { guild, fetches } = guildFixture(new Map());
  const config = { guildId: ids.guild, adminUserIds: ['232323232323232323'], adminRoleIds: [] };
  const service = new TicketService({ client: {}, config, store });
  for (const [userId, guildId] of [['242424242424242424', ids.guild], ['232323232323232323', ids.otherGuild]]) {
    const replies = [];
    const interaction = {
      guild, guildId, user: { id: userId }, member: { roles: [] },
      commandName: 'unsetup', inGuild: () => true, isChatInputCommand: () => true,
      reply: async payload => { replies.push(payload); },
      deferReply: async () => assert.fail('unauthorized command deferred'),
    };
    await service.onInteraction(interaction);
    assert.equal(replies.length, 1);
    assert.match(JSON.stringify(replies), /แอดมิน|staff/i);
  }
  assert.deepEqual(fetches, []);
  assert.deepEqual(store.getSetting('shop'), state());
});

test('authorized unsetup command removes resources and sends a successful ephemeral response', async t => {
  const f = await serviceFixture(t);
  const interaction = f.interaction();
  await f.service.onInteraction(interaction);
  assert.equal(interaction.deferOptions.flags, MessageFlags.Ephemeral);
  assert.equal(interaction.replies.length, 1);
  assert.match(JSON.stringify(interaction.replies), /Shop setup removed.*6 resources/);
  assert.equal(f.deletes.length, 6);
  assert.equal(f.store.getSetting('shop'), null);
});

test('unsetup shares the setup command lock and cannot delete during an ongoing setup', async t => {
  const f = await serviceFixture(t);
  // Use no prior state so setup creates channels after the blocked request completes.
  f.store.setSetting('shop', null);
  let enterSetup, releaseSetup;
  const entered = new Promise(resolve => { enterSetup = resolve; });
  const held = new Promise(resolve => { releaseSetup = resolve; });
  f.guild.roles.fetch = async () => { enterSetup(); await held; return new Map(); };
  const setupInteraction = f.interaction({ commandName: 'setup' });
  const setup = f.service.onInteraction(setupInteraction);
  await entered;
  const unsetupInteraction = f.interaction();
  try {
    await f.service.onInteraction(unsetupInteraction);
    assert.equal(unsetupInteraction.deferOptions.flags, MessageFlags.Ephemeral);
    assert.match(JSON.stringify(unsetupInteraction.replies), /already in progress|กำลังดำเนินการ/);
    assert.deepEqual(f.deletes, []);
    assert.deepEqual(f.creates, []);
  } finally {
    releaseSetup();
    await setup;
  }
  assert.match(JSON.stringify(setupInteraction.replies), /Shop is ready/);
  assert.equal(f.creates.length, 6);
});

test('stale shop button and direct open cannot create a ticket during unsetup', async t => {
  const f = await serviceFixture(t);
  f.store.setSetting('shop', { ...state(), uninstalling: true });
  const interaction = f.interaction({
    commandName: undefined, customId: 'shop:support', user: { id: '292929292929292929', username: 'customer' },
    isChatInputCommand: () => false, isButton: () => true,
  });
  await f.service.onInteraction(interaction);
  assert.equal(f.store.unfinishedTickets(ids.guild).length, 0);
  assert.equal(f.creates.length, 0);
  assert.equal(interaction.replies.length, 1);
  await assert.rejects(() => f.service.open(interaction, { kind: 'support', product: 'Help', quantity: 1 }));
  assert.equal(f.store.unfinishedTickets(ids.guild).length, 0);
  assert.equal(f.creates.length, 0);
});

test('purchase startup rechecks setup after defer before creating a session', async t => {
  const f = await serviceFixture(t);
  const interaction = f.interaction({ user: { id: '303030303030303030', username: 'customer' } });
  interaction.deferReply = async () => {
    interaction.deferred = true;
    f.store.setSetting('shop', { ...state(), uninstalling: true });
  };
  await assert.rejects(() => f.service.startPurchase(interaction));
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM purchase_sessions').get().n, 0);
  assert.equal(f.creates.length, 0);
});

test('purchase methods stop using a saved session while cleanup is pending', async t => {
  const f = await serviceFixture(t);
  const customerId = '313131313131313131';
  f.store.createPurchaseSession({ id: ids.session, guild_id: ids.guild, user_id: customerId,
    channel_id: ids.orders, product: 'Test', expires_at: Date.now() + 60000 });
  f.store.setSetting('shop', { ...state(), uninstalling: true });
  assert.throws(() => f.service.requirePurchaseSession(f.interaction({ user: { id: customerId } }), ids.session));
  assert.equal(f.store.getPurchaseSession(ids.session).state, 'payment');
});

test('setup installs a fresh panel after successful unsetup', async t => {
  const f = await serviceFixture(t);
  await f.service.onInteraction(f.interaction());
  assert.equal(f.store.getSetting('shop'), null);
  const interaction = f.interaction({ commandName: 'setup' });
  await f.service.onInteraction(interaction);
  assert.match(JSON.stringify(interaction.replies), /Shop is ready/);
  const fresh = f.store.getSetting('shop');
  assert.equal(fresh.uninstalling, undefined);
  assert.notEqual(fresh.orderChannelId, ids.orders);
  assert.equal(fresh.panelMessageId, '272727272727272727');
  assert.equal(f.creates.length, 6);
  assert.equal(f.sends.length, 1);
});
