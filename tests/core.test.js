import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { parseAmount, parseQuantity, catalogTotal, channelName, KeyedLock } from '../src/domain.js';
import { isAdmin, privateOverwrites, publicOverwrites } from '../src/permissions.js';
import { PermissionFlagsBits as P } from 'discord.js';

test('money uses exact satang, rejects exponent, negatives, ambiguous separators and overflow', () => {
  assert.equal(parseAmount('199.99'),19999);
  assert.equal(parseAmount('0.01'),1);
  for (const value of ['0','-1','1e3','1,000','00.5','1.001','10000000','NaN','']) assert.throws(() => parseAmount(value));
  assert.equal(catalogTotal('สินค้า',3,{'สินค้า':'0.10'}),30);
  assert.equal(catalogTotal('อื่น',2,{}),null);
  assert.throws(() => catalogTotal('แพง',9999,{'แพง':'9999999'}));
});
test('quantity rejects malformed input and channel names preserve Thai', () => {
  assert.equal(parseQuantity('9999'),9999);
  for (const value of ['0','1.1','1e2','-2','10000','']) assert.throws(() => parseQuantity(value));
  assert.equal(channelName({username:'ลูกค้า A',id:'123'}),'order-ลูกค้า-a');
  assert.equal(channelName({username:'!!!',id:'123'}),'order-123');
});
test('keyed lock prevents double click transactions and releases after failure', async () => {
  const lock = new KeyedLock();
  let release;
  const first = lock.run('x',() => new Promise(resolve => { release=resolve; }));
  await assert.rejects(lock.run('x',async () => 2));
  assert.equal(await lock.run('y',async () => 3),3);
  release(1);
  assert.equal(await first,1);
  await assert.rejects(lock.run('x',async () => { throw new Error('fail'); }));
  assert.equal(await lock.run('x',async () => 4),4);
});
test('SQLite survives restart, enforces one active ticket and keeps upload checkpoints', () => {
  const dir = mkdtempSync(path.join(tmpdir(),'ticket-store-'));
  let store;
  try {
    store = new Store(dir);
    const ticket = {id:'a',guild_id:'g',user_id:'u',kind:'order',product:'หนึ่ง',quantity:1,amount_satang:100,created_at:new Date().toISOString()};
    store.createTicket(ticket);
    assert.throws(() => store.createTicket({...ticket,id:'b'}));
    store.updateTicket('a',{channel_id:'c',status:'closing'});
    store.recordArchiveUpload('a','part1','m1');
    store.recordDmUpload('a','part1','dm1');
    store.close();
    store = new Store(dir);
    assert.equal(store.getTicketByChannel('c').product,'หนึ่ง');
    assert.equal(store.pendingClosures().length,1);
    assert.equal(store.getArchiveUploads('a')[0].message_id,'m1');
    assert.equal(store.getDmUploads('a')[0].message_id,'dm1');
    store.updateTicket('a',{status:'closed'});
    store.createTicket({...ticket,id:'b'});
    assert.equal(store.getActiveTicket('g','u').id,'b');
    assert.throws(() => store.updateTicket('a',{'status = 1; drop table tickets;':''}));
  } finally { store?.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('admin checks are restricted to configured guild and trusted IDs/roles', () => {
  const config = {guildId:'g',adminUserIds:['admin'],adminRoleIds:['staff']};
  const base = {inGuild:() => true,guildId:'g',guild:{ownerId:'owner'},user:{id:'customer'},member:{roles:[]}};
  assert.equal(isAdmin(base,config),false);
  assert.equal(isAdmin({...base,user:{id:'admin'}},config),true);
  assert.equal(isAdmin({...base,member:{roles:['staff']}},config),true);
  assert.equal(isAdmin({...base,member:{roles:{cache:new Map([['staff',{}]])}}},config),true);
  assert.equal(isAdmin({...base,guildId:'foreign',user:{id:'admin'}},config),false);
  const guild = {id:'g',client:{user:{id:'bot'}}};
  const privateRules = privateOverwrites(guild,config,'customer');
  assert(privateRules.find(rule=>rule.id==='g').deny.includes(P.ViewChannel));
  assert(privateRules.find(rule=>rule.id==='g').deny.includes(P.CreatePublicThreads));
  assert(privateRules.find(rule=>rule.id==='customer').allow.includes(P.ViewChannel));
  const publicRules = publicOverwrites(guild,config,true);
  assert(publicRules.find(rule=>rule.id==='g').deny.includes(P.SendMessages));
  assert(publicRules.find(rule=>rule.id==='g').deny.includes(P.SendMessagesInThreads));
});
test('configuration rejects unsafe admin and payment inputs without token exposure', () => {
  const base = {DISCORD_TOKEN:'secret',GUILD_ID:'123456789012345678',ADMIN_USER_IDS:'223456789012345678'};
  const config = loadConfig(base);
  assert.equal(config.uploadLimitBytes,8*1024**2);
  assert.throws(() => loadConfig({...base,ADMIN_USER_IDS:''}));
  assert.throws(() => loadConfig({...base,ADMIN_ROLE_IDS:base.GUILD_ID}));
  assert.throws(() => loadConfig({...base,PROMPTPAY_ID:'bad'}));
  assert.throws(() => loadConfig({...base,PRODUCT_CATALOG_JSON:'{"A":-1}'}));
  assert.throws(() => loadConfig({...base,UPLOAD_LIMIT_MB:'NaN'}));
});
