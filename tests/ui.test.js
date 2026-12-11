import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageFlags, ComponentType, ButtonStyle } from 'discord.js';
import { getPaymentMethods } from '../src/payments.js';
import { getPurchasePlans, planRevision } from '../src/purchase.js';
import {
  closedDm,
  orderModal,
  orderPanel,
  paymentModal,
  paymentPanel,
  purchaseMethodsPanel,
  purchaseDurationModal,
  purchasePriceChangedPanel,
  ratingPicker,
  reviewPanel,
  ticketPanel,
  v2Notice,
} from '../src/ui.js';

const config = {
  shopName: 'ร้าน **ทดสอบ**',
  bankName: 'ธนาคารทดสอบ',
  bankAccount: '0123456789',
  accountName: 'เจ้าของบัญชี',
  promptpayId: '0812345678',
  trueMoneyPhone: '0898765432',
  trueMoneyAccountName: 'เจ้าของวอลเล็ท',
  paypalUrl: 'https://paypal.me/example',
  customPaymentMethods: [{
    id: 'custom', type: 'link', label: 'Other Method', description: 'Follow the shop instructions',
    titleEn: 'Other Method', titleTh: 'ช่องทางเพิ่มเติม',
    details: 'รายละเอียด / Instructions: <script>never execute</script>', emojiKey: 'link',
    url: 'https://example.com/payment',
  }],
  emojis: Object.fromEntries(['order','support','payment','paid','close','star','bank','promptpay','wallet','paypal','link','archive','warning']
    .map((key, index) => [key, { id: String(900000000000000000n + BigInt(index)), name: `shop_${key}` }])),
};
const ticket = {
  id: 'test-ticket-01',
  user_id: '123456789012345678',
  product: '**สินค้า** @everyone [ลิงก์](https://example.com)',
  quantity: 2,
  amount_satang: 19950,
  status: 'open',
  paid_at: null,
  kind: 'order',
};
const paidTicket = { ...ticket, status: 'paid', paid_at: '2026-12-10T08:00:00.000Z' };
const session = { id: '12345678-1234-4321-9876-123456789abc' };

function serialize(payload) {
  return JSON.parse(JSON.stringify(payload));
}

function flatten(components) {
  return components.flatMap((component) => [component, ...flatten(component.components ?? [])]);
}

function validateMessage(payload) {
  const data = serialize(payload);
  assert.ok(data.flags & MessageFlags.IsComponentsV2);
  assert.equal(data.content, undefined);
  assert.equal(data.embeds, undefined);
  assert.deepEqual(data.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(data.components.length, 1);
  assert.equal(data.components[0].type, ComponentType.Container);
  const components = flatten(data.components);
  assert.ok(components.length <= 40, 'Discord allows at most 40 components');
  assert.ok(components
    .filter((c) => c.type === ComponentType.TextDisplay)
    .reduce((n, c) => n + c.content.length, 0) <= 4000);
  for (const component of components) {
    assert.equal(component.accent_color, undefined, 'cards must not have colored accent bars');
    if (component.type === ComponentType.ActionRow) {
      assert.ok(component.components.length <= 5);
    }
  }
  return data;
}

test('all customer, admin, DM, rating and notice messages serialize as Components V2', () => {
  [
    orderPanel(config),
    purchaseMethodsPanel(session, config),
    ticketPanel(ticket, config),
    ticketPanel({ ...ticket, status: 'paid' }, config),
    ticketPanel({ ...ticket, kind: 'support' }, config),
    paymentPanel(ticket, config, 'qr.png', getPaymentMethods(config).find((m) => m.id === 'promptpay')),
    paymentPanel(ticket, config, undefined, getPaymentMethods(config).find((m) => m.id === 'bank')),
    paymentPanel(ticket, config, undefined, getPaymentMethods(config).find((m) => m.id === 'wallet')),
    paymentPanel(ticket, config, undefined, getPaymentMethods(config).find((m) => m.id === 'paypal')),
    paymentPanel(ticket, config),
    closedDm(paidTicket, config),
    ratingPicker(ticket, config),
    reviewPanel(paidTicket, 5, config),
    v2Notice('ทดสอบข้อความ'),
    v2Notice('แจ้งเตือนเฉพาะผู้กด', { ephemeral: true }),
  ].forEach(validateMessage);
});

test('shop panel has only the required green order and grey support buttons', () => {
  const buttons = flatten(validateMessage(orderPanel(config)).components)
    .filter((c) => c.type === ComponentType.Button);
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((b) => [b.custom_id, b.style]), [
    ['shop:order', ButtonStyle.Success],
    ['shop:support', ButtonStyle.Secondary],
  ]);
});

