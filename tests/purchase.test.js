import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Collection, ComponentType, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { Store } from '../src/store.js';
import { TicketService } from '../src/service.js';
import { DEFAULT_PLANS, getPurchasePlans, parsePurchasePlans, planRevision } from '../src/purchase.js';
import { getPaymentMethods, getPaymentConfig } from '../src/payments.js';

const ids = { guild:'111111111111111111', bot:'222222222222222222', buyer:'333333333333333333',
  admin:'444444444444444444', stranger:'555555555555555555', shop:'666666666666666666',
  panel:'777777777777777777', category:'888888888888888888' };
const data = value => JSON.parse(JSON.stringify(value));
const flatten = components => components.flatMap(component => [component,...flatten(component.components || [])]);

async function fixture(t, plans = [{id:'day',label:'1 Day',description:'24-hour license',days:1,price:'99.50'},
  {id:'week',label:'1 Week',description:'7-day license',days:7,price:'299.00'},
  {id:'lifetime',label:'Lifetime',description:'No expiration',days:null,price:'999.00'}]) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'purchase-test-'));
  let store = new Store(dir);
  const config = { guildId:ids.guild,adminUserIds:[ids.admin],adminRoleIds:[],shopName:'Luminos',
    purchaseProductName:'Premium License',purchasePlans:parsePurchasePlans(JSON.stringify(plans)),
    bankName:'Test Bank',bankAccount:'0123456789',accountName:'Shop Owner',promptpayId:'0812345678',
    catalog:{},dataDir:dir,emojis:{} };
  store.setSetting('shop',{orderChannelId:ids.shop,panelMessageId:ids.panel,ticketCategoryId:ids.category});
  const channels = new Collection(), creates = [], posts = [], edits = [], shopEdits = [];
  channels.set(ids.shop, {id:ids.shop, messages:{async fetch(id) {
    assert.equal(id,ids.panel);
    return {id, async edit(payload){shopEdits.push(data(payload));}};
  }}});
  const client = {user:{id:ids.bot},channels:{async fetch(id) { return channels.get(id); }}};
  const guild = {id:ids.guild,ownerId:ids.admin,client,channels:{
    async fetch(id) { return id ? channels.get(id) : channels; },
    async create(options) {
      const channel = {id:String(900000000000000000n + BigInt(creates.length)),guildId:ids.guild,guild,
        name:options.name,topic:options.topic,messages:{async fetch(query) {
          if (typeof query !== 'string') return new Collection([...channel.saved].reverse());
          const message=channel.saved.get(query);
          if (!message) throw Object.assign(new Error('Unknown Message'),{code:10008});
          return message;
        }},saved:new Map(),
        async send(payload) {
          const message = {id:String(910000000000000000n + BigInt(posts.length)),payload,author:{id:ids.bot},components:data(payload.components),
            async edit(next) { edits.push(next); message.payload=next;message.components=data(next.components);return message; },
            async delete() {channel.saved.delete(message.id);return message;}};
          channel.saved.set(message.id,message); posts.push({channel,payload,message}); return message;
        }};
      creates.push({options,channel}); channels.set(channel.id,channel); return channel;
    },
  }};
  let service = new TicketService({client,config,store});
  t.after(async () => { store.close(); await rm(dir,{recursive:true,force:true}); });
  return {config,client,guild,channels,creates,posts,edits,shopEdits,
    get store() {return store;}, get service() {return service;},
    restart() {store.close();store=new Store(dir);service=new TicketService({client,config,store});},
  };
}

function interaction(f, changes={}) {
  const i = {user:{id:ids.buyer,username:'Buyer'},guildId:ids.guild,channelId:ids.shop,guild:f.guild,
    customId:'shop:order',message:{id:ids.panel},member:{roles:[]},deferred:false,replied:false,
    responses:[],modals:[],deferCalls:[],inGuild:()=>true,isChatInputCommand:()=>false,
    isButton:()=>true,isModalSubmit:()=>false,isStringSelectMenu:()=>false,
    async deferReply(options) {i.deferred=true;i.deferCalls.push(options);},
    async reply(payload) {i.replied=true;i.responses.push(payload);return {id:'ephemeral-purchase'};},
    async editReply(payload) {i.responses.push(payload);return {id:'ephemeral-purchase'};},
    async showModal(modal) {assert.equal(i.deferred,false,'modals cannot follow deferReply');i.replied=true;i.modals.push(modal);},
    ...changes};
  return i;
}

async function begin(f) {
  const i=interaction(f);
  await f.service.onInteraction(i);
  const buttons=flatten(data(i.responses[0]).components).filter(c=>c.type===ComponentType.Button);
  const session=f.store.getPurchaseSession(buttons[0].custom_id.split(':')[2]);
  return {interaction:i,session,buttons};
}
function chooseInteraction(f,session,method='bank',changes={}) {
  return interaction(f,{customId:`purchase:method:${session.id}:${method}`,message:{id:session.message_id},...changes});
}
async function choose(f,session,method='bank') {
  const i=chooseInteraction(f,session,method);
  await f.service.onInteraction(i);
  assert.equal(i.modals.length,1);
  return {interaction:i,session:f.store.getPurchaseSession(session.id)};
}
function finishInteraction(f,session,plan='day',changes={}) {
  return interaction(f,{customId:`purchase:duration:${session.id}:${session.method_id}:${planRevision(session.plans_json)}`,isButton:()=>false,
    isModalSubmit:()=>true,fields:{getStringSelectValues(key){assert.equal(key,'duration');return [plan];}},...changes});
}

