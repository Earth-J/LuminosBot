import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { UserError } from '../src/domain.js';
import {
  getPaymentConfig, getPaymentMethods, requirePaymentMethod,
  savePaymentSettings, upsertCustomPaymentMethod, removePaymentMethod,
} from '../src/payments.js';

const custom = (id = 'card_checkout', extra = {}) => ({
  id, label: 'Card Checkout', description: 'Pay by card',
  titleTh: 'ชำระผ่านบัตร', titleEn: 'Card Checkout',
  details: 'ตรวจยอดก่อนจ่าย / Check the amount.',
  url: 'https://checkout.example.com/pay', ...extra,
});
const initialConfig = () => ({
  guildId: '123456789012345678', token: 'test-token-never-used',
  bankName: 'Original Bank', bankAccount: '1111111111', accountName: 'Original Owner',
  promptpayId: '0812345678', trueMoneyPhone: '0898765432', trueMoneyAccountName: 'Wallet Owner',
  paypalUrl: 'https://paypal.me/originalmerchant', customPaymentMethods: [custom()],
});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'payment-settings-'));
  let store = new Store(dir);
  const config = initialConfig();
  t.after(() => { store.close(); rmSync(dir, {recursive:true,force:true}); });
  return {
    config,
    get store() {return store;},
    restart() {store.close();store=new Store(dir);},
  };
}

test('runtime payment settings inherit env defaults and do not mutate the starting config', t => {
  const f=fixture(t), original=structuredClone(f.config);
  assert.deepEqual(getPaymentMethods(f.config,f.store).map(method=>method.id), ['promptpay','bank','wallet','paypal','card_checkout']);
  const effective=getPaymentConfig(f.config,f.store);
  effective.customPaymentMethods[0].label='Temporary';
  effective.disabledMethods.push('bank');
  assert.deepEqual(f.config,original);
  assert.equal(getPaymentConfig(f.config,f.store).customPaymentMethods[0].label,'Card Checkout');
  assert.equal(f.store.getSetting(`paymentSettings:${f.config.guildId}`),null);
});

test('bank, PromptPay, wallet and PayPal updates persist and remain isolated by guild', t => {
  const f=fixture(t);
  const effective=savePaymentSettings(f.config,f.store,{
    bankName:'  ธนาคารใหม่  ', bankAccount:'123-456 7890', accountName:'เจ้าของบัญชีใหม่',
    promptpayId:'082-222 2222', trueMoneyPhone:'083-333 3333', trueMoneyAccountName:'เจ้าของวอลเล็ทใหม่',
    paypalUrl:'https://paypal.me/newmerchant',
  });
  assert.equal(effective.bankName,'ธนาคารใหม่');
  assert.equal(effective.bankAccount,'123-456 7890');
  assert.equal(effective.promptpayId,'0822222222');
  assert.equal(effective.trueMoneyPhone,'0833333333');
  f.restart();
  const restarted=getPaymentConfig(f.config,f.store);
  assert.equal(restarted.accountName,'เจ้าของบัญชีใหม่');
  assert.equal(restarted.paypalUrl,'https://paypal.me/newmerchant');
  assert.match(requirePaymentMethod(f.config,'bank',f.store).details,/123-456 7890/);
  assert.match(requirePaymentMethod(f.config,'wallet',f.store).details,/0833333333/);
  const another={...f.config,guildId:'223456789012345678'};
  assert.equal(getPaymentConfig(another,f.store).bankAccount,'1111111111');
  assert.equal(f.config.bankAccount,'1111111111');
});

