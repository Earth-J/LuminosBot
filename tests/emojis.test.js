import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { EMOJI_KEYS, componentEmoji, ensureApplicationEmojis, icon } from '../src/emojis.js';

const appId = '111111111111111111';
const emojiFor = (key,index) => ({ id: String(200000000000000000n + BigInt(index)),name:`ojb_${key}_v1`,animated:false });

function fixture(initial = []) {
  const emojis = new Map(initial.map(item => [item.id,item]));
  let settings;
  const uploads = [];
  let active = 0, maxActive = 0, fetches = 0;
  const manager = {
    async fetch() { fetches++; return new Map(emojis); },
    async create(options) {
      active++;
      maxActive = Math.max(maxActive,active);
      await Promise.resolve();
      const created = { id:String(300000000000000000n + BigInt(uploads.length)),name:options.name,animated:false };
      uploads.push(options);
      emojis.set(created.id,created);
      active--;
      return created;
    },
  };
  const client = { application:{ id:appId,emojis:manager } };
  const store = { getSetting:() => settings,setSetting:(key,value) => { assert.equal(key,'applicationEmojis'); settings=structuredClone(value); } };
  return { client,store,manager,uploads,emojis,get settings(){return settings;},get maxActive(){return maxActive;},get fetches(){return fetches;} };
}

test('all bundled minimal emoji assets are transparent 128×128 PNGs within Discord size limit',async () => {
  assert.equal(EMOJI_KEYS.length,13);
  for (const key of EMOJI_KEYS) {
    const buffer = await readFile(new URL(`../assets/emojis/${key}.png`,import.meta.url));
    assert(buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));
    assert.equal(buffer.readUInt32BE(16),128);
    assert.equal(buffer.readUInt32BE(20),128);
    assert.equal(buffer[25],6,'RGBA image required for transparent background');
    assert(buffer.length < 256*1024);
  }
});

test('first setup uploads application emojis sequentially and persists reusable IDs',async () => {
  const f=fixture(); const config={};
  const result=await ensureApplicationEmojis(f.client,f.store,config);
  assert.equal(f.uploads.length,13);
  assert.equal(f.maxActive,1);
  assert.deepEqual(Object.keys(result),EMOJI_KEYS);
  assert.deepEqual(config.emojis,result);
  assert.equal(f.settings.applicationId,appId);
  assert.deepEqual(f.settings.emojis,result);
  assert(f.uploads.every(item => Buffer.isBuffer(item.attachment)));
  assert.deepEqual(f.uploads.map(item=>item.name),EMOJI_KEYS.map(key=>`ojb_${key}_v1`));
});

test('restart reuses application-owned emojis without uploading duplicates',async () => {
  const f=fixture();
  const first=await ensureApplicationEmojis(f.client,f.store,{});
  const second=await ensureApplicationEmojis(f.client,f.store,{});
  assert.deepEqual(second,first);
  assert.equal(f.uploads.length,13);
  assert.equal(f.fetches,2);
});

test('only missing icons are created, and canonical app-owned names recover lost local state',async () => {
  const f=fixture(EMOJI_KEYS.slice(0,-1).map(emojiFor));
  const result=await ensureApplicationEmojis(f.client,f.store,{});
  assert.equal(f.uploads.length,1);
  assert.equal(f.uploads[0].name,'ojb_warning_v1');
  assert.equal(result.order.id,emojiFor('order',0).id);
});

test('lost upload acknowledgement is reconciled by name before any retry',async () => {
  const f=fixture(EMOJI_KEYS.slice(0,-1).map(emojiFor));
  let attempts=0;
  f.manager.create=async options => {
    attempts++;
    const emoji={id:'400000000000000001',name:options.name};
    f.emojis.set(emoji.id,emoji);
    throw new Error('HTTP acknowledgement lost');
  };
  const result=await ensureApplicationEmojis(f.client,f.store,{});
  assert.equal(attempts,1);
  assert.equal(result.warning.id,'400000000000000001');
});

test('upload and fetch errors fail clearly without switching to ordinary Unicode emojis',async () => {
  const f=fixture(EMOJI_KEYS.slice(0,-1).map(emojiFor));
  f.manager.create=async () => { throw new Error('Application is full'); };
  await assert.rejects(ensureApplicationEmojis(f.client,f.store,{}),/Cannot upload minimal custom emoji "warning"/);
  assert.equal(Object.keys(f.settings.emojis).length,12);
  f.manager.fetch=async () => { throw new Error('Unauthorized'); };
  await assert.rejects(ensureApplicationEmojis(f.client,f.store,{}),/Cannot load application emojis/);
  await assert.rejects(ensureApplicationEmojis({application:null},f.store,{}),/ready Discord application/);
});

test('text and component renderers emit real custom emoji IDs or omit unconfigured icons',() => {
  const config={emojis:{order:{id:'200000000000000001',name:'ojb_order_v1'}}};
  assert.equal(icon(config,'order'),'<:ojb_order_v1:200000000000000001>');
  assert.deepEqual(componentEmoji(config,'order'),{id:'200000000000000001',name:'ojb_order_v1'});
  assert.equal(icon(config,'absent'),'');
  assert.equal(componentEmoji({},'order'),undefined);
  assert.equal(componentEmoji({emojis:{order:{id:'not-an-id',name:'x'}}},'order'),undefined);
});