test('shop prices render from the saved store and include all four default durations', () => {
  const shop = { ...config, shopName:'Luminos', guildId:'shop-guild' };
  const store = {getSetting(key){assert.equal(key,'planPrices:shop-guild');return {day:8050};}};
  const panel = JSON.stringify(validateMessage(orderPanel(shop,store)));
  assert.match(panel,/80\.50 THB/);
  assert.match(panel,/150\.00 THB/);
  assert.match(panel,/300\.00 THB/);
  assert.match(panel,/500\.00 THB/);
  assert.doesNotMatch(panel,/(?<![0-9])50\.00 THB/);
});

test('maximum escaped plan labels fit public and refresh cards and modal identifiers fit Discord limits', () => {
  const large = {...config, shopName:'*'.repeat(100), purchasePlans:Array.from({length:25},(_,i)=>({
    id:`plan_${i}`, label:'*'.repeat(60), description:'x'.repeat(80), days:1, price_satang:999999900,
  }))};
  validateMessage(orderPanel(large));
  validateMessage(purchasePriceChangedPanel({...session,method_id:'bank'},large));
  const quoted = {...session, plans_json:JSON.stringify(large.purchasePlans)};
  const modal = purchaseDurationModal(quoted,{id:'a'.repeat(32),label:'Test'},large).toJSON();
  assert.ok(modal.custom_id.length<=100);
});

test('ticket panel keeps only payment confirmation and close controls with a payment selector', () => {
  const data = validateMessage(ticketPanel(ticket, config));
  const all = flatten(data.components);
  assert.deepEqual(all.filter((c) => c.type === ComponentType.Button)
    .map((b) => b.custom_id), ['ticket:paid', 'ticket:close']);
  assert.equal(all.find((c) => c.type === ComponentType.StringSelect).custom_id, `payment:choose:${ticket.id}`);
  assert.doesNotMatch(JSON.stringify(data), /Payment Options|ticket:payment/);
  assert.match(JSON.stringify(data), /สำหรับแอดมินเท่านั้น/);
});

