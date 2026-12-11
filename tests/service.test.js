import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChannelType, Collection, ComponentType, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { TicketService } from '../src/service.js';
import { Store } from '../src/store.js';

const ids = {
  guild: '111111111111111111', bot: '222222222222222222', customer: '333333333333333333',
  admin: '444444444444444444', other: '555555555555555555', room: '666666666666666666',
  log: '777777777777777777', reviews: '888888888888888888',
  orders: '999999999999999999', panel: '121212121212121212', category: '101010101010101010',
};

const data = value => JSON.parse(JSON.stringify(value));
const flatten = components => components.flatMap(component => [component,...flatten(component.components || [])]);

function messageHarness(channel, prefix = 'payment') {
  const history = [], saved = new Map(), posts = [], edits = [], deleted = [], fetches = [];
  const seed = ({id,author = {id:ids.bot},components = [],attachments = []}) => {
    const message = {id,author,components:data(components),attachments,deleted:false,
      async edit(payload) {
        edits.push(payload); message.payload=payload; message.components=data(payload.components);
        message.attachments=payload.files || []; return message;
      },
      async delete() {message.deleted=true;saved.delete(id);deleted.push(id);return message;},
    };
    history.push(message); saved.set(id,message); return message;
  };
  channel.messages = {async fetch(query) {
    fetches.push(query);
    if (typeof query === 'string') {
      const message=saved.get(query);
      if (!message) throw Object.assign(new Error('Unknown Message'),{code:10008});
      return message;
    }
    let entries=[...history].reverse();
    if (query.before) entries=entries.slice(entries.findIndex(message=>message.id===query.before)+1);
    return new Collection(entries.filter(message=>!message.deleted).slice(0,query.limit).map(message=>[message.id,message]));
  }};
  channel.send=async payload=>{
    posts.push(payload);
    const message=seed({id:`${prefix}-${posts.length}`,components:payload.components});
    message.payload=payload; message.attachments=payload.files || []; return message;
  };
  return {history,saved,posts,edits,deleted,fetches,seed};
}

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ticket-service-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = {
    guildId: ids.guild, adminUserIds: [ids.admin], adminRoleIds: [], shopName: 'ร้านทดสอบ',
    bankName: 'ธนาคาร', bankAccount: '0123456789', accountName: 'เจ้าของร้าน', promptpayId: '',
    catalog: {}, dataDir: dir,
  };
  store.setSetting('shop', { logChannelId: ids.log, reviewChannelId: ids.reviews });
  store.createTicket({
    id: 'ticket-under-test', guild_id: ids.guild, user_id: ids.customer, kind: 'order',
    product: 'สินค้าทดสอบ', quantity: 1, amount_satang: 10000, created_at: new Date().toISOString(),
  });
  store.updateTicket('ticket-under-test', { channel_id: ids.room, paid_at: new Date().toISOString(), ...overrides });
  const logPosts = [], dmPosts = [], publicPosts = [], overwriteCalls = [], events = [];
  const log = {
    id: ids.log, guildId: ids.guild, isTextBased: () => true,
    async send(payload) { logPosts.push(payload); events.push('log'); return { id: `log-${logPosts.length}` }; },
  };
  const reviews = {
    id: ids.reviews, guildId: ids.guild, isTextBased: () => true,
    messages: { async fetch() { return new Collection(); } },
    async send(payload) {
      publicPosts.push(payload); return { id: `review-${publicPosts.length}`, nonce: payload.nonce };
    },
  };
  const dm = {
    async send(payload) { dmPosts.push(payload); events.push('dm'); return { id: `dm-${dmPosts.length}` }; },
  };
  const client = {
    user: { id: ids.bot },
    channels: { async fetch(id) { return id === ids.log ? log : id === ids.reviews ? reviews : id === ids.room ? channel : null; } },
    users: { async fetch() { return { async createDM() { return dm; } }; } },
  };
  const guild = { id: ids.guild, ownerId: ids.admin, client };
  const channel = {
    id: ids.room, guildId: ids.guild, guild, name: 'order-customer', deleted: false,
    permissionOverwrites: {
      async set(overwrites) { overwriteCalls.push(overwrites); events.push('freeze'); },
    },
    async delete() { channel.deleted = true; events.push('delete'); },
  };
  const panels = messageHarness(channel);
  const archiveFiles = [{ attachment: path.join(dir, 'archive.zip'), name: 'ticket-archive.zip' }];
  const archive = async () => { events.push('archive'); return { files: archiveFiles, messageCount: 3, attachmentCount: 1 }; };
  const service = new TicketService({ client, config, store, archive });
  return {
    service, store, config, client, channel, guild, log, reviews, dm,
    logPosts, dmPosts, publicPosts, overwriteCalls, events, archiveFiles, panels,
    get ticket() { return store.getTicket('ticket-under-test'); },
  };
}