test('Buy Product replies privately with payment buttons and creates no room or product text-input modal',async t=>{
  const f=await fixture(t);const started=await begin(f);
  assert.equal(started.interaction.modals.length,0);
  assert.equal(started.interaction.deferCalls[0].flags,MessageFlags.Ephemeral);
  const payload=data(started.interaction.responses[0]);
  assert.ok(payload.flags & MessageFlags.IsComponentsV2);
  assert.deepEqual(started.buttons.map(b=>b.label),['PromptPay QR','Bank Transfer','Refresh Methods']);
  assert.doesNotMatch(JSON.stringify(payload),/0812345678|0123456789|attachment:\/\//);
  assert.equal(f.creates.length,0);assert.equal(f.store.activeTickets().length,0);
  assert.equal(started.session.message_id,'ephemeral-purchase');assert.equal(started.session.state,'payment');
  assert.ok(started.session.expires_at>Date.now());assert.ok(started.session.expires_at<=Date.now()+15*60*1000);
});

test('payment button opens required license dropdown immediately without deferring or exposing payment data',async t=>{
  const f=await fixture(t);const started=await begin(f);const result=await choose(f,started.session,'bank');
  assert.equal(result.interaction.deferCalls.length,0);
  const modal=result.interaction.modals[0].toJSON();
  assert.equal(modal.custom_id,`purchase:duration:${started.session.id}:bank:${planRevision(result.session.plans_json)}`);
  assert.equal(modal.components[0].type,ComponentType.Label);
  const dropdown=modal.components[0].component;
  assert.equal(dropdown.type,ComponentType.StringSelect);assert.equal(dropdown.required,true);
  assert.deepEqual(dropdown.options.map(o=>o.label),['1 Day','1 Week','Lifetime']);
  assert.equal(dropdown.min_values,1);assert.equal(dropdown.max_values,1);
  assert.match(dropdown.options[0].description,/99\.50 THB/);
  assert.equal(result.session.method_id,'bank');assert.equal(result.session.state,'license');
  assert.equal(f.creates.length,0);assert.equal(f.posts.length,0);
});

test('duration submission creates a private ticket, stores selected plan and automatically reveals bank instructions',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  const i=finishInteraction(f,selected.session,'week');await f.service.onInteraction(i);
  const ticket=f.store.getActiveTicket(ids.guild,ids.buyer);
  assert.equal(ticket.product,'Premium License');assert.equal(ticket.quantity,1);
  assert.equal(ticket.license_id,'week');assert.equal(ticket.license_label,'1 Week');assert.equal(ticket.license_days,7);
  assert.equal(ticket.payment_method,'bank');assert.equal(ticket.amount_satang,29900);
  assert.equal(ticket.paid_at,null);assert.equal(ticket.status,'open');assert.equal(f.creates.length,1);
  const overwrites=f.creates[0].options.permissionOverwrites;
  assert.ok(overwrites.find(o=>o.id===ids.guild).deny.includes(P.ViewChannel));
  assert.ok(overwrites.find(o=>o.id===ids.buyer).allow.includes(P.ViewChannel));
  const payment=f.posts.find(post=>post.message.id===ticket.payment_message_id);
  assert.equal(f.posts.length,1,'purchase must send only one combined Ticket card');
  assert.equal(ticket.control_message_id,ticket.payment_message_id);
  assert.ok(payment);assert.match(JSON.stringify(payment.payload),/0123456789/);
  assert.match(JSON.stringify(payment.payload),/1 Week/);assert.match(JSON.stringify(payment.payload),/299\.00 THB/);
  assert.equal(payment.payload.files,undefined);
  const controls=flatten(data(payment.payload).components).filter(component=>component.type===ComponentType.Button).map(component=>component.custom_id);
  assert.ok(!controls.includes('ticket:payment'));assert.ok(controls.includes('ticket:paid'));assert.ok(controls.includes('ticket:close'));
  assert.equal(f.store.getPurchaseSession(started.session.id).ticket_id,ticket.id);
  assert.equal(f.store.getPurchaseSession(started.session.id).state,'completed');
});

test('a PromptPay purchase reveals a real QR after duration submission, never before it',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'promptpay');
  assert.equal(f.posts.length,0);await f.service.finishPurchase(finishInteraction(f,selected.session,'day'));
  const ticket=f.store.getActiveTicket(ids.guild,ids.buyer);
  const payment=f.posts.find(post=>post.message.id===ticket.payment_message_id).payload;
  assert.equal(f.posts.length,1);assert.equal(ticket.control_message_id,ticket.payment_message_id);
  assert.equal(payment.files[0].name,'qr.png');
  assert.deepEqual(payment.files[0].attachment.subarray(0,8),Buffer.from([137,80,78,71,13,10,26,10]));
  assert.equal(flatten(data(payment).components).find(c=>c.type===ComponentType.MediaGallery).items[0].media.url,'attachment://qr.png');
  assert.equal(ticket.amount_satang,9950);assert.equal(ticket.payment_method,'promptpay');
});

