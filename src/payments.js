import { UserError } from './domain.js';

const reserved = new Set(['promptpay', 'bank', 'wallet', 'paypal']);
const english = (value, name, max = 100) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !/^[\x20-\x7E]+$/.test(value)) {
    throw new Error(`${name} ต้องเป็นภาษาอังกฤษ 1–${max} ตัวอักษร / must use English text`);
  }
  return value.trim();
};

export function paymentUrl(value, name = 'Payment URL', { paypal = false } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} ต้องเป็น HTTPS URL / must be an HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || String(value).length > 512) {
    throw new Error(`${name} ต้องเป็น HTTPS URL ที่ไม่มี credentials / use HTTPS without embedded credentials`);
  }
  if (paypal && !['paypal.me', 'www.paypal.me', 'paypal.com', 'www.paypal.com'].includes(url.hostname.toLowerCase())) {
    throw new Error('PAYPAL_URL ต้องใช้ paypal.com หรือ paypal.me / use an official PayPal domain');
  }
  return url.href;
}

export function parseCustomPaymentMethods(raw = '[]') {
  const methods = JSON.parse(raw);
  if (!Array.isArray(methods) || methods.length > 21) throw new Error('PAYMENT_METHODS_JSON ต้องเป็น array ไม่เกิน 21 ช่องทาง / up to 21 custom methods');
  const seen = new Set(reserved);
  return methods.map((method, index) => {
    if (!method || typeof method !== 'object' || Array.isArray(method)
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(method.id) || seen.has(method.id)) {
      throw new Error(`PAYMENT_METHODS_JSON[${index}].id ไม่ถูกต้องหรือซ้ำ / invalid or duplicate method ID`);
    }
    seen.add(method.id);
    const label = english(method.label, `${method.id}.label`, 60);
    const description = english(method.description || 'Pay with this method', `${method.id}.description`);
    const titleEn = english(method.titleEn || label, `${method.id}.titleEn`, 80);
    const titleTh = method.titleTh || 'ช่องทางชำระเงินเพิ่มเติม';
    if (typeof titleTh !== 'string' || titleTh.length > 120) throw new Error(`${method.id}.titleTh ยาวเกินไป / title is too long`);
    if (typeof method.details !== 'string' || !method.details.trim() || method.details.length > 800) {
      throw new Error(`${method.id}.details ต้องยาว 1–800 ตัวอักษร / payment instructions required`);
    }
    return {
      id: method.id, type: 'link', label, description, titleTh, titleEn,
      details: method.details.trim(), emojiKey: 'link',
      ...(method.url ? { url: paymentUrl(method.url, `${method.id}.url`) } : {}),
    };
  });
}

const settingFields = new Set([
  'bankName', 'bankAccount', 'accountName', 'promptpayId', 'promptpayAccountName', 'trueMoneyPhone',
  'trueMoneyAccountName', 'paypalUrl', 'customPaymentMethods', 'disabledMethods',
]);
const customFields = new Set(['id', 'label', 'description', 'titleTh', 'titleEn', 'details', 'url']);
const paymentSettingsKey = config => {
  if (typeof config.guildId !== 'string' || !config.guildId) throw new UserError('ไม่พบเซิร์ฟเวอร์ร้าน / Shop server is required.');
  return `paymentSettings:${config.guildId}`;
};

function asUserError(action) {
  try { return action(); }
  catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(error.message);
  }
}

/** SQLite overrides take precedence over the starting .env without changing it. */
export function getPaymentConfig(config, store) {
  const saved = store && config.guildId ? store.getSetting(paymentSettingsKey(config)) : null;
  const overrides = Object.fromEntries(Object.entries(saved || {}).filter(([key]) => settingFields.has(key)));
  const effective = { ...config, ...overrides };
  effective.customPaymentMethods = (effective.customPaymentMethods || []).map(method => ({ ...method }));
  effective.disabledMethods = [...(effective.disabledMethods || [])];
  return effective;
}