function interaction(f, changes = {}) {
  const result = {
    user: { id: ids.customer }, guildId: ids.guild, channelId: ids.room,
    guild: f.guild, channel: f.channel, member: { roles: [] },
    customId: 'review:stars:ticket-under-test', values: ['5'], deferred: false, replied: false,
    replies: [],
    inGuild: () => true,
    isButton: () => false,
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    isStringSelectMenu: () => true,
    async deferReply(options) { result.deferred = true; result.deferOptions = options; },
    async reply(payload) { result.replied = true; result.replies.push(payload); },
    async editReply(payload) { result.replies.push(payload); },
    ...changes,
  };
  return result;
}

async function shopFixture(t) {
  const f = await fixture(t, { status: 'closed' });
  f.config.catalog = { 'สินค้าทดสอบ': '199.50' };
  f.store.setSetting('shop', {
    ...f.store.getSetting('shop'), orderChannelId: ids.orders,
    panelMessageId: ids.panel, ticketCategoryId: ids.category,
  });
  const created = [], posts = [];
  f.guild.channels = {
    async create(options) {
      const channel = {
        id: '676767676767676767', guildId: ids.guild, guild: f.guild, name: options.name,
      };
      const panels=messageHarness(channel,'control');
      const send=channel.send;
      channel.send=async payload=>{posts.push(payload);return send(payload);};
      created.push({ options, channel, panels });
      return channel;
    },
    async fetch(id) { return created.find(({ channel }) => channel.id === id)?.channel ?? null; },
  };
  return { ...f, created, posts };
}

test('order modal creates one private room, stores catalogue total and reuses an active order', async (t) => {
  const f = await shopFixture(t);
  const orderInteraction = () => interaction(f, {
    user: { id: ids.customer, username: 'Happy Customer' }, channelId: ids.orders,
    customId: 'shop:order-modal', isModalSubmit: () => true, isStringSelectMenu: () => false,
    fields: { getTextInputValue: (key) => key === 'product' ? 'สินค้าทดสอบ' : '3' },
  });
  const first = orderInteraction();
  await f.service.onInteraction(first);
  const active = f.store.getActiveTicket(ids.guild, ids.customer);
  assert.ok(active, 'order modal must create an active database record');
  assert.equal(active.kind, 'order');
  assert.equal(active.product, 'สินค้าทดสอบ');
  assert.equal(active.quantity, 3);
  assert.equal(active.amount_satang, 59850);
  assert.equal(active.control_message_id, 'control-1');
  assert.equal(active.payment_message_id,active.control_message_id);
  assert.equal(f.created.length, 1);
  const { options, channel } = f.created[0];
  assert.equal(options.name, 'order-happy-customer');
  assert.equal(options.type, ChannelType.GuildText);
  assert.equal(options.parent, ids.category);
  assert.equal(options.topic, `shop-ticket:${active.id}`);
  const everyone = options.permissionOverwrites.find((entry) => entry.id === ids.guild);
  const owner = options.permissionOverwrites.find((entry) => entry.id === ids.customer);
  assert.ok(everyone.deny.includes(P.ViewChannel));
  assert.ok(everyone.deny.includes(P.CreatePublicThreads));
  assert.ok(owner.allow.includes(P.ViewChannel));
  assert.ok(owner.allow.includes(P.SendMessages));
  assert.match(JSON.stringify(f.posts[0]), /598\.50 THB/);
  const repeated = orderInteraction();
  await f.service.onInteraction(repeated);
  assert.equal(f.created.length, 1);
  assert.equal(f.posts.length, 1);
  assert.equal(f.store.getActiveTicket(ids.guild, ids.customer).id, active.id);
  assert.match(JSON.stringify(repeated.replies), new RegExp(channel.id));
});