test('runtime settings reject malformed or unknown fields before any mutation', t => {
  const f=fixture(t);
  const invalid=[
    null,[],{token:'replacement'}, {guildId:'other'}, {bankAccount:'abc'},
    {bankAccount:'- -'}, {bankAccount:'1'.repeat(41)}, {accountName:''},
    {bankName:'a'.repeat(101)}, {accountName:'a'.repeat(101)}, {promptpayAccountName:'a'.repeat(101)}, {trueMoneyAccountName:'a'.repeat(101)},
    {bankName:'Bank\nForged'}, {bankAccount:'1234\u0000'},
    {promptpayId:'+66812345678'}, {promptpayId:'1812345678'}, {promptpayId:'1'.repeat(14)},
    {trueMoneyPhone:'08123A5678'}, {trueMoneyPhone:'08123456789'},
    {paypalUrl:'http://paypal.me/merchant'}, {paypalUrl:'https://paypal.me.evil.example/pay'},
    {disabledMethods:['unknown']}, {disabledMethods:'bank'}, {customPaymentMethods:{}},
    {bankName:'Valid Bank', paypalUrl:'javascript:alert(1)'},
  ];
  for (const patch of invalid) {
    assert.throws(()=>savePaymentSettings(f.config,f.store,patch),UserError);
    assert.equal(f.store.getSetting(`paymentSettings:${f.config.guildId}`),null);
  }
  assert.equal(getPaymentConfig(f.config,f.store).bankName,'Original Bank');
  assert.throws(()=>savePaymentSettings({...f.config,guildId:''},f.store,{bankName:'Bank'}),UserError);
});

test('new runtime bank settings require an account holder and PromptPay permits a 13 digit ID', t => {
  const f=fixture(t), config={...f.config,bankAccount:'',accountName:''};
  assert.throws(()=>savePaymentSettings(config,f.store,{bankAccount:'1234567890'}),/holder name/);
  savePaymentSettings(config,f.store,{bankAccount:'1234567890',accountName:'Account Owner',promptpayId:'1234567890123'});
  assert.equal(requirePaymentMethod(config,'promptpay',f.store).id,'promptpay');
  assert.match(requirePaymentMethod(config,'bank',f.store).details,/Account Owner/);
});

test('PromptPay recipient name is independent from bank holder with legacy fallback', t => {
  const f=fixture(t);
  assert.match(requirePaymentMethod(f.config,'promptpay',f.store).details,/Original Owner/);
  savePaymentSettings(f.config,f.store,{promptpayAccountName:'PromptPay Recipient'});
  assert.equal(getPaymentConfig(f.config,f.store).accountName,'Original Owner');
  assert.match(requirePaymentMethod(f.config,'promptpay',f.store).details,/PromptPay Recipient/);
  assert.match(requirePaymentMethod(f.config,'bank',f.store).details,/Original Owner/);
  savePaymentSettings(f.config,f.store,{accountName:'New Bank Holder'});
  assert.match(requirePaymentMethod(f.config,'bank',f.store).details,/New Bank Holder/);
  assert.match(requirePaymentMethod(f.config,'promptpay',f.store).details,/PromptPay Recipient/);
  f.restart();
  assert.equal(getPaymentConfig(f.config,f.store).promptpayAccountName,'PromptPay Recipient');
  assert.equal(getPaymentConfig(f.config,f.store).accountName,'New Bank Holder');
});

test('custom methods add and edit sparsely with stable IDs and persist without env changes', t => {
  const f=fixture(t);
  const added=upsertCustomPaymentMethod(f.config,f.store,custom('second_account',{
    label:'Second Bank',details:'เลขบัญชี / Account: 2222222222',url:'',
  }),{createOnly:true});
  assert.equal(added.id,'second_account');
  assert.equal(added.url,undefined);
  assert.equal(getPaymentMethods(f.config,f.store).length,6);
  const edited=upsertCustomPaymentMethod(f.config,f.store,{id:'card_checkout',label:'New Checkout',url:'',details:'เลขใหม่ / New number'});
  assert.equal(edited.label,'New Checkout');
  assert.equal(edited.titleEn,'New Checkout');
  assert.equal(edited.description,'Pay by card');
  assert.equal(edited.titleTh,'ชำระผ่านบัตร');
  assert.equal(edited.url,undefined);
  f.restart();
  assert.equal(requirePaymentMethod(f.config,'card_checkout',f.store).details,'เลขใหม่ / New number');
  assert.equal(requirePaymentMethod(f.config,'second_account',f.store).label,'Second Bank');
  assert.equal(f.config.customPaymentMethods.length,1);
  assert.equal(f.config.customPaymentMethods[0].url,'https://checkout.example.com/pay');
});

