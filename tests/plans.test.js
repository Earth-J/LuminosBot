import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PLANS, getPurchasePlans, parsePurchasePlans } from '../src/purchase.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { TicketService } from '../src/service.js';

const baseEnv = {
  DISCORD_TOKEN: 'test-token-not-used', GUILD_ID: '123456789012345678',
  ADMIN_USER_IDS: '223456789012345678', SHOP_NAME: 'Test Shop',
};
const plan = (extra = {}) => ({ id:'day',label:'1 Day',description:'One day license',days:1,...extra });
const encoded = (...plans) => JSON.stringify(plans);

function temporaryStore(t, prefix = 'ticket-plan-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const handle = { dir, store: new Store(dir) };
  t.after(() => { handle.store?.close(); rmSync(dir,{recursive:true,force:true}); });
  return handle;
}

function purchaseSession(id, expiresAt, extra = {}) {
  return { id,guild_id:baseEnv.GUILD_ID,user_id:'customer',channel_id:'shop-channel',
    product:'Premium Product',expires_at:expiresAt,...extra };
}

function ticketRecord(extra = {}) {
  return { id:'ticket',guild_id:baseEnv.GUILD_ID,user_id:'customer',kind:'order',
    product:'Premium Product',quantity:1,amount_satang:null,created_at:new Date().toISOString(),...extra };
}

test('default license options use Luminos prices and each parse returns independent values', () => {
  const defaults = parsePurchasePlans();
  assert.deepEqual(defaults.map(item=>[item.id,item.label,item.days,item.price_satang]),[
    ['day','1 Day',1,5000], ['week','7 Days',7,15000], ['month','30 Days',30,30000], ['lifetime','Lifetime',null,50000],
  ]);
  assert.deepEqual(getPurchasePlans({}),DEFAULT_PLANS);
  assert.deepEqual(parsePurchasePlans('  '),defaults);
  defaults[0].price_satang=123;
  defaults[0].label='Edited';
  assert.equal(parsePurchasePlans()[0].price_satang,5000);
  assert.equal(parsePurchasePlans()[0].label,'1 Day');
});

test('configured plan prices use exact satang and preserve an explicit unset price', () => {
  const parsed=parsePurchasePlans(encoded(plan({price:'199.50'}),plan({id:'week',label:'1 Week',days:7,price:null}),
    plan({id:'life',label:'Lifetime',days:null,price:'0.01'})));
  assert.deepEqual(parsed.map(item=>item.price_satang),[19950,null,1]);
  assert.equal(parsed[2].days,null);
  assert.equal(parsePurchasePlans(encoded(plan({description:undefined})))[0].description,'Choose this license duration');
  const configured={purchasePlans:parsed};
  assert.deepEqual(getPurchasePlans(configured),parsed);
});

test('shop and product use Luminos by default and upgrade the old placeholder', () => {
  for (const SHOP_NAME of [undefined,'','ร้านของคุณ']) {
    const config=loadConfig({...baseEnv,SHOP_NAME});
    assert.equal(config.shopName,'Luminos');
    assert.equal(config.purchaseProductName,'Luminos');
  }
  assert.equal(loadConfig({...baseEnv,PURCHASE_PRODUCT_NAME:'ร้านของคุณ'}).purchaseProductName,'Test Shop');
});

test('license plan count, identifiers and dropdown labels reject invalid configuration', () => {
  for (const raw of ['{}','null','[]','[null]',encoded(plan(),plan()),encoded(plan({id:'Plan'})),
    encoded(plan({id:'1day'})),encoded(plan({id:'day:open'})),encoded(plan({id:'a'.repeat(33)}))]) {
    assert.throws(()=>parsePurchasePlans(raw));
  }
  const twentyFive=Array.from({length:25},(_,index)=>plan({id:`plan_${index}`}));
  assert.equal(parsePurchasePlans(JSON.stringify(twentyFive)).length,25);
  assert.throws(()=>parsePurchasePlans(JSON.stringify([...twentyFive,plan({id:'extra'})])),/1–25/);
  for (const extra of [{label:''},{label:'  '},{label:'รายวัน'},{label:'Day\nOne'},
    {label:'x'.repeat(61)},{description:'ภาษาไทย'},{description:'x'.repeat(81)}]) {
    assert.throws(()=>parsePurchasePlans(encoded(plan(extra))),/English text/);
  }
});

test('license duration rejects missing, fractional, negative and excessive day values', () => {
  for (const days of [undefined,0,-1,0.5,36501,'1',false]) {
    assert.throws(()=>parsePurchasePlans(encoded(plan({days}))),/Invalid license duration/);
  }
  assert.equal(parsePurchasePlans(encoded(plan({days:36500})))[0].days,36500);
  assert.equal(parsePurchasePlans(encoded(plan({days:null})))[0].days,null);
});

