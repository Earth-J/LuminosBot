import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getPaymentMethods, parseCustomPaymentMethods, paymentUrl, requirePaymentMethod } from '../src/payments.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { UserError } from '../src/domain.js';

const baseEnv = {
  DISCORD_TOKEN: 'test-token-not-used',
  GUILD_ID: '123456789012345678',
  ADMIN_USER_IDS: '223456789012345678',
};
const custom = (overrides = {}) => ({
  id: 'card_checkout', label: 'Card Checkout', description: 'Pay on our checkout page',
  titleTh: 'ชำระผ่านหน้าร้าน', titleEn: 'Card Checkout',
  details: 'ตรวจยอดก่อนชำระ / Check the amount before payment.',
  url: 'https://checkout.example.com/pay/order-1', ...overrides,
});

test('unconfigured payment methods stay hidden, including incomplete bank details', () => {
  assert.deepEqual(getPaymentMethods(loadConfig(baseEnv)), []);
  assert.deepEqual(getPaymentMethods({ bankAccount: '1234567890' }), []);
  assert.deepEqual(getPaymentMethods({ bankName: 'Bank', accountName: 'Account Owner' }), []);
  assert.throws(() => requirePaymentMethod({}, 'promptpay'), UserError);
});

test('all configured payment methods have stable English menu labels and bilingual instructions', () => {
  const config = loadConfig({ ...baseEnv,
    PROMPTPAY_ID: '0812345678', BANK_NAME: 'ธนาคารทดสอบ', BANK_ACCOUNT: '1234567890', ACCOUNT_NAME: 'เจ้าของบัญชี',
    TRUEMONEY_PHONE: '0898765432', TRUEMONEY_ACCOUNT_NAME: 'เจ้าของวอลเล็ท',
    PAYPAL_URL: 'https://paypal.me/examplemerchant', PAYMENT_METHODS_JSON: JSON.stringify([custom()]),
  });
  const methods = getPaymentMethods(config);
  assert.deepEqual(methods.map(method => [method.id, method.label]), [
    ['promptpay', 'PromptPay QR'], ['bank', 'Bank Transfer'], ['wallet', 'TrueMoney Wallet'],
    ['paypal', 'PayPal'], ['card_checkout', 'Card Checkout'],
  ]);
  for (const method of methods) {
    assert.match(method.label, /^[\x20-\x7e]+$/);
    assert.match(method.description, /^[\x20-\x7e]+$/);
    assert.match(method.titleEn, /^[\x20-\x7e]+$/);
    assert.match(method.titleTh, /[ก-๛]/);
    assert.match(method.details, /[ก-๛]/);
    assert.match(method.details, /[A-Za-z]/);
  }
  assert.match(requirePaymentMethod(config, 'promptpay').details, /0812345678/);
  assert.match(requirePaymentMethod(config, 'bank').details, /1234567890/);
  assert.match(requirePaymentMethod(config, 'wallet').details, /0898765432/);
  assert.equal(requirePaymentMethod(config, 'paypal').url, 'https://paypal.me/examplemerchant');
  assert.equal(requirePaymentMethod(config, 'card_checkout').type, 'link');
});

test('a payment option disappears immediately when its configuration is removed', () => {
  const config = { trueMoneyPhone: '0812345678' };
  assert.equal(requirePaymentMethod(config, 'wallet').id, 'wallet');
  delete config.trueMoneyPhone;
  assert.deepEqual(getPaymentMethods(config), []);
  assert.throws(() => requirePaymentMethod(config, 'wallet'), /unavailable/);
});

test('payment URLs reject active scripts, HTTP, embedded credentials and excessive length', () => {
  for (const invalid of [
    'javascript:alert(1)', 'http://checkout.example.com', 'file:///payment.html', 'not-a-url',
    'https://name:password@checkout.example.com/pay', 'https://name@checkout.example.com/pay',
    `https://checkout.example.com/${'a'.repeat(512)}`,
  ]) assert.throws(() => paymentUrl(invalid), /HTTPS/);
  assert.equal(paymentUrl('https://checkout.example.com/pay?order=123&currency=THB'),
    'https://checkout.example.com/pay?order=123&currency=THB');
});

test('PayPal links accept only exact official domains and reject lookalikes', () => {
  for (const host of ['paypal.com', 'www.paypal.com', 'paypal.me', 'www.paypal.me']) {
    assert.equal(new URL(paymentUrl(`https://${host}/merchant`, 'PAYPAL_URL', { paypal: true })).hostname, host);
  }
  for (const host of ['paypal.com.evil.example', 'paypal-me.example', 'evilpaypal.com', 'checkout.example.com']) {
    assert.throws(() => paymentUrl(`https://${host}/merchant`, 'PAYPAL_URL', { paypal: true }), /official PayPal domain/);
  }
  assert.throws(() => loadConfig({ ...baseEnv, PAYPAL_URL: 'https://paypal.com.evil.example/pay' }), /official PayPal domain/);
});

test('custom methods allow bilingual detail-only instructions without requiring a URL', () => {
  const [method] = parseCustomPaymentMethods(JSON.stringify([custom({ url: undefined, details: '  โอนตามข้อมูลนี้ / Follow these transfer instructions.  ' })]));
  assert.equal(method.url, undefined);
  assert.equal(method.details, 'โอนตามข้อมูลนี้ / Follow these transfer instructions.');
  assert.equal(method.emojiKey, 'link');
  assert.deepEqual(parseCustomPaymentMethods(), []);
});