test('one compact order card contains summary, payment and staff controls without repeated headings', () => {
  const order = { ...ticket, product: 'Product A', quantity: 1, license_label: '1 Day', payment_method: 'bank' };
  const data = validateMessage(ticketPanel(order, config));
  const all = flatten(data.components);
  const body = all.filter((c) => c.type === ComponentType.TextDisplay).map((c) => c.content).join('\n');
  assert.match(body, /Product A/);
  assert.match(body, /License.*1 Day/);
  assert.match(body, /199\.50 THB/);
  assert.match(body, /0123456789/);
  assert.equal((body.match(/^## /gm) ?? []).length, 1);
  assert.doesNotMatch(body, /Your Private Ticket|Ticket Controls|Our team verifies|Quantity/);
  assert.ok(body.length < 650, 'standard order copy should fit a compact card');
  assert.equal(all.filter((c) => c.type === ComponentType.StringSelect).length, 1);
  assert.deepEqual(all.filter((c) => c.type === ComponentType.Button).map((c) => c.custom_id),
    ['ticket:paid', 'ticket:close']);
  assert.deepEqual(serialize(paymentPanel(order, config)), data);
});

test('confirmed orders hide payment details, links, QR and selector in the same card', () => {
  const bank = getPaymentMethods(config).find((method) => method.id === 'bank');
  for (const confirmed of [paidTicket, { ...paidTicket, status: 'open' }]) {
    const data = validateMessage(ticketPanel({ ...confirmed, payment_method: 'bank' }, config, 'qr.png', bank));
    const all = flatten(data.components);
    assert.match(JSON.stringify(data), /Paid\. Awaiting delivery/);
    assert.doesNotMatch(JSON.stringify(data), /0123456789|0812345678|attachment:\/\//);
    assert.equal(all.filter((c) => c.type === ComponentType.StringSelect || c.type === ComponentType.MediaGallery).length, 0);
    assert.equal(all.filter((c) => c.type === ComponentType.Button).length, 2);
  }
});

test('support cards contain no payment request and unknown totals never show a QR', () => {
  const support = validateMessage(ticketPanel({ ...ticket, kind: 'support', payment_method: 'bank' }, config));
  assert.match(JSON.stringify(support), /Tell us how we can help/);
  assert.doesNotMatch(JSON.stringify(support), /199\.50|0123456789|โอนแล้ว/);
  assert.equal(flatten(support.components).filter((c) => c.type === ComponentType.StringSelect).length, 0);
  const unknown = validateMessage(ticketPanel({ ...ticket, amount_satang: null, payment_method: 'promptpay' }, config, 'qr.png'));
  assert.match(JSON.stringify(unknown), /Awaiting total/);
  assert.match(JSON.stringify(unknown), /Wait for staff to confirm/);
  assert.equal(flatten(unknown.components).filter((c) => c.type === ComponentType.MediaGallery).length, 0);
});

test('public text escapes product markdown and suppresses mentions', () => {
  const text = flatten(validateMessage(ticketPanel(ticket, config)).components)
    .filter((c) => c.type === ComponentType.TextDisplay).map((c) => c.content).join('\n');
  assert.ok(text.includes('\\*\\*สินค้า\\*\\*'));
  assert.ok(text.includes('\\[ลิงก์]'));
  assert.ok(!text.includes('**สินค้า** @everyone'));
});

test('QR gallery only appears for the selected PromptPay method and preserves satang', () => {
  const promptpay = getPaymentMethods(config).find((method) => method.id === 'promptpay');
  const data = validateMessage(paymentPanel(ticket, config, 'qr.png', promptpay));
  const gallery = flatten(data.components).find((c) => c.type === ComponentType.MediaGallery);
  assert.equal(gallery.items[0].media.url, 'attachment://qr.png');
  assert.match(JSON.stringify(data), /199\.50 THB/);
  assert.match(JSON.stringify(data), /0812345678/);
  assert.doesNotMatch(JSON.stringify(data), /0123456789/);
  assert.equal(flatten(validateMessage(paymentPanel(ticket, config)).components)
    .filter((c) => c.type === ComponentType.MediaGallery).length, 0);
  const bank = getPaymentMethods(config).find((method) => method.id === 'bank');
  assert.equal(flatten(validateMessage(paymentPanel(ticket, config, 'qr.png', bank)).components)
    .filter((c) => c.type === ComponentType.MediaGallery).length, 0);
});

test('rating controls identify ticket and offer exactly five one-value choices', () => {
  const dm = validateMessage(closedDm(paidTicket, config));
  assert.equal(flatten(dm.components).find((c) => c.type === ComponentType.Button).custom_id,
    'review:open:test-ticket-01');
  const picker = validateMessage(ratingPicker(ticket, config));
  const select = flatten(picker.components).find((c) => c.type === ComponentType.StringSelect);
  assert.equal(select.custom_id, 'review:stars:test-ticket-01');
  assert.equal(select.min_values, 1);
  assert.equal(select.max_values, 1);
  assert.deepEqual(select.options.map((o) => o.value), ['1', '2', '3', '4', '5']);
});

test('public reviews omit bank, payment amount, account and promptpay details', () => {
  const review = JSON.stringify(validateMessage(reviewPanel(paidTicket, 3, config)));
  assert.match(review, /3\/5/);
  assert.match(review, /123456789012345678/);
  for (const privateText of [config.bankName, config.bankAccount, config.accountName,
    config.promptpayId, '199.50', 'attachment://']) {
    assert.ok(!review.includes(privateText), `review contains private field ${privateText}`);
  }
  assert.throws(() => reviewPanel(paidTicket, 0, config), RangeError);
  assert.throws(() => reviewPanel(paidTicket, 6, config), RangeError);
  assert.throws(() => reviewPanel(paidTicket, 2.5, config), RangeError);
  assert.throws(() => reviewPanel({ ...ticket, paid_at: null }, 5, config), /ยืนยันรับยอด/);
  assert.throws(() => reviewPanel({ ...ticket, kind: 'support' }, 5, config), /ยืนยันรับยอด/);
});

test('support and unpaid tickets receive archive receipt without review buttons', () => {
  for (const ineligible of [
    { ...ticket, kind: 'support' },
    { ...ticket, paid_at: null },
  ]) {
    const data = validateMessage(closedDm(ineligible, config));
    assert.equal(flatten(data.components).filter((c) => c.type === ComponentType.Button).length, 0);
    assert.ok(!JSON.stringify(data).includes('Rate our store below'));
  }
});

test('modals contain Label-wrapped, bounded, required TextInputs', () => {
  const order = orderModal().toJSON();
  assert.equal(order.custom_id, 'shop:order-modal');
  assert.equal(order.components.length, 2);
  const inputs = order.components.map((label) => {
    assert.equal(label.type, ComponentType.Label);
    assert.equal(label.component.type, ComponentType.TextInput);
    assert.equal(label.component.required, true);
    return label.component;
  });
  assert.deepEqual(inputs.map((i) => i.custom_id), ['product', 'quantity']);
  assert.equal(inputs[0].max_length, 200);
  const payment = paymentModal(ticket).toJSON();
  assert.equal(payment.custom_id, 'ticket:payment-modal');
  assert.equal(payment.components[0].component.custom_id, 'amount');
  assert.equal(payment.components[0].component.value, '199.50');
});

test('ephemeral notices preserve V2 flag while normal responses stay public', () => {
  assert.ok(v2Notice('ส่วนตัว', { ephemeral: true }).flags & MessageFlags.Ephemeral);
  assert.equal(v2Notice('ข้อความ').flags & MessageFlags.Ephemeral, 0);
});

test('all interactive labels, placeholders and option descriptions use English', () => {
  const english = /^[\x20-\x7E]+$/;
  const payloads = [orderPanel(config), purchaseMethodsPanel(session, config), ticketPanel(ticket, config), closedDm(ticket, config),
    ratingPicker(ticket, config), paymentPanel(ticket, config),
    paymentPanel(ticket, config, undefined, getPaymentMethods(config).find((method) => method.id === 'paypal'))];
  for (const payload of payloads) {
    for (const component of flatten(serialize(payload).components)) {
      for (const field of ['label', 'placeholder']) {
        if (component[field]) assert.match(component[field], english);
      }
      for (const option of component.options ?? []) {
        assert.match(option.label, english);
        if (option.description) assert.match(option.description, english);
      }
    }
  }
  for (const modal of [orderModal().toJSON(), paymentModal(ticket).toJSON(),
    purchaseDurationModal(session, getPaymentMethods(config)[0], config).toJSON()]) {
    assert.match(modal.title, english);
    for (const wrapper of modal.components) {
      assert.match(wrapper.label, english);
      if (wrapper.description) assert.match(wrapper.description, english);
      assert.match(wrapper.component.placeholder, english);
      for (const option of wrapper.component.options ?? []) {
        assert.match(option.label, english);
        if (option.description) assert.match(option.description, english);
      }
    }
  }
  assert.deepEqual(flatten(serialize(ticketPanel(ticket, config)).components)
    .filter((c) => c.type === ComponentType.Button).map((c) => c.label),
  ['Mark as Paid', 'Save & Close']);
});

test('cards pair Thai with English and use custom emoji IDs without ordinary emoji fallback', () => {
  const payloads = [orderPanel(config), purchaseMethodsPanel(session, config), ticketPanel(ticket, config), paymentPanel(ticket, config),
    closedDm(paidTicket, config), ratingPicker(ticket, config), reviewPanel(paidTicket, 5, config)];
  for (const payload of payloads) {
    const data = validateMessage(payload);
    const body = flatten(data.components).filter((c) => c.type === ComponentType.TextDisplay)
      .map((c) => c.content).join('\n');
    assert.match(body, /[\u0E00-\u0E7F]/);
    assert.match(body, /[A-Za-z]{3}/);
    assert.match(body, /<:shop_\w+:\d+>/);
    assert.doesNotMatch(body, /\p{Extended_Pictographic}/u);
    for (const component of flatten(data.components)) {
      const emoji = component.emoji;
      if (emoji) assert.match(emoji.id, /^\d{17,20}$/);
      for (const option of component.options ?? []) {
        if (option.emoji) assert.match(option.emoji.id, /^\d{17,20}$/);
      }
    }
  }
  for (const component of flatten(serialize(orderPanel({ shopName: 'Test Shop' })).components)) {
    if (component.emoji) assert.fail('Missing custom emoji must not fall back to ordinary emoji');
  }
});

test('payment menu offers every configured method and reveals only selected details', () => {
  const chooser = validateMessage(paymentPanel(ticket, config));
  const menu = flatten(chooser.components).find((c) => c.type === ComponentType.StringSelect);
  assert.equal(menu.custom_id, `payment:choose:${ticket.id}`);
  assert.deepEqual(menu.options.map((option) => option.value), ['promptpay', 'bank', 'wallet', 'paypal', 'custom']);
  assert.equal(menu.placeholder, 'Choose a payment method');
  const serialized = JSON.stringify(chooser);
  for (const secret of [config.bankAccount, config.accountName, config.promptpayId, config.trueMoneyPhone, config.paypalUrl]) {
    assert.ok(!serialized.includes(secret));
  }
  const bank = getPaymentMethods(config).find((method) => method.id === 'bank');
  const selected = validateMessage(paymentPanel(ticket, config, undefined, bank));
  assert.match(JSON.stringify(selected), /0123456789/);
  assert.doesNotMatch(JSON.stringify(selected), /0812345678|0898765432/);
  const selectedMenu = flatten(selected.components).find((c) => c.type === ComponentType.StringSelect);
  assert.deepEqual(selectedMenu.options.filter((o) => o.default).map((o) => o.value), ['bank']);
  assert.match(JSON.stringify(selected), /attach your receipt here/);
});

test('wallet and payment-link details render correctly without QR or ordinary emoji', () => {
  const methods = getPaymentMethods(config);
  const wallet = validateMessage(paymentPanel(ticket, config, undefined, methods.find((m) => m.id === 'wallet')));
  assert.match(JSON.stringify(wallet), /0898765432/);
  assert.equal(flatten(wallet.components).filter((c) => c.type === ComponentType.MediaGallery).length, 0);
  const paypal = validateMessage(paymentPanel(ticket, config, undefined, methods.find((m) => m.id === 'paypal')));
  const link = flatten(paypal.components).find((c) => c.style === ButtonStyle.Link);
  assert.equal(link.url, config.paypalUrl);
  assert.equal(link.label, 'Open Payment Page');
  assert.equal(link.custom_id, undefined);
  assert.equal(link.emoji.id, config.emojis.link.id);
});

test('ticket combines selected payment details and controls, and disabled methods stay absent', () => {
  const data = validateMessage(ticketPanel({ ...ticket, payment_method: 'wallet' }, config));
  assert.match(JSON.stringify(data), /TrueMoney Wallet/);
  assert.match(JSON.stringify(data), /0898765432/);
  assert.equal(flatten(data.components).filter((c) => c.type === ComponentType.StringSelect).length, 1);
  assert.equal(flatten(data.components).filter((c) => c.type === ComponentType.Button).length, 2);
  const empty = validateMessage(paymentPanel(ticket, { shopName: 'Test Shop' }));
  assert.equal(flatten(empty.components).filter((c) => c.type === ComponentType.StringSelect).length, 0);
  assert.match(JSON.stringify(empty), /Contact staff for payment/);
});

test('Buy Product payment step is private, uses buttons and reveals no recipient details', () => {
  const data = validateMessage(purchaseMethodsPanel(session, config));
  assert.ok(data.flags & MessageFlags.Ephemeral);
  const components = flatten(data.components);
  const buttons = components.filter((component) => component.type === ComponentType.Button && component.custom_id.startsWith('purchase:method:'));
  const methods = getPaymentMethods(config);
  assert.deepEqual(buttons.map((component) => component.custom_id), methods.map((method) =>
    `purchase:method:${session.id}:${method.id}`));
  assert.deepEqual(buttons.map((component) => component.label), methods.map((method) => method.label));
  assert.ok(buttons.every((component) => component.style === ButtonStyle.Primary && component.emoji.id));
  assert.equal(components.some((component) => component.type === ComponentType.StringSelect), false);
  const serialized = JSON.stringify(data);
  assert.match(serialized, /Payment Method/);
  for (const secret of [config.bankAccount, config.accountName, config.promptpayId, config.trueMoneyPhone, config.paypalUrl]) {
    assert.ok(!serialized.includes(secret));
  }
});

test('payment buttons fit the maximum configured 25 methods within V2 limits', () => {
  const full = {
    ...config,
    customPaymentMethods: Array.from({ length: 21 }, (_, index) => ({
      id: `method_${index}`, type: 'link', label: `Method ${index + 1}`, description: 'Extra payment method',
      titleEn: 'Payment Method', titleTh: 'ช่องทางชำระ', details: 'Private account detail', emojiKey: 'link',
    })),
  };
  const data = validateMessage(purchaseMethodsPanel(session, full));
  const rows = data.components[0].components.filter((component) => component.type === ComponentType.ActionRow);
  assert.equal(rows.length, 6);
  assert.ok(rows.slice(0,5).every((row) => row.components.length === 5));
  assert.equal(rows[5].components[0].label, 'Refresh Methods');
  assert.ok(rows.flatMap((row) => row.components).every((component) => component.custom_id.length <= 100));
});

test('license modal uses a required StringSelect in a Label and keeps method/session identity', () => {
  const method = getPaymentMethods(config).find((item) => item.id === 'wallet');
  const data = purchaseDurationModal(session, method, config).toJSON();
  assert.equal(data.custom_id, `purchase:duration:${session.id}:wallet:${planRevision(session.plans_json)}`);
  assert.equal(data.title, 'Purchase License');
  assert.equal(data.components.length, 1);
  const label = data.components[0];
  assert.equal(label.type, ComponentType.Label);
  assert.equal(label.label, 'Which license would you like?');
  assert.equal(label.description, 'Payment: TrueMoney Wallet');
  const select = label.component;
  assert.equal(select.type, ComponentType.StringSelect);
  assert.equal(select.custom_id, 'duration');
  assert.equal(select.required, true);
  assert.equal(select.min_values, 1);
  assert.equal(select.max_values, 1);
  assert.deepEqual(select.options.map((option) => option.value), getPurchasePlans(config).map((plan) => plan.id));
  assert.deepEqual(select.options.map((option) => option.label), ['1 Day', '7 Days', '30 Days', 'Lifetime']);
  assert.deepEqual(select.options.map((option) => option.description.split(' - ')[0]), ['50.00 THB', '150.00 THB', '300.00 THB', '500.00 THB']);
  assert.ok(!JSON.stringify(data).includes(config.trueMoneyPhone));
});

test('license modal displays configured prices and stays within title and option limits', () => {
  const custom = {
    ...config,
    purchaseProductName: 'A Long Product Name '.repeat(8),
    purchasePlans: [{ id: 'daily', label: '1 Day', description: 'One day license', days: 1, price_satang: 19950 }],
  };
  const data = purchaseDurationModal(session, getPaymentMethods(config)[0], custom).toJSON();
  assert.ok(data.title.length <= 45);
  assert.ok(data.title.startsWith('Purchase '));
  assert.equal(data.components[0].component.options[0].description, '199.50 THB - One day license');
});

test('purchase cards show license and selected payment even while staff has not set a price', () => {
  const purchased = { ...ticket, license_label: '1 Week', payment_method: 'bank', amount_satang: null };
  const bank = getPaymentMethods(config).find((method) => method.id === 'bank');
  const ticketCard = validateMessage(ticketPanel(purchased, config));
  const paymentCard = validateMessage(paymentPanel(purchased, config, undefined, bank));
  for (const data of [ticketCard, paymentCard]) {
    assert.match(JSON.stringify(data), /License.*1 Week/);
    assert.match(JSON.stringify(data), /Awaiting total/);
  }
  assert.match(JSON.stringify(ticketCard), /Bank Transfer/);
  assert.match(JSON.stringify(paymentCard), /0123456789/);
  assert.match(JSON.stringify(paymentCard), /Wait for staff to confirm the total/);
  assert.doesNotMatch(JSON.stringify(paymentCard), /0\.00 THB/);
  const empty = validateMessage(purchaseMethodsPanel(session, { shopName: 'My Shop' }));
  assert.equal(flatten(empty.components).filter((component) => component.type === ComponentType.Button).length, 1);
  assert.match(JSON.stringify(empty), /Contact staff to set up payment/);
});