test('license prices reject zero, exponent notation and invalid decimal input', () => {
  for (const price of ['0','-1','1e3','199.999','1,000','10000000','']) {
    assert.throws(()=>parsePurchasePlans(encoded(plan({price}))));
  }
});

test('configuration maps the named purchase product and custom plans without catalog pricing fallback', () => {
  const config=loadConfig({...baseEnv,PURCHASE_PRODUCT_NAME:'  Premium Product  ',
    PURCHASE_PLANS_JSON:encoded(plan({price:'49.50'}),plan({id:'life',label:'Lifetime',days:null})),
    PRODUCT_CATALOG_JSON:'{"Premium Product":"9999"}'});
  assert.equal(config.purchaseProductName,'Premium Product');
  assert.equal(config.purchasePlans[0].price_satang,4950);
  assert.equal(config.purchasePlans[1].price_satang,null);
  assert.equal(loadConfig(baseEnv).purchaseProductName,'Test Shop');
  assert.throws(()=>loadConfig({...baseEnv,PURCHASE_PLANS_JSON:encoded(plan({days:0}))}));
});

test('purchase sessions and license snapshots remain linked after a store restart', (t) => {
  const handle=temporaryStore(t);
  handle.store.createPurchaseSession(purchaseSession('session',Date.now()+60000));
  const shownPlans=JSON.stringify(parsePurchasePlans(encoded(plan({id:'week',label:'1 Week',days:7,price:'199.50'}))));
  handle.store.updatePurchaseSession('session',{message_id:'ephemeral-message',method_id:'bank',plan_id:'week',plans_json:shownPlans,state:'license'});
  handle.store.createTicket(ticketRecord({purchase_session_id:'session',payment_method:'bank',license_id:'week',license_label:'1 Week',license_days:7,amount_satang:19950}));
  handle.store.close(); handle.store=new Store(handle.dir);
  const session=handle.store.getPurchaseSession('session');
  assert.equal(session.message_id,'ephemeral-message');
  assert.equal(session.method_id,'bank');
  assert.equal(session.plan_id,'week');
  assert.equal(session.ticket_id,'ticket');
  assert.equal(session.state,'opening');
  assert.equal(session.product,'Premium Product');
  assert.equal(session.plans_json,shownPlans);
  assert.equal(JSON.parse(session.plans_json)[0].price_satang,19950);
  const ticket=handle.store.getTicket('ticket');
  assert.equal(ticket.license_id,'week');
  assert.equal(ticket.license_label,'1 Week');
  assert.equal(ticket.license_days,7);
  assert.equal(ticket.payment_method,'bank');
  assert.equal(ticket.amount_satang,19950);
});

test('duplicate active-ticket failure rolls back a second purchase session link', (t) => {
  const {store}=temporaryStore(t);
  store.createPurchaseSession(purchaseSession('first',Date.now()+60000));
  store.createPurchaseSession(purchaseSession('second',Date.now()+60000));
  store.createTicket(ticketRecord({purchase_session_id:'first',license_id:'day',license_label:'1 Day',license_days:1}));
  assert.throws(()=>store.createTicket(ticketRecord({id:'duplicate',purchase_session_id:'second',license_id:'week',license_days:7})));
  assert.equal(store.getTicket('duplicate'),undefined);
  assert.equal(store.getPurchaseSession('second').ticket_id,null);
  assert.equal(store.getPurchaseSession('second').state,'payment');
  assert.equal(store.getTicket('ticket').license_id,'day');
});

test('purchase session cleanup removes only expired session rows and never deletes its ticket', (t) => {
  const {store}=temporaryStore(t);
  const now=Date.now();
  store.createPurchaseSession(purchaseSession('expired',now-1));
  store.createPurchaseSession(purchaseSession('active',now+60000));
  store.createTicket(ticketRecord({purchase_session_id:'expired',license_id:'day',license_label:'1 Day',license_days:1}));
  store.cleanPurchaseSessions(now);
  assert.equal(store.getPurchaseSession('expired'),undefined);
  assert.equal(store.getPurchaseSession('active').state,'payment');
  assert.equal(store.getTicket('ticket').license_label,'1 Day');
  assert.equal(store.getActiveTicket(baseEnv.GUILD_ID,'customer').id,'ticket');
});