test('support button opens a private conversation immediately without displaying any modal', async (t) => {
  const f = await shopFixture(t);
  let modalShown = false;
  const i = interaction(f, {
    user: { id: ids.customer, username: 'Support Customer' }, channelId: ids.orders,
    customId: 'shop:support', message: { id: ids.panel },
    isButton: () => true, isStringSelectMenu: () => false,
    async showModal() { modalShown = true; },
  });
  await f.service.onInteraction(i);
  const active = f.store.getActiveTicket(ids.guild, ids.customer);
  assert.ok(active);
  assert.equal(active.kind, 'support');
  assert.equal(active.amount_satang, null);
  assert.equal(active.product, 'สอบถาม / แจ้งปัญหา');
  assert.equal(modalShown, false);
  assert.equal(f.created.length, 1);
  assert.ok(i.deferOptions.flags & MessageFlags.Ephemeral);
});

test('payment modal updates one shared card before the buyer selects a real PromptPay QR', async (t) => {
  const f = await fixture(t, { amount_satang: null, paid_at: null });
  f.config.promptpayId = '0812345678';
  const {posts,edits,saved}=f.panels;
  const i = interaction(f, {
    user: { id: ids.admin }, customId: 'ticket:payment-modal',
    isModalSubmit: () => true, isStringSelectMenu: () => false,
    fields: { getTextInputValue: () => '199.50' },
  });
  await f.service.onInteraction(i);
  assert.equal(f.ticket.amount_satang, 19950);
  assert.equal(posts.length, 1, 'payment and controls share one persistent card');
  const payment = posts[0];
  assert.ok(payment.flags & MessageFlags.IsComponentsV2);
  assert.equal(payment.flags & MessageFlags.Ephemeral, 0);
  assert.equal(payment.files, undefined);
  assert.equal(f.ticket.payment_message_id, 'payment-1');
  assert.equal(f.ticket.control_message_id,'payment-1');
  const chooser = JSON.parse(JSON.stringify(payment.components));
  const chooseMenu = flatten(chooser).find(component=>component.type===ComponentType.StringSelect);
  assert.equal(chooseMenu.custom_id, `payment:choose:${f.ticket.id}`);
  assert.deepEqual(chooseMenu.options.map((option) => option.value), ['promptpay', 'bank']);
  assert.doesNotMatch(JSON.stringify(chooser), /0812345678|0123456789|attachment:\/\//);
  const selected = interaction(f, {
    customId: `payment:choose:${f.ticket.id}`, values: ['promptpay'],
    message:saved.get(f.ticket.payment_message_id),
  });
  await f.service.onInteraction(selected);
  assert.equal(f.ticket.payment_method, 'promptpay');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].attachments, []);
  assert.equal(edits[0].files[0].name, 'qr.png');
  const png = edits[0].files[0].attachment;
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  // qrcode rounds its requested width to a whole module scale.
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  assert.ok(width >= 700 && width <= 720);
  assert.equal(height, width);
  assert.ok(png.length > 1000);
  const serialized = JSON.parse(JSON.stringify(edits[0].components));
  const gallery = serialized[0].components.find((component) => component.type === ComponentType.MediaGallery);
  assert.equal(gallery.items[0].media.url, 'attachment://qr.png');
  assert.match(JSON.stringify(serialized), /199\.50 THB/);
  assert.equal(f.ticket.control_message_id, 'payment-1');
  assert.equal(posts.length,1);
  assert.match(JSON.stringify(i.replies), /Payment updated/);
  assert.match(JSON.stringify(selected.replies), /Selected/);
});

async function paymentFixture(t, overrides = {}) {
  const f = await fixture(t, { paid_at: null, payment_message_id: 'current-payment', ...overrides });
  Object.assign(f.config, {
    promptpayId: '0812345678', trueMoneyPhone: '0898765432',
    trueMoneyAccountName: 'เจ้าของวอลเล็ท', paypalUrl: 'https://paypal.me/example',
  });
  const paymentEdits = f.panels.edits;
  const paymentMessage=f.panels.seed({id:'current-payment'});
  f.store.updateTicket(f.ticket.id, { control_message_id: paymentMessage.id });
  const choose = (value, changes = {}) => interaction(f, {
    customId: `payment:choose:${f.ticket.id}`, values: [value],
    message: paymentMessage, ...changes,
  });
  return { ...f, paymentEdits, paymentMessage, choose };
}