test('an unpriced custom plan cannot create a ticket until staff configure its price',async t=>{
  const f=await fixture(t,[{id:'lifetime',label:'Lifetime',description:'Lifetime access',days:null}]);
  const started=await begin(f);
  const i=chooseInteraction(f,started.session,'promptpay');
  await f.service.onInteraction(i);
  assert.equal(i.modals.length,0);
  assert.match(JSON.stringify(i.responses),/setprice/);
  assert.equal(f.creates.length,0);
  assert.equal(f.store.activeTickets().length,0);
});

test('draft selections survive service and SQLite restart before the duration is submitted',async t=>{
  const f=await fixture(t);const started=await begin(f);await choose(f,started.session,'bank');
  f.restart();const saved=f.store.getPurchaseSession(started.session.id);
  assert.equal(saved.method_id,'bank');assert.equal(saved.state,'license');assert.ok(saved.plans_json);
  await f.service.finishPurchase(finishInteraction(f,saved,'day'));
  assert.equal(f.creates.length,1);assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).license_id,'day');
});

test('repeated duration submissions reuse the same ticket and never duplicate payment messages',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const first=f.store.getActiveTicket(ids.guild,ids.buyer),postCount=f.posts.length;
  assert.equal(postCount,1);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  assert.equal(f.creates.length,1);assert.equal(f.posts.length,postCount);
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).id,first.id);
});

test('overlapping final submissions cannot create two private channels',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  const originalCreate=f.guild.channels.create;let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),waiting=new Promise(resolve=>{entered=resolve;});
  f.guild.channels.create=async options=>{entered();await gate;return originalCreate(options);};
  const first=f.service.finishPurchase(finishInteraction(f,selected.session));await waiting;
  await f.service.finishPurchase(finishInteraction(f,selected.session));release();await first;
  assert.equal(f.creates.length,1);assert.equal(f.store.activeTickets().length,1);
});

test('purchase controls reject another customer, guild, channel, expired session and stale message',async t=>{
  for(const invalid of ['buyer','guild','channel','expired','message'])await t.test(invalid,async t=>{
    const f=await fixture(t);const started=await begin(f);let changes={};
    if(invalid==='buyer')changes={user:{id:ids.stranger}};
    if(invalid==='guild')changes={guildId:'999999999999999999'};
    if(invalid==='channel')changes={channelId:'999999999999999999'};
    if(invalid==='message')changes={message:{id:'old-ephemeral'}};
    if(invalid==='expired')f.store.db.prepare('UPDATE purchase_sessions SET expires_at=? WHERE id=?').run(Date.now()-1,started.session.id);
    await assert.rejects(()=>f.service.choosePurchaseMethod(chooseInteraction(f,started.session,'bank',changes)));
    assert.equal(f.creates.length,0);assert.equal(f.store.getPurchaseSession(started.session.id).method_id,null);
  });
});

test('disabled payment methods and removed plans cannot finalize a purchase',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  f.config.bankAccount='';
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/unavailable/);
  f.config.bankAccount='0123456789';f.config.purchasePlans=[];
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/no longer available/);
  assert.equal(f.creates.length,0);assert.equal(f.store.activeTickets().length,0);
});

test('a different payment selection invalidates the earlier open duration modal',async t=>{
  const f=await fixture(t);const started=await begin(f);const previous=await choose(f,started.session,'bank');
  await choose(f,started.session,'promptpay');
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,previous.session)),/selection has changed/);
  assert.equal(f.creates.length,0);
});

test('changes to a displayed plan price or duration require the buyer to choose again',async t=>{
  for(const field of ['price_satang','days','label'])await t.test(field,async t=>{
    const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
    f.config.purchasePlans[0][field]=field==='price_satang'?19900:field==='days'?2:'2 Days';
    await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/price has changed/);
    assert.equal(f.creates.length,0);assert.equal(f.store.activeTickets().length,0);
  });
});

test('retry after payment-card delivery failure completes the original room instead of opening another',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  const realCreate=f.guild.channels.create;
  f.guild.channels.create=async options=>{
    const channel=await realCreate(options),realSend=channel.send;
    channel.send=async payload=>{
      if(flatten(data(payload).components).some(c=>c.type===ComponentType.StringSelect))throw new Error('payment-card delivery failed');
      return realSend(payload);
    };
    channel.restoreSend=()=>{channel.send=realSend;};return channel;
  };
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/payment-card delivery failed/);
  const ticket=f.store.getActiveTicket(ids.guild,ids.buyer);assert.ok(ticket.channel_id);assert.equal(ticket.payment_message_id,null);
  assert.equal(f.store.getPurchaseSession(started.session.id).state,'opening');
  f.creates[0].channel.restoreSend();f.restart();
  await f.service.finishPurchase(finishInteraction(f,f.store.getPurchaseSession(started.session.id)));
  assert.equal(f.creates.length,1);assert.ok(f.store.getTicket(ticket.id).payment_message_id);
  assert.equal(f.store.getPurchaseSession(started.session.id).state,'completed');
});