test('invalid custom additions and duplicates leave saved settings unchanged', t => {
  const f=fixture(t);
  upsertCustomPaymentMethod(f.config,f.store,custom('valid'),{createOnly:true});
  const before=f.store.getSetting(`paymentSettings:${f.config.guildId}`);
  for (const input of [
    custom('valid'), custom('bank'), custom('bad:id'), custom('new',{label:'ภาษาไทย'}),
    custom('new',{details:''}), custom('new',{url:'javascript:alert(1)'}),
    {id:'new',token:'private'},custom('new',{details:'x'.repeat(801)}),
  ]) {
    assert.throws(()=>upsertCustomPaymentMethod(f.config,f.store,input,{createOnly:true}),UserError);
    assert.deepEqual(f.store.getSetting(`paymentSettings:${f.config.guildId}`),before);
  }
});

test('custom method limit retains four builtin slots and permits editing a full list', t => {
  const f=fixture(t), config={...f.config,customPaymentMethods:[]};
  const methods=Array.from({length:21},(_,index)=>custom(`method_${index}`));
  savePaymentSettings(config,f.store,{customPaymentMethods:methods});
  assert.equal(getPaymentMethods(config,f.store).length,25);
  assert.throws(()=>upsertCustomPaymentMethod(config,f.store,custom('overflow'),{createOnly:true}),/21/);
  upsertCustomPaymentMethod(config,f.store,{id:'method_20',details:'Changed instructions'});
  assert.equal(requirePaymentMethod(config,'method_20',f.store).details,'Changed instructions');
});

test('removing configured builtins and env custom methods remains effective after restart', t => {
  const f=fixture(t);
  assert.equal(removePaymentMethod(f.config,f.store,'bank').id,'bank');
  removePaymentMethod(f.config,f.store,'card_checkout');
  f.restart();
  assert.equal(getPaymentMethods(f.config,f.store).some(method=>method.id==='bank'),false);
  assert.equal(getPaymentMethods(f.config,f.store).some(method=>method.id==='card_checkout'),false);
  assert.throws(()=>requirePaymentMethod(f.config,'bank',f.store),UserError);
  const before=f.store.getSetting(`paymentSettings:${f.config.guildId}`);
  assert.throws(()=>removePaymentMethod(f.config,f.store,'unknown'),UserError);
  assert.deepEqual(f.store.getSetting(`paymentSettings:${f.config.guildId}`),before);
  savePaymentSettings(f.config,f.store,{bankAccount:'4444444444',accountName:'New Owner'});
  assert.match(requirePaymentMethod(f.config,'bank',f.store).details,/4444444444/);
});

test('removing builtin methods re-enables only the method explicitly configured again', t => {
  const f=fixture(t);
  for (const id of ['promptpay','bank','wallet','paypal']) removePaymentMethod(f.config,f.store,id);
  savePaymentSettings(f.config,f.store,{promptpayId:'0822222222',accountName:'Changed Name'});
  assert.deepEqual(getPaymentMethods(f.config,f.store).map(method=>method.id),['promptpay','card_checkout']);
  savePaymentSettings(f.config,f.store,{trueMoneyPhone:'0833333333'});
  savePaymentSettings(f.config,f.store,{paypalUrl:'https://paypal.me/restored'});
  assert.deepEqual(getPaymentMethods(f.config,f.store).map(method=>method.id),['promptpay','wallet','paypal','card_checkout']);
});