test('switching from PromptPay to bank, wallet or a payment link removes the previous QR attachment', async (t) => {
  const f = await paymentFixture(t);
  const readTicket = () => f.store.getTicket('ticket-under-test');
  await f.service.selectPayment(f.choose('promptpay'));
  assert.equal(f.paymentEdits[0].files[0].name, 'qr.png');
  const expectedDetails = { bank: '0123456789', wallet: '0898765432', paypal: 'https://paypal.me/example' };
  for (const method of ['bank', 'wallet', 'paypal']) {
    await f.service.selectPayment(f.choose(method));
    const edited = f.paymentEdits.at(-1);
    assert.deepEqual(edited.attachments, []);
    assert.deepEqual(edited.files, []);
    const serialized = JSON.parse(JSON.stringify(edited.components));
    assert.equal(serialized[0].components.some((component) => component.type === ComponentType.MediaGallery), false);
    assert.ok(JSON.stringify(serialized).includes(expectedDetails[method]));
    assert.equal(readTicket().payment_method, method);
    assert.equal(readTicket().status, 'open');
    assert.equal(readTicket().paid_at, null);
  }
  assert.equal(f.paymentEdits.length, 4);
  assert.equal(f.panels.posts.length,0);
});

test('shop staff can select a method for a customer without marking the ticket paid', async (t) => {
  const f = await paymentFixture(t);
  await f.service.selectPayment(f.choose('bank', { user: { id: ids.admin } }));
  const ticket = f.store.getTicket('ticket-under-test');
  assert.equal(ticket.payment_method, 'bank');
  assert.equal(ticket.paid_at, null);
  assert.equal(ticket.status, 'open');
  assert.equal(f.paymentEdits.length, 1);
});

test('payment choices reject intruders, stale messages, foreign ticket IDs, paid orders and disabled methods', async (t) => {
  for (const invalid of ['intruder', 'stale', 'foreign-ticket', 'paid', 'disabled']) {
    await t.test(invalid, async (t) => {
      const f = await paymentFixture(t, { payment_method: 'bank' });
      const changes = invalid === 'intruder' ? { user: { id: ids.other } }
        : invalid === 'stale' ? { message: { id: 'old-payment', async edit() { throw new Error('must not edit stale payment'); } } }
          : invalid === 'foreign-ticket' ? { customId: 'payment:choose:other-ticket' } : {};
      if (invalid === 'paid') f.store.updateTicket('ticket-under-test', { paid_at: new Date().toISOString() });
      const before = f.store.getTicket('ticket-under-test');
      await assert.rejects(() => f.service.selectPayment(f.choose(invalid === 'disabled' ? 'not-enabled' : 'wallet', changes)));
      const after = f.store.getTicket('ticket-under-test');
      assert.equal(after.payment_method, before.payment_method);
      assert.equal(after.amount_satang, before.amount_satang);
      assert.equal(after.status, before.status);
      assert.equal(after.paid_at, before.paid_at);
      assert.equal(f.paymentEdits.length, 0);
      assert.equal(f.panels.posts.length, 0);
    });
  }
});

test('failed payment-card edits never commit the selected method', async (t) => {
  const f = await paymentFixture(t, { payment_method: 'bank' });
  f.paymentMessage.edit = async () => { throw new Error('Discord edit failed'); };
  await assert.rejects(() => f.service.selectPayment(f.choose('wallet')), /Discord edit failed/);
  const ticket = f.store.getTicket('ticket-under-test');
  assert.equal(ticket.payment_method, 'bank');
  assert.equal(ticket.amount_satang, 10000);
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.paid_at, null);
  assert.equal(f.paymentEdits.length, 0);
  assert.equal(f.panels.posts.length, 0);
});