test('retry after a lost card-send acknowledgement reuses the accepted card after restart',async t=>{
  const f=await fixture(t);const started=await begin(f);const selected=await choose(f,started.session,'bank');
  const realCreate=f.guild.channels.create;
  f.guild.channels.create=async options=>{
    const channel=await realCreate(options),send=channel.send;
    channel.send=async payload=>{await send(payload);throw new Error('lost send acknowledgement');};
    channel.restoreSend=()=>{channel.send=send;};return channel;
  };
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/lost send acknowledgement/);
  const unfinished=f.store.getActiveTicket(ids.guild,ids.buyer);
  assert.equal(f.posts.length,1);assert.equal(unfinished.control_message_id,null);assert.equal(unfinished.payment_message_id,null);
  f.creates[0].channel.restoreSend();f.restart();
  await f.service.finishPurchase(finishInteraction(f,f.store.getPurchaseSession(started.session.id)));
  const completed=f.store.getTicket(unfinished.id);
  assert.equal(f.creates.length,1);assert.equal(f.posts.length,1);assert.equal(f.edits.length,1);
  assert.equal(completed.control_message_id,f.posts[0].message.id);
  assert.equal(completed.payment_message_id,completed.control_message_id);
  assert.equal(f.store.getPurchaseSession(started.session.id).state,'completed');
  assert.match(JSON.stringify(f.edits[0]),/0123456789/);
});

function priceInteraction(f, plan='day', price='75.50', changes={}) {
  return interaction(f, {user:{id:ids.admin}, commandName:'setprice', isButton:()=>false,
    isChatInputCommand:()=>true, options:{getString(name){return name === 'plan' ? plan : price;}}, ...changes});
}

function paymentInteraction(f, subcommand, options={}, changes={}) {
  return interaction(f,{user:{id:ids.admin},commandName:'payment',isButton:()=>false,
    isChatInputCommand:()=>true,options:{getSubcommand:()=>subcommand,getString:name=>options[name] ?? null},...changes});
}

test('payment bank updates unpaid cards instantly and keeps the amount and stored account after restart',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const original=f.store.getActiveTicket(ids.guild,ids.buyer);
  const command=paymentInteraction(f,'bank',{bank:'New Bank',account:'9998887776',name:'New Owner'});
  await f.service.onInteraction(command);
  assert.equal(command.deferCalls[0].flags,MessageFlags.Ephemeral);
  assert.match(JSON.stringify(command.responses),/saved and active immediately/);
  const card=f.posts[0].message.payload;
  assert.match(JSON.stringify(card),/New Bank|New Owner/);
  assert.match(JSON.stringify(card),/9998887776/);
  assert.doesNotMatch(JSON.stringify(card),/0123456789/);
  assert.equal(f.store.getTicket(original.id).amount_satang,9950);
  assert.equal(f.posts.length,1);
  f.restart();
  assert.equal(getPaymentConfig(f.config,f.store).bankAccount,'9998887776');
  await f.service.refreshPanel(original,f.creates[0].channel);
  assert.match(JSON.stringify(f.edits.at(-1)),/9998887776/);
});

test('changing PromptPay regenerates QR attachments without changing bank holder or order total',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session,'promptpay');
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const oldQr=Buffer.from(f.posts[0].message.payload.files[0].attachment);
  const command=paymentInteraction(f,'promptpay',{id:'0899999999',name:'QR Owner'});
  await f.service.onInteraction(command);
  assert.match(JSON.stringify(command.responses),/saved and active immediately/);
  const card=f.posts[0].message.payload;
  assert.notDeepEqual(card.files[0].attachment,oldQr);
  assert.deepEqual(card.attachments,[]);
  assert.match(JSON.stringify(card),/0899999999/);
  assert.doesNotMatch(JSON.stringify(card),/0812345678/);
  assert.equal(getPaymentConfig(f.config,f.store).accountName,'Shop Owner');
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).amount_satang,9950);
});

test('new payment options appear in an already-open menu and can be edited or removed live',async t=>{
  const f=await fixture(t), started=await begin(f);
  const command=paymentInteraction(f,'add',{id:'bank_two',label:'Bank Two',details:'บัญชี / Account: 1231231234',url:'https://example.com/pay'});
  await f.service.onInteraction(command);
  const updated=started.interaction.responses.at(-1);
  assert.match(JSON.stringify(updated),/Bank Two/);
  assert.doesNotMatch(JSON.stringify(updated),/1231231234/);
  const selected=await choose(f,started.session,'bank_two');
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  assert.match(JSON.stringify(f.posts[0].message.payload),/1231231234/);
  await f.service.onInteraction(paymentInteraction(f,'edit',{method:'bank_two',label:'Bank Three',details:'Account: 5554443332',url:'-'}));
  let card=f.posts[0].message.payload;
  assert.match(JSON.stringify(card),/Bank Three|5554443332/);
  assert.doesNotMatch(JSON.stringify(card),/example.com\/pay|1231231234/);
  await f.service.onInteraction(paymentInteraction(f,'remove',{method:'bank_two'}));
  card=f.posts[0].message.payload;
  assert.doesNotMatch(JSON.stringify(card),/5554443332|Bank Three|bank_two/);
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).amount_satang,9950);
});

