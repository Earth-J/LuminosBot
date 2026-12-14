import { Client, GatewayIntentBits, ChannelType, SlashCommandBuilder, PermissionFlagsBits as P } from 'discord.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { UserError } from './domain.js';
import { privateOverwrites, publicOverwrites } from './permissions.js';
import { orderPanel } from './ui.js';
import { acquireProcessLock } from './runtime.js';
import { ensureApplicationEmojis } from './emojis.js';
import { paymentCommand } from './payment-commands.js';
import { invitesCommand, inviteLeaderboardCommand, inviteAdminCommand } from './invite-commands.js';
import { keyCommand } from './key-commands.js';
import { claimCommand, rewardCommand } from './reward-commands.js';
import { featuresCommand } from './features-commands.js';

const setupChannelKeys = Object.freeze(['orderChannelId', 'reviewChannelId', 'logChannelId']);
const setupCategoryKeys = Object.freeze(['shopCategoryId', 'ticketCategoryId', 'adminCategoryId']);
const missingChannel = error => error?.code === 10003;

export async function registerCommands(guild) {
  await guild.commands.set([
    new SlashCommandBuilder().setName('setup')
      .setDescription('Create shop channels and install the ticket panel').setDefaultMemberPermissions(P.ManageGuild).toJSON(),
    new SlashCommandBuilder().setName('unsetup')
      .setDescription('Remove shop channels and the ticket panel').setDefaultMemberPermissions(P.ManageGuild).toJSON(),
    new SlashCommandBuilder().setName('setprice')
      .setDescription('Set a license price in THB for new orders').setDefaultMemberPermissions(P.ManageGuild)
      .addStringOption(option => option.setName('plan').setDescription('Choose a license duration')
        .setRequired(true).setAutocomplete(true))
      .addStringOption(option => option.setName('price').setDescription('Price in THB, for example 50 or 50.50')
        .setRequired(true).setMinLength(1).setMaxLength(10)).toJSON(),
    paymentCommand().toJSON(),
    invitesCommand().toJSON(),
    inviteLeaderboardCommand().toJSON(),
    inviteAdminCommand().toJSON(),
    keyCommand().toJSON(),
    claimCommand().toJSON(),
    rewardCommand().toJSON(),
    featuresCommand().toJSON(),
  ]);
}

export async function unsetupShop(guild, store) {
  if (store.unfinishedTickets(guild.id).length) {
    throw new UserError('ปิด Ticket ที่ยังเปิดอยู่ทั้งหมดก่อนใช้ /unsetup เพื่อเก็บแชทและสลิปให้ครบ / Close all open tickets before using /unsetup so their chats and attachments can be preserved.');
  }
  const state = { ...(store.getSetting('shop') || {}), uninstalling: true };
  // Persist before yielding so stale panels/forms cannot open new tickets during cleanup.
  store.setSetting('shop', state);
  const deleted = [];
  try {
    // Delete only recorded IDs. Category deletion leaves unrelated child channels intact.
    for (const key of [...setupChannelKeys, ...setupCategoryKeys]) {
      if (state[key]) {
        try {
          const channel = await guild.channels.fetch(state[key]);
          if (channel) {
            await channel.delete('Shop Ticket Components V2 unsetup');
            deleted.push(key);
          }
        } catch (error) {
          if (!missingChannel(error)) throw error;
        }
        delete state[key];
      }
      // The panel and all messages are removed along with the order channel.
      if (key === 'orderChannelId') delete state.panelMessageId;
      store.setSetting('shop', state);
    }
    store.clearShop(guild.id);
  } catch (error) {
    throw new UserError('ลบการติดตั้งยังไม่ครบ ตรวจสิทธิ์ Manage Channels และการเชื่อมต่อ แล้วใช้ /unsetup ซ้ำเพื่อทำต่อ / Cleanup is incomplete. Check Manage Channels and the connection, then run /unsetup again.', { cause: error });
  }
  return { deleted };
}