test('custom payment IDs reject duplicates, reserved IDs and invalid component values', () => {
  assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom(), custom()])), /duplicate/);
  for (const id of ['promptpay', 'bank', 'wallet', 'paypal', 'Card', '1card', 'card:open', '', 'a'.repeat(33)]) {
    assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom({ id })])), /method ID/);
  }
  assert.throws(() => parseCustomPaymentMethods('{}'), /array/);
  assert.throws(() => parseCustomPaymentMethods('[null]'), /method ID/);
});

test('custom menu labels stay English and bounded while instructions may contain Thai', () => {
  for (const overrides of [
    { label: 'ชำระเงิน' }, { description: 'ชำระเงิน' }, { titleEn: 'ชำระเงิน' },
    { label: 'Pay\nNow' }, { label: ' ' }, { label: 'a'.repeat(61) },
    { description: 'a'.repeat(101) }, { titleEn: 'a'.repeat(81) },
  ]) assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom(overrides)])), /English text/);
  assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom({ details: '' })])), /instructions required/);
  assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom({ details: 'a'.repeat(801) })])), /instructions required/);
  assert.throws(() => parseCustomPaymentMethods(JSON.stringify([custom({ titleTh: 'ก'.repeat(121) })])), /title is too long/);
});

test('custom payment limit leaves room for the four built-in Discord select options', () => {
  const twentyOne = Array.from({ length: 21 }, (_, index) => custom({ id: `custom_${index}` }));
  const customPaymentMethods = parseCustomPaymentMethods(JSON.stringify(twentyOne));
  assert.equal(getPaymentMethods({ promptpayId: '0812345678', bankAccount: '1234', accountName: 'Owner',
    trueMoneyPhone: '0898765432', paypalUrl: 'https://paypal.me/examplemerchant', customPaymentMethods }).length, 25);
  assert.throws(() => parseCustomPaymentMethods(JSON.stringify([...twentyOne, custom({ id: 'one_extra' })])), /21/);
});

test('TrueMoney config normalizes phone formatting and rejects invalid phone values', () => {
  const config = loadConfig({ ...baseEnv, TRUEMONEY_PHONE: '081-234 5678', TRUEMONEY_ACCOUNT_NAME: 'เจ้าของวอลเล็ท' });
  assert.equal(config.trueMoneyPhone, '0812345678');
  assert.equal(config.trueMoneyAccountName, 'เจ้าของวอลเล็ท');
  for (const invalid of ['+66812345678', '081234567', '08123456789', '1812345678', '08123A5678']) {
    assert.throws(() => loadConfig({ ...baseEnv, TRUEMONEY_PHONE: invalid }), /TRUEMONEY_PHONE/);
  }
});

test('legacy SQLite migration preserves tickets and adds durable payment fields only once', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ticket-payment-migration-'));
  let store;
  let legacy;
  t.after(() => { store?.close(); legacy?.close(); rmSync(dir, { recursive: true, force: true }); });
  legacy = new DatabaseSync(path.join(dir, 'tickets.sqlite'));
  legacy.exec(`CREATE TABLE tickets (
    id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
    channel_id TEXT UNIQUE, control_message_id TEXT, kind TEXT NOT NULL,
    product TEXT NOT NULL, quantity INTEGER NOT NULL, amount_satang INTEGER,
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
    paid_at TEXT, closed_at TEXT, close_previous_status TEXT, closing_by TEXT,
    dm_sent INTEGER NOT NULL DEFAULT 0, dm_error TEXT,
    review_rating INTEGER, review_message_id TEXT
  )`);
  const original = {
    id: 'legacy-ticket', guild_id: 'guild', user_id: 'customer', channel_id: 'ticket-channel',
    control_message_id: 'control-message', kind: 'order', product: 'สินค้ารุ่นเดิม', quantity: 3,
    amount_satang: 12345, status: 'paid', created_at: '2026-12-01T10:00:00.000Z',
    paid_at: '2026-12-01T10:01:00.000Z', closed_at: null, close_previous_status: null,
    closing_by: null, dm_sent: 0, dm_error: null, review_rating: null, review_message_id: null,
  };
  const keys = Object.keys(original);
  legacy.prepare(`INSERT INTO tickets (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(original));
  legacy.close(); legacy = null;
  store = new Store(dir);
  const migrated = store.getTicket(original.id);
  for (const [key, value] of Object.entries(original)) assert.equal(migrated[key], value, `migration changed ${key}`);
  assert.equal(migrated.payment_method, null);
  assert.equal(migrated.payment_message_id, null);
  store.updateTicket(original.id, { payment_method: 'bank', payment_message_id: 'payment-message' });
  store.close(); store = new Store(dir);
  const reopened = store.getTicket(original.id);
  assert.equal(reopened.payment_method, 'bank');
  assert.equal(reopened.payment_message_id, 'payment-message');
  assert.equal(reopened.amount_satang, 12345);
  assert.equal(reopened.status, 'paid');
  assert.equal(store.activeTickets()[0].id, original.id);
  const columns = store.db.prepare('PRAGMA table_info(tickets)').all().map(column => column.name);
  assert.equal(columns.filter(name => name === 'payment_method').length, 1);
  assert.equal(columns.filter(name => name === 'payment_message_id').length, 1);
});