test('manual refresh reloads payment options after a bot restart without trusting another customer',async t=>{
  const f=await fixture(t), started=await begin(f);
  f.restart();
  await f.service.onInteraction(paymentInteraction(f,'wallet',{phone:'0898765432',name:'Wallet Owner'}));
  const changes={customId:`purchase:methods:${started.session.id}`,message:{id:started.session.message_id}};
  const denied=interaction(f,{...changes,user:{id:ids.stranger}});
  await f.service.onInteraction(denied);
  assert.match(JSON.stringify(denied.responses),/another customer/);
  const refresh=interaction(f,changes);
  await f.service.onInteraction(refresh);
  assert.equal(refresh.deferCalls[0].flags,MessageFlags.Ephemeral);
  assert.match(JSON.stringify(refresh.responses),/TrueMoney Wallet/);
  assert.doesNotMatch(JSON.stringify(refresh.responses),/0898765432|Wallet Owner/);
});

test('payment edits reject unauthorized staff, invalid inputs, duplicate IDs and unknown custom methods',async t=>{
  const f=await fixture(t);
  const original=JSON.stringify(getPaymentMethods(f.config,f.store));
  const attempts=[
    paymentInteraction(f,'bank',{bank:'New',account:'123',name:'Other'},{user:{id:ids.buyer}}),
    paymentInteraction(f,'bank',{bank:'New',account:'123',name:'Other'},{guildId:'999999999999999999'}),
    paymentInteraction(f,'promptpay',{id:'not-a-number'}),
    paymentInteraction(f,'paypal',{url:'http://bad.example/pay'}),
    paymentInteraction(f,'add',{id:'bank',label:'Duplicate',details:'Account: 123'}),
    paymentInteraction(f,'edit',{method:'missing',label:'Missing',details:'Account: 123'}),
    paymentInteraction(f,'edit',{method:'bank',details:'Account: 123'}),
    paymentInteraction(f,'remove',{method:'missing'}),
  ];
  for (const attempt of attempts) {
    await f.service.onInteraction(attempt);
    assert.doesNotMatch(JSON.stringify(attempt.responses),/saved and active immediately/);
  }
  assert.equal(JSON.stringify(getPaymentMethods(f.config,f.store)),original);
  assert.equal(f.store.getSetting(`paymentSettings:${ids.guild}`),null);
});

test('payment list is private and exports receiving details without configuration secrets',async t=>{
  const f=await fixture(t);
  f.config.token='must-not-export';
  const command=paymentInteraction(f,'list');
  await f.service.onInteraction(command);
  assert.equal(command.deferCalls[0].flags,MessageFlags.Ephemeral);
  const file=command.responses[0].files[0].attachment.toString('utf8');
  assert.match(file,/0123456789|0812345678/);
  assert.doesNotMatch(file,/must-not-export/);
});

test('confirmed orders keep their existing cards when receiving details change',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const original=f.store.getActiveTicket(ids.guild,ids.buyer);
  f.store.updateTicket(original.id,{status:'paid',paid_at:new Date().toISOString()});
  const previous=f.edits.length;
  await f.service.onInteraction(paymentInteraction(f,'bank',{bank:'New',account:'111222333',name:'New Owner'}));
  assert.equal(f.edits.length,previous);
  assert.equal(f.store.getTicket(original.id).amount_satang,9950);
});

test('payment display failure reports saved settings and retry refreshes the original card',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const actual=f.client.channels.fetch;
  const logged=console.error;console.error=()=>{};
  try {
    f.client.channels.fetch=async()=>{throw new Error('Missing access');};
    const command=paymentInteraction(f,'bank',{bank:'Retry Bank',account:'222333444',name:'Retry Owner'});
    await f.service.onInteraction(command);
    assert.match(JSON.stringify(command.responses),/Some displays failed/);
    assert.equal(getPaymentConfig(f.config,f.store).bankAccount,'222333444');
  } finally {console.error=logged;f.client.channels.fetch=actual;}
  await f.service.onInteraction(paymentInteraction(f,'bank',{bank:'Retry Bank',account:'222333444',name:'Retry Owner'}));
  assert.match(JSON.stringify(f.posts[0].message.payload),/222333444/);
  assert.equal(f.posts.length,1);
});

test('removing a method while a duration form is open prevents creating an unavailable payment',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.onInteraction(paymentInteraction(f,'remove',{method:'bank'}));
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/unavailable/);
  assert.equal(f.creates.length,0);
  f.restart();
  assert.equal(getPaymentMethods(f.config,f.store).some(method=>method.id==='bank'),false);
});

test('saved method additions can refresh menus after a failed add display update',async t=>{
  const f=await fixture(t), started=await begin(f);
  const reply=f.service.purchaseReplies.get(started.session.id), actual=reply.editReply;
  const logged=console.error;console.error=()=>{};
  try {
    reply.editReply=async()=>{throw new Error('Temporary edit failure');};
    const add=paymentInteraction(f,'add',{id:'extra',label:'Extra Method',details:'Account: 123'});
    await f.service.onInteraction(add);
    assert.match(JSON.stringify(add.responses),/Some displays failed/);
    assert.match(JSON.stringify(add.responses),/payment refresh/);
    assert.ok(getPaymentMethods(f.config,f.store).some(method=>method.id==='extra'));
  } finally {console.error=logged;reply.editReply=actual;}
  const refresh=paymentInteraction(f,'refresh');
  await f.service.onInteraction(refresh);
  assert.match(JSON.stringify(refresh.responses),/All available displays refreshed/);
  assert.match(JSON.stringify(started.interaction.responses.at(-1)),/Extra Method/);
});