test('purchase sessions are checked for customer, guild, channel and expiry before modal handling', (t) => {
  const {store}=temporaryStore(t);
  store.createPurchaseSession(purchaseSession('current',Date.now()+60000));
  store.createPurchaseSession(purchaseSession('expired',Date.now()-1));
  const service=new TicketService({client:{},config:{guildId:baseEnv.GUILD_ID},store});
  const interaction={guildId:baseEnv.GUILD_ID,channelId:'shop-channel',user:{id:'customer'}};
  assert.equal(service.requirePurchaseSession(interaction,'current').id,'current');
  for (const changed of [{...interaction,user:{id:'intruder'}},{...interaction,guildId:'other-guild'},
    {...interaction,channelId:'other-channel'}]) {
    assert.throws(()=>service.requirePurchaseSession(changed,'current'),/another customer/);
  }
  assert.throws(()=>service.requirePurchaseSession(interaction,'expired'),/expired/);
  assert.throws(()=>service.requirePurchaseSession(interaction,'missing'),/expired/);
});

test('session SQL whitelist rejects arbitrary column names without touching valid records', (t) => {
  const {store}=temporaryStore(t);
  store.createPurchaseSession(purchaseSession('session',Date.now()+60000));
  assert.throws(()=>store.updatePurchaseSession('session',{'state=?; DROP TABLE tickets; --':'bad'}),/Invalid purchase session column/);
  assert.throws(()=>store.updatePurchaseSession('session',{expires_at:0}),/Invalid purchase session column/);
  assert.throws(()=>store.updateTicket('missing',{'license_id = 1; DROP TABLE tickets; --':'bad'}),/Invalid ticket column/);
  assert.equal(store.getPurchaseSession('session').state,'payment');
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM tickets').get().count,0);
});

test('license columns migrate onto a v1.1 database without overwriting original payment and ticket data', (t) => {
  const dir=mkdtempSync(path.join(tmpdir(),'ticket-license-migration-'));
  let store, legacy;
  t.after(()=>{store?.close();legacy?.close();rmSync(dir,{recursive:true,force:true});});
  legacy=new DatabaseSync(path.join(dir,'tickets.sqlite'));
  legacy.exec(`CREATE TABLE tickets (
    id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
    channel_id TEXT UNIQUE, control_message_id TEXT, kind TEXT NOT NULL,
    product TEXT NOT NULL, quantity INTEGER NOT NULL, amount_satang INTEGER,
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
    paid_at TEXT, closed_at TEXT, close_previous_status TEXT, closing_by TEXT,
    dm_sent INTEGER NOT NULL DEFAULT 0, dm_error TEXT,
    review_rating INTEGER, review_message_id TEXT, payment_method TEXT, payment_message_id TEXT
  );
  CREATE TABLE purchase_sessions (
    id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,message_id TEXT,product TEXT NOT NULL,
    method_id TEXT,plan_id TEXT,ticket_id TEXT REFERENCES tickets(id),
    state TEXT NOT NULL DEFAULT 'payment',expires_at INTEGER NOT NULL
  )`);
  legacy.prepare(`INSERT INTO tickets (id,guild_id,user_id,channel_id,kind,product,quantity,amount_satang,created_at,payment_method,payment_message_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('legacy',baseEnv.GUILD_ID,'customer','legacy-room','order','สินค้าเดิม',2,19950,'2026-12-10T00:00:00Z','bank','payment-message');
  legacy.prepare('INSERT INTO purchase_sessions (id,guild_id,user_id,channel_id,product,expires_at) VALUES (?,?,?,?,?,?)')
    .run('legacy-session',baseEnv.GUILD_ID,'another-customer','shop-channel','Premium Product',Date.now()+60000);
  legacy.close();legacy=null;
  store=new Store(dir);
  let ticket=store.getTicket('legacy');
  assert.equal(ticket.product,'สินค้าเดิม');
  assert.equal(ticket.quantity,2);
  assert.equal(ticket.payment_method,'bank');
  assert.equal(ticket.payment_message_id,'payment-message');
  assert.equal(ticket.license_id,null);
  assert.equal(ticket.license_label,null);
  assert.equal(ticket.license_days,null);
  assert.equal(store.getPurchaseSession('legacy-session').plans_json,null);
  store.updatePurchaseSession('legacy-session',{plans_json:JSON.stringify(DEFAULT_PLANS)});
  store.updateTicket('legacy',{license_id:'lifetime',license_label:'Lifetime',license_days:null});
  store.close();store=new Store(dir);
  ticket=store.getTicket('legacy');
  assert.equal(ticket.license_id,'lifetime');
  assert.equal(ticket.license_label,'Lifetime');
  assert.equal(ticket.amount_satang,19950);
  assert.deepEqual(JSON.parse(store.getPurchaseSession('legacy-session').plans_json),DEFAULT_PLANS);
  assert.equal(store.db.prepare('PRAGMA table_info(purchase_sessions)').all().filter(column=>column.name==='plans_json').length,1);
  for (const key of ['license_id','license_label','license_days']) {
    assert.equal(store.db.prepare('PRAGMA table_info(tickets)').all().filter(column=>column.name===key).length,1);
  }
});