test('admin payment confirmation persists paid state and renames the room idempotently', async (t) => {
  const f = await fixture(t, { paid_at: null });
  const names = [], cards = f.panels.edits;
  f.channel.setName = async (name) => { names.push(name); f.channel.name = name; };
  const card = f.panels.seed({id:'existing-control',components:legacyControls()});
  f.store.updateTicket(f.ticket.id, { control_message_id: card.id });
  const adminButton = () => interaction(f, {
    user: { id: ids.admin }, customId: 'ticket:paid',
    isButton: () => true, isStringSelectMenu: () => false,
  });
  await f.service.onInteraction(adminButton());
  assert.equal(f.ticket.status, 'paid');
  assert.ok(f.ticket.paid_at);
  const firstPaidAt = f.ticket.paid_at;
  assert.deepEqual(names, ['paid-customer']);
  assert.match(JSON.stringify(cards[0]), /Paid\. Awaiting delivery/);
  await f.service.onInteraction(adminButton());
  assert.equal(f.ticket.paid_at, firstPaidAt);
  assert.ok(names.length >= 1);
  assert.ok(names.every((name) => name === 'paid-customer'));
  assert.equal(f.channel.name, 'paid-customer');
});

test('repeated Payment Options edits one card and updates its QR when the total changes', async t => {
  const f=await fixture(t,{paid_at:null,payment_method:'promptpay'});
  f.config.promptpayId='0812345678';
  await f.service.refreshPanel(f.ticket,f.channel);
  const id=f.ticket.control_message_id;
  const originalQr=f.panels.posts[0].files[0].attachment;
  const adminButton=()=>interaction(f,{user:{id:ids.admin},customId:'ticket:payment',isButton:()=>true,isStringSelectMenu:()=>false});
  await f.service.onInteraction(adminButton());
  await f.service.onInteraction(adminButton());
  assert.equal(f.panels.posts.length,1);
  assert.equal(f.panels.edits.length,2);
  assert.equal(f.ticket.control_message_id,id);
  assert.equal(f.ticket.payment_message_id,id);
  await f.service.sendPayment(f.ticket,f.channel,29950);
  const changed=f.panels.edits.at(-1);
  assert.notDeepEqual(changed.files[0].attachment,originalQr);
  assert.match(JSON.stringify(changed.components),/299\.50 THB/);
  assert.deepEqual(changed.attachments,[]);
  assert.equal(f.panels.posts.length,1);
  assert.equal(f.ticket.amount_satang,29950);
});

test('marking a QR order paid updates the same card and removes the QR and payment selector', async t => {
  const f=await fixture(t,{paid_at:null,payment_method:'promptpay'});
  f.config.promptpayId='0812345678';
  await f.service.refreshPanel(f.ticket,f.channel);
  const id=f.ticket.control_message_id;
  f.channel.setName=async name=>{f.channel.name=name;};
  await f.service.onInteraction(interaction(f,{user:{id:ids.admin},customId:'ticket:paid',isButton:()=>true,isStringSelectMenu:()=>false}));
  const paid=f.panels.edits.at(-1),components=flatten(data(paid.components));
  assert.equal(f.panels.posts.length,1);
  assert.equal(f.ticket.control_message_id,id);assert.equal(f.ticket.payment_message_id,id);
  assert.equal(f.ticket.status,'paid');
  assert.deepEqual(paid.attachments,[]);assert.deepEqual(paid.files,[]);
  assert.equal(components.some(component=>[ComponentType.MediaGallery,ComponentType.StringSelect].includes(component.type)),false);
  assert.doesNotMatch(JSON.stringify(paid),/0812345678/);
  assert.match(JSON.stringify(paid),/Awaiting delivery/);
  assert.ok(components.some(component=>component.custom_id==='ticket:close'));
});

function legacyControls() {
  return [{type:ComponentType.Container,components:[{type:ComponentType.ActionRow,components:[
    {type:ComponentType.Button,custom_id:'ticket:payment',label:'Payment Options',style:1},
  ]}]}];
}
function legacyPayment(ticketId) {
  return [{type:ComponentType.Container,components:[{type:ComponentType.ActionRow,components:[
    {type:ComponentType.StringSelect,custom_id:`payment:choose:${ticketId}`,options:[{label:'Bank Transfer',value:'bank'}]},
  ]}]}];
}