test('saved removals can refresh a stale QR after a failed display update',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session,'promptpay');
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const actual=f.client.channels.fetch, logged=console.error;console.error=()=>{};
  try {
    f.client.channels.fetch=async()=>{throw new Error('Temporary fetch failure');};
    const remove=paymentInteraction(f,'remove',{method:'promptpay'});
    await f.service.onInteraction(remove);
    assert.match(JSON.stringify(remove.responses),/payment refresh/);
    assert.equal(getPaymentMethods(f.config,f.store).some(method=>method.id==='promptpay'),false);
  } finally {console.error=logged;f.client.channels.fetch=actual;}
  const refresh=paymentInteraction(f,'refresh');
  await f.service.onInteraction(refresh);
  assert.match(JSON.stringify(refresh.responses),/All available displays refreshed/);
  const card=f.posts[0].message.payload;
  assert.doesNotMatch(JSON.stringify(card),/0812345678|attachment:\/\/qr.png|PromptPay QR/);
  assert.deepEqual(card.files,[]);
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).amount_satang,9950);
});

test('an in-flight initial menu redraws if payment methods change before delivery finishes',async t=>{
  const f=await fixture(t);
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}), waiting=new Promise(resolve=>{entered=resolve;});
  const i=interaction(f), actual=i.editReply;
  let first=true;
  i.editReply=async payload=>{if(first){first=false;entered();await gate;}return actual(payload);};
  const start=f.service.onInteraction(i);
  await waiting;
  await f.service.onInteraction(paymentInteraction(f,'add',{id:'new_method',label:'New Method',details:'Account: 456'}));
  release();await start;
  assert.match(JSON.stringify(i.responses.at(-1)),/New Method/);
  assert.equal(i.responses.length,2);
  assert.equal(f.creates.length,0);
});

test('payment autocomplete filters methods and never reveals accounts to non-staff',async t=>{
  const f=await fixture(t);
  await f.service.onInteraction(paymentInteraction(f,'add',{id:'bank_two',label:'Bank Two',details:'Account: 987654'}));
  for (const subcommand of ['edit','remove']) for (const allowed of [true,false]) {
    const answers=[];
    const i=paymentInteraction(f,subcommand,{}, {isAutocomplete:()=>true,
      user:{id:allowed?ids.admin:ids.buyer},
      options:{getSubcommand:()=>subcommand,getFocused:()=>''},async respond(choices){answers.push(choices);}});
    await f.service.onInteraction(i);
    assert.deepEqual(answers[0].map(choice=>choice.value),allowed ? subcommand==='edit' ? ['bank_two'] : ['promptpay','bank','bank_two'] : []);
    assert.doesNotMatch(JSON.stringify(answers),/0123456789|987654/);
  }
});

test('expired and completed private menus are not refreshed by account changes',async t=>{
  const f=await fixture(t), first=await begin(f), second=await begin(f);
  f.store.db.prepare('UPDATE purchase_sessions SET expires_at=? WHERE id=?').run(Date.now()-1,first.session.id);
  f.store.updatePurchaseSession(second.session.id,{state:'completed'});
  const before=[first.interaction.responses.length,second.interaction.responses.length];
  await f.service.onInteraction(paymentInteraction(f,'wallet',{phone:'0899999999'}));
  assert.deepEqual([first.interaction.responses.length,second.interaction.responses.length],before);
  assert.equal(f.service.purchaseReplies.size,0);
});

test('an existing purchase can repair delivery after its payment method is removed',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  const create=f.guild.channels.create;
  f.guild.channels.create=async options=>{
    const channel=await create(options),send=channel.send;
    channel.send=async()=>{throw new Error('Card send failed');};
    channel.restoreSend=()=>{channel.send=send;};return channel;
  };
  await assert.rejects(()=>f.service.finishPurchase(finishInteraction(f,selected.session)),/Card send failed/);
  const ticket=f.store.getActiveTicket(ids.guild,ids.buyer);
  const logged=console.error;console.error=()=>{};
  try {await f.service.onInteraction(paymentInteraction(f,'remove',{method:'bank'}));}
  finally {console.error=logged;}
  f.creates[0].channel.restoreSend();f.restart();
  await f.service.finishPurchase(finishInteraction(f,f.store.getPurchaseSession(started.session.id)));
  assert.equal(f.creates.length,1);
  assert.ok(f.store.getTicket(ticket.id).control_message_id);
  assert.equal(f.store.getTicket(ticket.id).amount_satang,9950);
  assert.doesNotMatch(JSON.stringify(f.posts[0].message.payload),/0123456789/);
});

