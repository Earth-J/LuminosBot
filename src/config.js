import path from 'node:path';
import { parseAmount } from './domain.js';
import { parseCustomPaymentMethods, paymentUrl } from './payments.js';
import { parsePurchasePlans } from './purchase.js';

export function loadConfig(env = process.env) {
  const required = name => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`กรุณาตั้งค่า ${name} ใน .env หรือ Environment Variables ของโฮสต์ / Set ${name} in .env or the host environment variables.`);
    return value;
  };
  const snowflake = (value, name) => {
    if (!/^\d{17,20}$/.test(value)) throw new Error(`${name} ต้องเป็น Discord ID`);
    return value;
  };
  const ids = name => [...new Set((env[name] || '').split(',').map(s => s.trim()).filter(Boolean).map(s => snowflake(s, name)))];
  const adminUserIds = ids('ADMIN_USER_IDS');
  const adminRoleIds = ids('ADMIN_ROLE_IDS');
  const guildId = snowflake(required('GUILD_ID'), 'GUILD_ID');
  if (adminRoleIds.includes(guildId)) throw new Error('ห้ามใช้ @everyone เป็น ADMIN_ROLE_IDS');
  if (!adminUserIds.length && !adminRoleIds.length) throw new Error('ต้องตั้ง ADMIN_USER_IDS หรือ ADMIN_ROLE_IDS อย่างน้อยหนึ่งรายการ');
  const catalog = JSON.parse(env.PRODUCT_CATALOG_JSON || '{}');
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) throw new Error('PRODUCT_CATALOG_JSON ต้องเป็น JSON object');
  for (const [name, price] of Object.entries(catalog)) {
    if (!name.trim() || name.length > 200) throw new Error('ชื่อสินค้าในรายการราคาต้องยาว 1–200 ตัวอักษร');
    parseAmount(price);
  }
  const numeric = (name, fallback, min, max) => {
    const n = Number(env[name] || fallback);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} ต้องอยู่ในช่วง ${min}–${max}`);
    return n;
  };
  const promptpayId = (env.PROMPTPAY_ID || '').replace(/[-\s]/g, '');
  if (promptpayId && !/^(?:0\d{9}|\d{13})$/.test(promptpayId)) throw new Error('PROMPTPAY_ID ต้องเป็นเบอร์มือถือ 10 หลัก หรือเลขประจำตัว 13 หลัก');
  const trueMoneyPhone = (env.TRUEMONEY_PHONE || '').replace(/[-\s]/g, '');
  if (trueMoneyPhone && !/^0\d{9}$/.test(trueMoneyPhone)) throw new Error('TRUEMONEY_PHONE ต้องเป็นเบอร์มือถือ 10 หลัก / 10 digit mobile number required');
  const paypalUrl = env.PAYPAL_URL?.trim() ? paymentUrl(env.PAYPAL_URL.trim(), 'PAYPAL_URL', { paypal: true }) : '';
  const customPaymentMethods = parseCustomPaymentMethods(env.PAYMENT_METHODS_JSON || '[]');
  const purchasePlans = parsePurchasePlans(env.PURCHASE_PLANS_JSON);
  const rawKeyServerUrl = env.KEY_SERVER_URL?.trim() || 'https://api.kitsakorn.online';
  const parsedKeyUrl = new URL(rawKeyServerUrl);
  if (!['http:', 'https:'].includes(parsedKeyUrl.protocol) || parsedKeyUrl.username || parsedKeyUrl.password) {
    throw new Error('KEY_SERVER_URL ต้องเป็น http:// หรือ https:// ที่ไม่มี username/password');
  }
  const keyServerUrl = parsedKeyUrl.toString().replace(/\/+$/, '');
  const keyServerProduct = (env.KEY_SERVER_PRODUCT?.trim() || 'luminos-pp').slice(0, 48);
  const shopName = (!env.SHOP_NAME?.trim() || env.SHOP_NAME.trim() === 'ร้านของคุณ'
    ? 'Luminos' : env.SHOP_NAME.trim()).slice(0, 100);
  const productName = env.PURCHASE_PRODUCT_NAME?.trim();
  return {
    token: required('DISCORD_TOKEN'), guildId,
    adminUserIds, adminRoleIds, shopName,
    purchaseProductName: (!productName || productName === 'ร้านของคุณ' ? shopName : productName).slice(0,200), purchasePlans,
    bankName: env.BANK_NAME || '', bankAccount: env.BANK_ACCOUNT || '', accountName: env.ACCOUNT_NAME || '',
    promptpayId, promptpayAccountName: (env.PROMPTPAY_ACCOUNT_NAME || '').trim().slice(0,100),
    trueMoneyPhone, trueMoneyAccountName: (env.TRUEMONEY_ACCOUNT_NAME || '').slice(0,100),
    paypalUrl, customPaymentMethods, emojis: {}, catalog, dataDir: path.resolve(env.DATA_DIR || './data'),
    uploadLimitBytes: Math.floor(numeric('UPLOAD_LIMIT_MB', 8, 1, 100) * 1024 ** 2),
    archiveMaxMessages: Math.floor(numeric('ARCHIVE_MAX_MESSAGES', 10000, 100, 1000000)),
    archiveMaxBytes: Math.floor(numeric('ARCHIVE_MAX_MB', 512, 8, 8192) * 1024 ** 2),
    archiveDownloadTimeoutMs: 30000,
    keyServer: {
      url: keyServerUrl,
      username: env.KEY_SERVER_USERNAME?.trim() || '',
      password: env.KEY_SERVER_PASSWORD ?? '',
      product: keyServerProduct,
    },
  };
}