test('restart merges legacy cards and older duplicate menus while preserving chat, slips and unrelated messages', async t => {
  const f=await fixture(t,{paid_at:null,payment_method:'bank',control_message_id:'old-control',payment_message_id:'old-payment'});
  f.panels.seed({id:'orphan-payment',components:legacyPayment(f.ticket.id)});
  for(let index=0;index<101;index++)f.panels.seed({id:`chat-${index}`,author:{id:ids.customer},components:[]});
  f.panels.seed({id:'old-control',components:legacyControls()});
  f.panels.seed({id:'old-payment',components:legacyPayment(f.ticket.id)});
  const customer=f.panels.seed({id:'customer-slip',author:{id:ids.customer},components:legacyControls(),attachments:[{name:'receipt.png'}]});
  f.panels.seed({id:'other-bot',author:{id:ids.other},components:legacyControls()});
  f.panels.seed({id:'unrelated-bot',components:[{type:ComponentType.TextDisplay,content:'Order delivered'}]});
  f.panels.seed({id:'other-ticket-menu',components:legacyPayment('another-ticket')});
  const restarted=new TicketService({client:f.client,config:f.config,store:f.store});
  await restarted.refreshActivePanels();
  assert.equal(f.panels.posts.length,0);
  assert.equal(f.ticket.control_message_id,'old-control');assert.equal(f.ticket.payment_message_id,'old-control');
  assert.deepEqual(new Set(f.panels.deleted),new Set(['old-payment','orphan-payment']));
  assert.equal(f.panels.saved.get('customer-slip'),customer);assert.deepEqual(customer.attachments,[{name:'receipt.png'}]);
  for(const id of ['other-bot','unrelated-bot','other-ticket-menu','chat-0','chat-100'])assert.ok(f.panels.saved.has(id));
  assert.match(JSON.stringify(f.panels.saved.get('old-control').payload),/0123456789/);
  assert.ok(f.panels.fetches.some(query=>query.before),'migration must reach older history pages');
  assert.equal(f.store.getSetting(`compact-panel:${f.ticket.id}`),true);
  const historyCalls=f.panels.fetches.filter(query=>typeof query!=='string').length;
  await restarted.refreshActivePanels();
  assert.equal(f.panels.fetches.filter(query=>typeof query!=='string').length,historyCalls,'completed migration must not rescan old chat');
  assert.equal(f.panels.posts.length,0);
});

test('failed legacy-card deletion stays retryable after canonical message IDs were saved', async t => {
  const f=await fixture(t,{paid_at:null,control_message_id:'old-control',payment_message_id:'old-payment'});
  f.panels.seed({id:'old-control',components:legacyControls()});
  const oldPayment=f.panels.seed({id:'old-payment',components:legacyPayment(f.ticket.id)});
  const remove=oldPayment.delete;let attempts=0;
  oldPayment.delete=async()=>{if(++attempts===1)throw new Error('temporary deletion failure');return remove();};
  t.mock.method(console,'error',()=>{});
  await f.service.refreshActivePanels();
  assert.equal(f.ticket.control_message_id,f.ticket.payment_message_id);
  assert.equal(f.store.getSetting(`compact-panel:${f.ticket.id}`),null);
  assert.ok(f.panels.saved.has('old-payment'));
  const restarted=new TicketService({client:f.client,config:f.config,store:f.store});
  await restarted.refreshActivePanels();
  assert.equal(attempts,2);assert.equal(f.panels.saved.has('old-payment'),false);
  assert.equal(f.store.getSetting(`compact-panel:${f.ticket.id}`),true);
  assert.equal(f.panels.posts.length,0);
});

test('a missing control message reuses the saved payment card without creating another message', async t => {
  const f=await fixture(t,{paid_at:null,payment_method:'bank',control_message_id:'deleted-control',payment_message_id:'surviving-payment'});
  f.panels.seed({id:'surviving-payment',components:legacyPayment(f.ticket.id)});
  await f.service.refreshPanel(f.ticket,f.channel);
  assert.equal(f.ticket.control_message_id,'surviving-payment');assert.equal(f.ticket.payment_message_id,'surviving-payment');
  assert.equal(f.panels.posts.length,0);assert.equal(f.panels.edits.length,1);
  assert.match(JSON.stringify(f.panels.edits[0]),/0123456789/);
  assert.ok(flatten(data(f.panels.edits[0].components)).some(component=>component.custom_id==='ticket:close'));
});