test('payment refresh repairs a card after a simultaneous method selection finishes',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session,'promptpay');
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const ticket=f.store.getActiveTicket(ids.guild,ids.buyer),message=f.posts[0].message;
  const actual=message.edit;
  let release,entered,first=true;
  const gate=new Promise(resolve=>{release=resolve;}),waiting=new Promise(resolve=>{entered=resolve;});
  message.edit=async payload=>{if(first){first=false;entered();await gate;}return actual(payload);};
  const click=interaction(f,{channelId:ticket.channel_id,channel:f.creates[0].channel,customId:`payment:choose:${ticket.id}`,
    isButton:()=>false,isStringSelectMenu:()=>true,message,values:['bank']});
  const selecting=f.service.onInteraction(click);
  await waiting;
  const logged=console.error;console.error=()=>{};
  try {
    const remove=paymentInteraction(f,'remove',{method:'bank'});
    await f.service.onInteraction(remove);
    assert.match(JSON.stringify(remove.responses),/payment refresh/);
  } finally {console.error=logged;release();}
  await selecting;
  await f.service.onInteraction(paymentInteraction(f,'refresh'));
  assert.doesNotMatch(JSON.stringify(message.payload),/0123456789|Bank Transfer/);
  assert.equal(f.store.getTicket(ticket.id).amount_satang,9950);
});

test('setprice survives restart and prices both the dropdown and the resulting order',async t=>{
  const f=await fixture(t);
  const command=priceInteraction(f);
  await f.service.onInteraction(command);
  assert.match(JSON.stringify(command.responses),/75\.50 THB/);
  assert.match(JSON.stringify(command.responses),/updated live/);
  assert.equal(f.shopEdits.length,1);
  assert.match(JSON.stringify(f.shopEdits[0]),/75\.50 THB/);
  assert.doesNotMatch(JSON.stringify(f.shopEdits[0]),/99\.50 THB/);
  assert.equal(command.deferCalls[0].flags,MessageFlags.Ephemeral);
  f.restart();
  await f.service.refreshShopPanel();
  assert.match(JSON.stringify(f.shopEdits.at(-1)),/75\.50 THB/);
  const started=await begin(f), selected=await choose(f,started.session,'bank');
  const option=selected.interaction.modals[0].toJSON().components[0].component.options.find(o=>o.value==='day');
  assert.match(option.description,/75\.50 THB/);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).amount_satang,7550);
  assert.match(JSON.stringify(f.posts[0].payload),/75\.50 THB/);
});

test('setprice rejects other customers, foreign guilds, unknown plans and invalid amounts',async t=>{
  const f=await fixture(t);
  const attempts=[
    priceInteraction(f,'day','75',{user:{id:ids.buyer}}),
    priceInteraction(f,'day','75',{guildId:'999999999999999999'}),
    priceInteraction(f,'missing','75'),
    ...['0','-1','1e3','1.111','1,000','10000000'].map(price=>priceInteraction(f,'day',price)),
  ];
  for (const command of attempts) {
    await f.service.onInteraction(command);
    assert.ok(command.responses.length);
  }
  assert.equal(getPurchasePlans(f.config,f.store)[0].price_satang,9950);
  assert.equal(f.store.getSetting(`planPrices:${ids.guild}`),null);
  assert.equal(f.creates.length,0);
});

test('setprice autocomplete returns configured plans only for shop staff',async t=>{
  const f=await fixture(t);
  for (const allowed of [true,false]) {
    const answers=[];
    const i=priceInteraction(f,'day','50',{isAutocomplete:()=>true,
      user:{id:allowed ? ids.admin : ids.buyer},
      options:{getFocused:()=>({name:'plan',value:'week'})},
      async respond(choices){answers.push(choices);}});
    await f.service.onInteraction(i);
    assert.deepEqual(answers[0].map(choice=>choice.value),allowed ? ['week'] : []);
    assert.equal(i.responses.length,0);
  }
});

test('a stale duration form offers one-click refresh with the latest price',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.onInteraction(priceInteraction(f));
  const submit=finishInteraction(f,selected.session);
  await f.service.onInteraction(submit);
  assert.match(JSON.stringify(submit.responses),/price has changed/);
  assert.equal(f.creates.length,0);
  const refresh=flatten(data(submit.responses[0]).components).find(c=>c.label==='Refresh Prices');
  assert.match(JSON.stringify(submit.responses[0]),/75\.50 THB/);
  const click=interaction(f,{customId:refresh.custom_id,message:{id:'price-change-notice'}});
  await f.service.onInteraction(click);
  assert.equal(click.modals.length,1);
  assert.equal(click.deferCalls.length,0);
  assert.match(JSON.stringify(click.modals[0]),/75\.50 THB/);
  await f.service.finishPurchase(finishInteraction(f,f.store.getPurchaseSession(started.session.id)));
  assert.equal(f.store.getActiveTicket(ids.guild,ids.buyer).amount_satang,7550);
});