export async function setupShop(guild, store, config) {
  if (store.getSetting('shop')?.uninstalling) throw new UserError('กรุณาใช้ /unsetup ให้เสร็จก่อนติดตั้งใหม่ / Finish /unsetup before running /setup again.');
  await guild.roles.fetch();
  for (const roleId of config.adminRoleIds) {
    if (roleId === guild.id || !guild.roles.cache.has(roleId)) throw new Error('ADMIN_ROLE_IDS มี role ที่ไม่ถูกต้อง หรือใช้ @everyone');
  }
  const me = await guild.members.fetchMe();
  const needed = [P.ManageChannels,P.ViewChannel,P.SendMessages,P.ReadMessageHistory,P.AttachFiles,P.EmbedLinks,P.ManageMessages];
  if (!me.permissions.has(needed)) throw new Error('บอทขาดสิทธิ์ Manage Channels, Manage Messages, View Channel, Send Messages, Read Message History, Attach Files หรือ Embed Links');
  await ensureApplicationEmojis(guild.client,store,config);
  const state = store.getSetting('shop') || {};
  const getOrCreate = async (key, options) => {
    const existing = state[key] ? await guild.channels.fetch(state[key]).catch(error => {
      if (error.code === 10003) return null;
      throw error;
    }) : null;
    if (existing) {
      if (existing.type !== options.type) throw new Error(`ชนิดห้อง ${key} ไม่ตรง กรุณาตรวจการตั้งค่า`);
      await existing.edit({ name:options.name, permissionOverwrites: options.permissionOverwrites, ...(options.parent ? { parent: options.parent } : {}) });
      return existing;
    }
    const channel = await guild.channels.create({ ...options, reason: 'Shop Ticket Components V2 setup' });
    state[key] = channel.id;
    store.setSetting('shop', state);
    return channel;
  };
  const shop = await getOrCreate('shopCategoryId', { name: 'โซนซื้อขาย | Shop', type: ChannelType.GuildCategory, permissionOverwrites: publicOverwrites(guild,config) });
  const orders = await getOrCreate('orderChannelId', { name: 'ticket', type: ChannelType.GuildText, parent: shop.id, permissionOverwrites: publicOverwrites(guild,config,true) });
  await getOrCreate('reviewChannelId', { name: 'review', type: ChannelType.GuildText, parent: shop.id, permissionOverwrites: publicOverwrites(guild,config) });
  await getOrCreate('ticketCategoryId', { name: 'ห้องส่วนตัว | Tickets', type: ChannelType.GuildCategory, permissionOverwrites: privateOverwrites(guild,config) });
  const admin = await getOrCreate('adminCategoryId', { name: 'แอดมิน | Admin', type: ChannelType.GuildCategory, permissionOverwrites: privateOverwrites(guild,config) });
  await getOrCreate('logChannelId', { name: 'log-สลิปและแชท', type: ChannelType.GuildText, parent: admin.id, permissionOverwrites: privateOverwrites(guild,config) });
  const panel = state.panelMessageId ? await orders.messages.fetch(state.panelMessageId).catch(error => {
    if (error.code === 10008) return null;
    throw error;
  }) : null;
  if (panel) await panel.edit(orderPanel(config, store));
  else {
    const sent = await orders.send(orderPanel(config, store));
    state.panelMessageId = sent.id;
  }
  store.setSetting('shop', state);
  return state;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const lock = await acquireProcessLock(config.dataDir);
  const store = new Store(config.dataDir);
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once('clientReady', async () => {
    try {
      const guild = await client.guilds.fetch(config.guildId);
      await registerCommands(guild);
      const state = await setupShop(guild,store,config);
      console.log(`ติดตั้งเสร็จ: https://discord.com/channels/${guild.id}/${state.orderChannelId}`);
    } catch (error) { console.error(error.message); process.exitCode = 1; }
    finally { client.destroy(); store.close(); lock.close(); }
  });
  await client.login(config.token).catch(error => { console.error(error.message); client.destroy(); store.close(); lock.close(); process.exitCode = 1; });
}