test('untracked history recovery ignores customer controls and cards belonging to another bot', async t => {
  const f=await fixture(t,{paid_at:null});
  f.panels.seed({id:'customer',author:{id:ids.customer},components:legacyControls()});
  f.panels.seed({id:'other-bot',author:{id:ids.other},components:legacyControls()});
  await f.service.refreshPanel(f.ticket,f.channel);
  assert.equal(f.panels.posts.length,1);assert.equal(f.panels.edits.length,0);
  assert.equal(f.ticket.control_message_id,'payment-1');
  assert.equal(f.panels.saved.has('customer'),true);assert.equal(f.panels.saved.has('other-bot'),true);
});

test('customer pressing an admin button gets a private error without mutating a ticket', async (t) => {
  const f = await fixture(t);
  const i = interaction(f, { customId: 'ticket:close', isButton: () => true, isStringSelectMenu: () => false });
  await f.service.onInteraction(i);
  assert.equal(f.ticket.status, 'open');
  assert.equal(f.channel.deleted, false);
  assert.equal(f.events.length, 0);
  assert.equal(i.replies.length, 1);
  assert.ok(i.replies[0].flags & MessageFlags.Ephemeral);
  assert.match(JSON.stringify(i.replies), /แอดมิน/);
});

test('an admin in another guild cannot control this shop ticket', async (t) => {
  const f = await fixture(t);
  const i = interaction(f, {
    user: { id: ids.admin }, guildId: ids.other,
    customId: 'ticket:paid', isButton: () => true, isStringSelectMenu: () => false,
  });
  await f.service.onInteraction(i);
  assert.equal(f.ticket.status, 'open');
  assert.equal(f.events.length, 0);
});

test('archive failure leaves the room intact and durably marked for retry', async (t) => {
  const f = await fixture(t);
  f.service.archive = async () => { throw new Error('slip upload failed'); };
  await assert.rejects(() => f.service.closeTicket(f.ticket, f.channel, ids.admin), /slip upload/);
  assert.equal(f.channel.deleted, false);
  assert.equal(f.ticket.status, 'closing');
  assert.equal(f.ticket.closing_by, ids.admin);
  assert.equal(f.dmPosts.length, 0);
  assert.equal(f.store.pendingClosures().length, 1);
  const customer = f.overwriteCalls[0].find((overwrite) => overwrite.id === ids.customer);
  assert.ok(customer.deny.includes(P.SendMessages));
  assert.ok(customer.deny.includes(P.AttachFiles));
  assert.ok(!customer.allow.includes(P.SendMessages));
  assert.ok(!customer.allow.includes(P.AttachFiles));
});

test('archive must finish before customer delivery and deletion', async (t) => {
  const f = await fixture(t);
  await f.service.closeTicket(f.ticket, f.channel, ids.admin);
  assert.deepEqual(f.events, ['freeze', 'archive', 'dm', 'dm', 'delete']);
  assert.equal(f.ticket.status, 'closed');
  assert.ok(f.ticket.closed_at);
  assert.equal(f.ticket.dm_sent, 1);
  assert.equal(f.dmPosts.length, 2);
  assert.equal(f.dmPosts[0].files[0].name, 'ticket-archive.zip');
  assert.ok(f.dmPosts[0].flags & MessageFlags.IsComponentsV2);
  assert.match(JSON.stringify(f.dmPosts[1]), /review:open:ticket-under-test/);
  assert.equal(f.store.getDmUploads(f.ticket.id).length, 1);
});

test('closed DMs are recorded as a delivery failure while complete archive allows deletion', async (t) => {
  const f = await fixture(t);
  f.client.users.fetch = async () => { throw Object.assign(new Error('Cannot send messages'), { code: 50007 }); };
  await f.service.closeTicket(f.ticket, f.channel, ids.admin);
  assert.equal(f.ticket.status, 'closed');
  assert.equal(f.ticket.dm_sent, 0);
  assert.equal(f.ticket.dm_error, '50007');
  assert.equal(f.channel.deleted, true);
  assert.equal(f.logPosts.length, 1);
  assert.match(JSON.stringify(f.logPosts), /ส่ง DM/);
  assert.deepEqual(f.events, ['freeze', 'archive', 'log', 'delete']);
});

test('a saved archive can finish closure after a deleted-channel acknowledgement is lost', async (t) => {
  const f = await fixture(t, { status: 'archived', dm_sent: 1 });
  let receivedChannel = 'not-called';
  f.service.archive = async ({ channel }) => { receivedChannel = channel; return { files: f.archiveFiles }; };
  await f.service.closeTicket(f.ticket, null, ids.admin);
  assert.equal(receivedChannel, null);
  assert.equal(f.ticket.status, 'closed');
  assert.equal(f.dmPosts.length, 0);
});