test('refreshing prices never authorizes an older modal still open on another device',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  const oldSubmit=finishInteraction(f,selected.session);
  await f.service.onInteraction(priceInteraction(f));
  await choose(f,started.session);
  await f.service.onInteraction(oldSubmit);
  assert.match(JSON.stringify(oldSubmit.responses),/Refresh Prices/);
  assert.equal(f.creates.length,0);
  const legacy=finishInteraction(f,selected.session,'day',{customId:`purchase:duration:${started.session.id}:bank`});
  await f.service.onInteraction(legacy);
  assert.match(JSON.stringify(legacy.responses),/Refresh Prices/);
  assert.equal(f.creates.length,0);
});

test('price refresh buttons enforce customer, guild, channel, expiry and purchase state',async t=>{
  for (const invalid of ['customer','guild','channel','expired','completed','method']) await t.test(invalid,async t=>{
    const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
    const changes={customId:`purchase:refresh:${started.session.id}:bank`,message:{id:'price-notice'}};
    if(invalid==='customer') changes.user={id:ids.stranger};
    if(invalid==='guild') changes.guildId='999999999999999999';
    if(invalid==='channel') changes.channelId='999999999999999999';
    if(invalid==='expired') f.store.db.prepare('UPDATE purchase_sessions SET expires_at=? WHERE id=?').run(Date.now()-1,started.session.id);
    if(invalid==='completed') f.store.updatePurchaseSession(started.session.id,{state:'completed'});
    if(invalid==='method') changes.customId=`purchase:refresh:${started.session.id}:promptpay`;
    const click=interaction(f,changes);
    await f.service.onInteraction(click);
    assert.equal(click.modals.length,0);
    assert.ok(click.responses.length);
    assert.equal(f.creates.length,0);
  });
});

test('setprice reports saved prices accurately when the shop display cannot be edited',async t=>{
  const f=await fixture(t);
  const original=f.client.channels.fetch;
  f.client.channels.fetch=async()=>{throw new Error('missing access');};
  const savedError=console.error;
  console.error=()=>{};
  try {
    const command=priceInteraction(f);
    await f.service.onInteraction(command);
    assert.equal(getPurchasePlans(f.config,f.store)[0].price_satang,7550);
    assert.match(JSON.stringify(command.responses),/saved and active|setprice/);
    assert.match(JSON.stringify(command.responses),/\/setup/);
    assert.equal(f.shopEdits.length,0);
  } finally {console.error=savedError;f.client.channels.fetch=original;}
  await f.service.refreshShopPanel();
  assert.match(JSON.stringify(f.shopEdits[0]),/75\.50 THB/);
});

test('setprice shares setup lock so simultaneous edits cannot leave a stale shop price',async t=>{
  const f=await fixture(t);
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}), waiting=new Promise(resolve=>{entered=resolve;});
  const original=f.client.channels.fetch;
  f.client.channels.fetch=async id=>{entered();await gate;return original(id);};
  const first=f.service.onInteraction(priceInteraction(f,'day','75'));
  await waiting;
  const second=priceInteraction(f,'day','80');
  await f.service.onInteraction(second);
  assert.match(JSON.stringify(second.responses),/already in progress/);
  assert.equal(getPurchasePlans(f.config,f.store)[0].price_satang,7500);
  release();await first;
  assert.equal(f.shopEdits.length,1);
  assert.match(JSON.stringify(f.shopEdits[0]),/75\.00 THB/);
});

test('price changes during acknowledgement cannot silently charge a different amount',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  const submit=finishInteraction(f,selected.session,'day',{async deferReply(){
    submit.deferred=true;
    await f.service.onInteraction(priceInteraction(f));
  }});
  await f.service.onInteraction(submit);
  assert.match(JSON.stringify(submit.responses),/price has changed/);
  assert.equal(f.creates.length,0);
  assert.equal(f.store.activeTickets().length,0);
});

test('setprice keeps existing order totals and permits completed-session retries after restart',async t=>{
  const f=await fixture(t), started=await begin(f), selected=await choose(f,started.session);
  await f.service.finishPurchase(finishInteraction(f,selected.session));
  const original=f.store.getActiveTicket(ids.guild,ids.buyer);
  await f.service.onInteraction(priceInteraction(f));
  f.restart();
  await f.service.finishPurchase(finishInteraction(f,f.store.getPurchaseSession(started.session.id)));
  assert.equal(f.store.getTicket(original.id).amount_satang,9950);
  assert.equal(f.creates.length,1);
  assert.equal(getPurchasePlans(f.config,f.store)[0].price_satang,7550);
});

test('default license durations use the requested prices and validate custom prices',()=>{
  assert.deepEqual(getPurchasePlans({}).map(plan=>[plan.label,plan.days,plan.price_satang]),
    [['1 Day',1,5000],['7 Days',7,15000],['30 Days',30,30000],['Lifetime',null,50000]]);
  const defaults=parsePurchasePlans('');defaults[0].label='Changed';assert.equal(DEFAULT_PLANS[0].label,'1 Day');
  const valid={id:'day',label:'1 Day',description:'24-hour license',days:1,price:'0.01'};
  assert.equal(parsePurchasePlans(JSON.stringify([valid]))[0].price_satang,1);
  for(const plans of [[],[valid,valid],[{...valid,label:'รายวัน'}],[{...valid,days:0}],[{...valid,price:'1.111'}],Array(26).fill(valid)]) {
    assert.throws(()=>parsePurchasePlans(JSON.stringify(plans)));
  }
});