/** Validate the entire patch before committing a single durable settings write. */
export function savePaymentSettings(config, store, patch) {
  return asUserError(() => {
    const key = paymentSettingsKey(config);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new UserError('ข้อมูลรับเงินต้องเป็น object / Invalid payment settings.');
    const normalized = {};
    for (const [field, value] of Object.entries(patch)) {
      if (!settingFields.has(field)) throw new UserError(`ไม่รองรับช่องข้อมูล ${field} / Unknown payment setting.`);
      if (field === 'customPaymentMethods') {
        normalized[field] = parseCustomPaymentMethods(JSON.stringify(value));
        continue;
      }
      if (field === 'disabledMethods') {
        if (!Array.isArray(value) || value.some(id => !reserved.has(id))) throw new UserError('รายการช่องทางที่ปิดไม่ถูกต้อง / Invalid disabled payment methods.');
        normalized[field] = [...new Set(value)];
        continue;
      }
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) throw new UserError(`${field} ต้องเป็นข้อความบรรทัดเดียว / Use a single line of text.`);
      let text = value.trim();
      if (['bankName', 'accountName', 'promptpayAccountName', 'trueMoneyAccountName'].includes(field) && text.length > 100) {
        throw new UserError(`${field} ยาวได้ไม่เกิน 100 ตัวอักษร / Maximum 100 characters.`);
      }
      if (field === 'bankAccount' && text && (!/^[0-9 -]{1,40}$/.test(text) || !/[0-9]/.test(text))) {
        throw new UserError('เลขบัญชีต้องมี 1–40 ตัวอักษร ใช้ตัวเลข ช่องว่าง หรือขีด / Bank account must use 1–40 digits, spaces or hyphens.');
      }
      if (field === 'promptpayId' || field === 'trueMoneyPhone') {
        text = text.replace(/[-\s]/g, '');
        const valid = field === 'promptpayId' ? /^(?:0\d{9}|\d{13})$/ : /^0\d{9}$/;
        if (text && !valid.test(text)) throw new UserError(field === 'promptpayId'
          ? 'พร้อมเพย์ต้องเป็นเบอร์มือถือ 10 หลักหรือเลขประจำตัว 13 หลัก / PromptPay requires a 10 digit mobile or 13 digit ID.'
          : 'วอลเล็ทต้องเป็นเบอร์มือถือ 10 หลัก / Wallet requires a 10 digit mobile number.');
      }
      if (field === 'paypalUrl' && text) text = paymentUrl(text, 'PAYPAL_URL', { paypal: true });
      normalized[field] = text;
    }
    const current = getPaymentConfig(config, store);
    const effective = { ...current, ...normalized };
    if (['bankAccount', 'accountName', 'bankName'].some(field => Object.hasOwn(normalized, field))
      && effective.bankAccount && !effective.accountName?.trim()) {
      throw new UserError('กรอกชื่อบัญชีธนาคารด้วย / Bank account holder name is required.');
    }
    const disabled = new Set(effective.disabledMethods);
    for (const [field, id] of [['promptpayId', 'promptpay'], ['bankAccount', 'bank'], ['trueMoneyPhone', 'wallet'], ['paypalUrl', 'paypal']]) {
      if (normalized[field]) disabled.delete(id);
    }
    normalized.disabledMethods = [...disabled];
    store.setSetting(key, { ...(store.getSetting(key) || {}), ...normalized });
    return getPaymentConfig(config, store);
  });
}

