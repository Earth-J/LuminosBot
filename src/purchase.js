import { parseAmount } from './domain.js';
import { createHash } from 'node:crypto';

export const planRevision = plansJson => createHash('sha256').update(plansJson || '').digest('hex').slice(0, 12);

export const DEFAULT_PLANS = Object.freeze([
  { id:'day', label:'1 Day', description:'24-hour license', days:1, price_satang:5000 },
  { id:'week', label:'7 Days', description:'7-day license', days:7, price_satang:15000 },
  { id:'month', label:'30 Days', description:'30-day license', days:30, price_satang:30000 },
  { id:'lifetime', label:'Lifetime', description:'Lifetime license', days:null, price_satang:50000 },
]);

export function parsePurchasePlans(raw) {
  if (!raw?.trim()) return DEFAULT_PLANS.map(plan=>({...plan}));
  const plans = JSON.parse(raw);
  if (!Array.isArray(plans) || plans.length < 1 || plans.length > 25) throw new Error('PURCHASE_PLANS_JSON ต้องมี 1–25 แพ็กเกจ / Configure 1–25 license plans.');
  const seen = new Set();
  return plans.map(plan=>{
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !/^[a-z][a-z0-9_-]{0,31}$/.test(plan.id) || seen.has(plan.id)) {
      throw new Error('รหัสแพ็กเกจไม่ถูกต้องหรือซ้ำ / Invalid or duplicate purchase plan ID.');
    }
    seen.add(plan.id);
    const description = plan.description || 'Choose this license duration';
    for (const [key,value,max] of [['label',plan.label,60],['description',description,80]]) {
      if (typeof value !== 'string' || !value.trim() || value.length > max || !/^[\x20-\x7E]+$/.test(value)) throw new Error(`Purchase plan ${key} must use English text (1–${max} characters).`);
    }
    if (plan.days !== null && (!Number.isSafeInteger(plan.days) || plan.days < 1 || plan.days > 36500)) throw new Error('จำนวนวันต้องเป็น 1–36500 หรือ null สำหรับ Lifetime / Invalid license duration.');
    return { id:plan.id,label:plan.label.trim(),description:description.trim(),days:plan.days,price_satang:plan.price === undefined || plan.price === null ? null : parseAmount(plan.price) };
  });
}

export function getPurchasePlans(config, store) {
  const prices = store?.getSetting(`planPrices:${config.guildId}`) || {};
  return (config.purchasePlans || DEFAULT_PLANS).map(plan => ({
    ...plan,
    price_satang: Object.hasOwn(prices, plan.id) ? prices[plan.id] : plan.price_satang,
  }));
}

export function setPlanPrice(config, store, planId, amount) {
  const plan = getPurchasePlans(config, store).find(item => item.id === planId);
  if (!plan) return null;
  const price = parseAmount(amount);
  const key = `planPrices:${config.guildId}`;
  store.setSetting(key, { ...(store.getSetting(key) || {}), [plan.id]: price });
  return { ...plan, price_satang: price };
}
