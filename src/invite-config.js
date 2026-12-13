import { randomBytes } from 'node:crypto';
import { UserError } from './domain.js';

export const DEFAULT_INVITE_POLICY = Object.freeze({
  minAccountDays: 30,
  minStayHours: 24,
  minMessages: 3,
  minMessageLength: 5,
  messageCooldownSec: 15,
  requireVerify: true,
  blockVpn: true,
  blockDuplicateIp: true,
  blockDuplicateDevice: true,
  blockDuplicateBrowser: true,
  burstMaxPer10m: 5,
  burstMaxPer1h: 15,
  creationClusterWindowHours: 24,
  creationClusterMinCount: 2,
  flagRiskThreshold: 45,
  rejectRiskThreshold: 80,
  logChannelId: null,
  verifyRoleId: null,
});

const INTEGER_BOUNDS = Object.freeze({
  minAccountDays: [0, 3650],
  minStayHours: [0, 720],
  minMessages: [0, 100],
  minMessageLength: [1, 200],
  messageCooldownSec: [0, 3600],
  burstMaxPer10m: [2, 500],
  burstMaxPer1h: [2, 2000],
  creationClusterWindowHours: [1, 720],
  creationClusterMinCount: [2, 50],
  flagRiskThreshold: [1, 100],
  rejectRiskThreshold: [1, 100],
});

const BOOLEAN_KEYS = new Set([
  'requireVerify',
  'blockVpn',
  'blockDuplicateIp',
  'blockDuplicateDevice',
  'blockDuplicateBrowser',
]);

const SNOWFLAKE_KEYS = new Set(['logChannelId', 'verifyRoleId']);

function validatePolicyPatch(patch) {
  const clean = {};
  for (const [key, raw] of Object.entries(patch || {})) {
    if (raw === undefined) continue;
    if (Object.hasOwn(INTEGER_BOUNDS, key)) {
      const [min, max] = INTEGER_BOUNDS[key];
      const num = Number(raw);
      if (!Number.isInteger(num) || num < min || num > max) {
        throw new UserError(`ค่า ${key} ต้องเป็นจำนวนเต็มระหว่าง ${min}–${max} / ${key} must be an integer between ${min} and ${max}.`);
      }
      clean[key] = num;
    } else if (BOOLEAN_KEYS.has(key)) {
      if (typeof raw !== 'boolean') {
        throw new UserError(`ค่า ${key} ต้องเป็น true หรือ false / ${key} must be a boolean.`);
      }
      clean[key] = raw;
    } else if (SNOWFLAKE_KEYS.has(key)) {
      if (raw === null || raw === '') {
        clean[key] = null;
      } else if (/^\d{17,20}$/.test(String(raw))) {
        clean[key] = String(raw);
      } else {
        throw new UserError(`${key} ต้องเป็น Discord ID ที่ถูกต้อง / ${key} must be a valid Discord ID.`);
      }
    }
  }
  return clean;
}

export function getInvitePolicy(config = {}, store = null) {
  const envDefaults = validatePolicyPatch(config?.inviteDefaults || {});
  const persisted = store?.getSetting?.('invitePolicy') || {};
  const merged = {
    ...DEFAULT_INVITE_POLICY,
    ...envDefaults,
    ...validatePolicyPatch(persisted),
  };
  if (merged.flagRiskThreshold > merged.rejectRiskThreshold) {
    merged.flagRiskThreshold = merged.rejectRiskThreshold;
  }
  return merged;
}

export function saveInvitePolicy(store, patch) {
  const current = store.getSetting('invitePolicy') || {};
  const clean = validatePolicyPatch(patch);
  const next = { ...current, ...clean };
  if (next.flagRiskThreshold !== undefined && next.rejectRiskThreshold !== undefined
    && next.flagRiskThreshold > next.rejectRiskThreshold) {
    throw new UserError('flagRiskThreshold ต้องไม่เกิน rejectRiskThreshold / Flag threshold cannot exceed reject threshold.');
  }
  store.setSetting('invitePolicy', next);
  return getInvitePolicy({}, store);
}

export function getOrCreateInviteSecret(config = {}, store = null) {
  const envSecret = config?.verify?.hashSecret || config?.inviteHashSecret;
  if (envSecret && String(envSecret).trim().length >= 16) {
    return String(envSecret).trim();
  }
  if (!store) return randomBytes(32).toString('hex');
  const existing = store.getSetting('inviteSecret');
  if (typeof existing === 'string' && existing.length >= 32) return existing;
  const generated = randomBytes(32).toString('hex');
  store.setSetting('inviteSecret', generated);
  return generated;
}