/** Add a custom method or patch an existing one while preserving omitted fields. */
export function upsertCustomPaymentMethod(config, store, input, { createOnly = false } = {}) {
  return asUserError(() => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('ข้อมูลช่องทางไม่ถูกต้อง / Invalid payment method.');
    for (const field of Object.keys(input)) {
      if (!customFields.has(field)) throw new UserError(`ไม่รองรับช่องข้อมูล ${field} / Unknown payment method field.`);
    }
    const current = getPaymentConfig(config, store);
    const index = current.customPaymentMethods.findIndex(method => method.id === input.id);
    if (createOnly && (index !== -1 || reserved.has(input.id))) throw new UserError('รหัสช่องทางนี้มีอยู่แล้ว / This payment method ID already exists.');
    const next = index === -1 ? { ...input } : { ...current.customPaymentMethods[index], ...input };
    if (index !== -1 && Object.hasOwn(input, 'label') && !Object.hasOwn(input, 'titleEn')) next.titleEn = input.label;
    const methods = [...current.customPaymentMethods];
    if (index === -1) methods.push(next);
    else methods[index] = next;
    const parsed = parseCustomPaymentMethods(JSON.stringify(methods));
    savePaymentSettings(config, store, { customPaymentMethods: parsed });
    return parsed.find(method => method.id === input.id);
  });
}

export function removePaymentMethod(config, store, id) {
  const method = requirePaymentMethod(config, id, store);
  const current = getPaymentConfig(config, store);
  if (reserved.has(id)) savePaymentSettings(config, store, { disabledMethods: [...current.disabledMethods, id] });
  else savePaymentSettings(config, store, { customPaymentMethods: current.customPaymentMethods.filter(item => item.id !== id) });
  return method;
}

export function getPaymentMethods(config, store) {
  config = getPaymentConfig(config, store);
  const methods = [];
  if (config.promptpayId) methods.push({
    id: 'promptpay', type: 'promptpay', label: 'PromptPay QR', description: 'Scan with your banking app',
    titleTh: 'สแกนพร้อมเพย์', titleEn: 'PromptPay QR', emojiKey: 'promptpay',
    details: `พร้อมเพย์ / ID: ${config.promptpayId}${config.promptpayAccountName || config.accountName ? `\nชื่อ / Name: ${config.promptpayAccountName || config.accountName}` : ''}`,
  });
  if (config.bankAccount && config.accountName) methods.push({
    id: 'bank', type: 'bank', label: 'Bank Transfer', description: 'Pay by bank transfer',
    titleTh: 'โอนผ่านบัญชีธนาคาร', titleEn: 'Bank Transfer', emojiKey: 'bank',
    details: `ธนาคาร / Bank: ${config.bankName || 'สอบถามร้าน / Ask staff'}\nบัญชี / Account: ${config.bankAccount}\nชื่อ / Name: ${config.accountName}`,
  });
  if (config.trueMoneyPhone) methods.push({
    id: 'wallet', type: 'wallet', label: 'TrueMoney Wallet', description: 'Pay by wallet transfer',
    titleTh: 'โอนผ่านทรูมันนี่วอลเล็ท', titleEn: 'TrueMoney Wallet', emojiKey: 'wallet',
    details: `วอลเล็ท / Wallet: ${config.trueMoneyPhone}${config.trueMoneyAccountName ? `\nชื่อ / Name: ${config.trueMoneyAccountName}` : ''}`,
  });
  if (config.paypalUrl) methods.push({
    id: 'paypal', type: 'link', label: 'PayPal', description: 'Pay on our PayPal page',
    titleTh: 'ชำระผ่านเพย์พาล', titleEn: 'PayPal', emojiKey: 'paypal', url: config.paypalUrl,
    details: 'ตรวจผู้รับ สกุลเงิน และยอดก่อนจ่าย / Check recipient, currency and total.',
  });
  return [...methods, ...(config.customPaymentMethods || [])].filter(method => !config.disabledMethods.includes(method.id));
}

export function requirePaymentMethod(config, id, store) {
  const method = getPaymentMethods(config, store).find(item => item.id === id);
  if (!method) throw new UserError('ช่องทางนี้ปิดให้บริการแล้ว กรุณาเลือกใหม่ / This payment method is unavailable. Choose another method.');
  return method;
}