test('unfinished archive with missing room fails closed', async (t) => {
  const f = await fixture(t, { status: 'closing' });
  await assert.rejects(() => f.service.closeTicket(f.ticket, null, ids.admin), /disappeared before archival/);
  assert.equal(f.ticket.status, 'closing');
  assert.equal(f.dmPosts.length, 0);
});

test('only the paid ticket owner can submit the public review', async (t) => {
  const f = await fixture(t, { status: 'closed', closed_at: new Date().toISOString() });
  await assert.rejects(() => f.service.review(interaction(f, { user: { id: ids.other } })), /เจ้าของ Ticket/);
  assert.equal(f.publicPosts.length, 0);
  assert.equal(f.ticket.review_rating, null);
});

test('support, unpaid and still-open tickets never generate verified reviews', async (t) => {
  for (const overrides of [{ status: 'open' }, { status: 'closed', paid_at: null }]) {
    const f = await fixture(t, overrides);
    await assert.rejects(() => f.service.review(interaction(f)), /ยืนยันรับเงินและปิดดีล/);
    assert.equal(f.publicPosts.length, 0);
  }
  const f = await fixture(t, { status: 'closed' });
  f.store.db.prepare("UPDATE tickets SET kind='support' WHERE id=?").run(f.ticket.id);
  await assert.rejects(() => f.service.review(interaction(f)), /ยืนยันรับเงินและปิดดีล/);
  assert.equal(f.publicPosts.length, 0);
});

test('one successful review survives service restart and rejects further ratings', async (t) => {
  const f = await fixture(t, { status: 'closed', closed_at: new Date().toISOString() });
  const first = interaction(f);
  await f.service.review(first);
  assert.equal(f.ticket.review_rating, 5);
  assert.equal(f.ticket.review_message_id, 'review-1');
  assert.equal(f.publicPosts.length, 1);
  const restarted = new TicketService({ client: f.client, config: f.config, store: f.store });
  await assert.rejects(() => restarted.review(interaction(f, { values: ['1'] })), /ให้คะแนนดีลนี้ไปแล้ว/);
  assert.equal(f.publicPosts.length, 1);
});

test('overlapping rating interactions cannot publish two reviews', async (t) => {
  const f = await fixture(t, { status: 'closed', closed_at: new Date().toISOString() });
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  f.reviews.send = async (payload) => {
    f.publicPosts.push(payload); started(); await pending; return { id: 'review-once' };
  };
  const first = f.service.review(interaction(f));
  await entered;
  await assert.rejects(() => f.service.review(interaction(f)), /กำลังดำเนินการ/);
  release();
  await first;
  assert.equal(f.publicPosts.length, 1);
  assert.equal(f.ticket.review_message_id, 'review-once');
});

test('a new review does not scan or depend on the size of old review history', async (t) => {
  const f = await fixture(t, { status: 'closed', closed_at: new Date().toISOString() });
  f.reviews.messages.fetch = async () => { throw new Error('history is too large'); };
  await f.service.review(interaction(f));
  assert.equal(f.publicPosts.length, 1);
  assert.equal(f.ticket.review_message_id, 'review-1');
});

test('ambiguous review delivery recovers its durable marker without reposting', async (t) => {
  const f = await fixture(t, { status: 'closed', closed_at: new Date().toISOString() });
  f.reviews.send = async (payload) => {
    f.publicPosts.push(payload);
    throw new Error('response was lost after accepting the message');
  };
  await assert.rejects(() => f.service.review(interaction(f)), /response was lost/);
  assert.equal(f.ticket.review_rating, 5);
  assert.equal(f.ticket.review_message_id, null);
  const accepted = {
    id: 'already-sent', author: { id: ids.bot },
    components: JSON.parse(JSON.stringify(f.publicPosts[0].components)),
  };
  f.reviews.messages.fetch = async () => new Collection([[accepted.id, accepted]]);
  await f.service.review(interaction(f));
  assert.equal(f.publicPosts.length, 1);
  assert.equal(f.ticket.review_message_id, 'already-sent');
});
