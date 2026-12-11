import { readFile } from 'node:fs/promises';

export const EMOJI_KEYS = Object.freeze([
  'order', 'support', 'payment', 'paid', 'close', 'star', 'bank',
  'promptpay', 'wallet', 'paypal', 'link', 'archive', 'warning',
]);
const SETTINGS_KEY = 'applicationEmojis';
const EMOJI_VERSION = 'v1';
const MAX_EMOJI_BYTES = 256 * 1024;
const canonicalName = key => `ojb_${key}_${EMOJI_VERSION}`;

function validEmoji(value) {
  return Boolean(value && /^\d{17,20}$/.test(value.id)
    && /^[A-Za-z0-9_]{2,32}$/.test(value.name) && !value.animated);
}

function plainEmoji(value) {
  if (!validEmoji(value)) throw new Error('Discord returned an invalid custom application emoji.');
  return { id: value.id, name: value.name };
}

function validateAsset(buffer, key) {
  if (buffer.length > MAX_EMOJI_BYTES || buffer.length < 33
    || !buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    || buffer.toString('ascii', 12, 16) !== 'IHDR'
    || buffer.readUInt32BE(16) !== 128 || buffer.readUInt32BE(20) !== 128) {
    throw new Error(`Custom emoji asset ${key}.png must be a 128×128 PNG smaller than 256 KiB.`);
  }
  return buffer;
}

/** Static line icons become application-owned emojis; no guild slots or external emoji grants. */
export async function ensureApplicationEmojis(client, store, config) {
  const application = client.application;
  const manager = application?.emojis;
  if (!application?.id || !manager?.fetch || !manager?.create) {
    throw new Error('Custom emojis require a ready Discord application with emoji management support.');
  }
  const persisted = store.getSetting(SETTINGS_KEY);
  const saved = persisted?.applicationId === application.id ? persisted.emojis ?? {} : {};
  let available;
  try { available = await manager.fetch(); }
  catch (error) { throw new Error('Cannot load application emojis. Check the bot token and Discord connection.', { cause: error }); }
  const selected = {};
  const missing = [];
  const findExisting = key => {
    const prior = saved[key] && available.get(saved[key].id);
    if (validEmoji(prior) && prior.name === canonicalName(key)) return prior;
    return [...available.values()].find(emoji => validEmoji(emoji) && emoji.name === canonicalName(key));
  };
  for (const key of EMOJI_KEYS) {
    const existing = findExisting(key);
    if (existing) selected[key] = plainEmoji(existing);
    else missing.push(key);
  }
  // Verify every missing local asset before the first upload.
  const assets = new Map(await Promise.all(missing.map(async key => [
    key, validateAsset(await readFile(new URL(`../assets/emojis/${key}.png`, import.meta.url)), key),
  ])));
  const persist = () => store.setSetting(SETTINGS_KEY, { applicationId: application.id, emojis: { ...selected } });
  persist();
  for (const key of missing) {
    let created;
    try {
      created = await manager.create({ attachment: assets.get(key), name: canonicalName(key) });
    } catch (error) {
      // A lost acknowledgement may still have created the emoji. Reconcile once; never blindly create again.
      try { available = await manager.fetch(); created = findExisting(key); } catch { /* Preserve the upload failure. */ }
      if (!created) throw new Error(`Cannot upload minimal custom emoji "${key}". Check application emoji capacity and retry startup.`, { cause: error });
    }
    selected[key] = plainEmoji(created);
    persist();
  }
  config.emojis = { ...selected };
  return config.emojis;
}

export function componentEmoji(config, key) {
  const value = config?.emojis?.[key];
  return validEmoji(value) ? { id: value.id, name: value.name } : undefined;
}

export function icon(config, key) {
  const emoji = componentEmoji(config, key);
  return emoji ? `<:${emoji.name}:${emoji.id}>` : '';
}
