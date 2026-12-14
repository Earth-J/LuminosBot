import { randomUUID, createHash } from 'node:crypto';
import { AttachmentBuilder, ChannelType, ContainerBuilder, FileBuilder, MessageFlags, TextDisplayBuilder, PermissionFlagsBits as P, escapeMarkdown } from 'discord.js';
import generatePayload from 'promptpay-qr';
import QRCode from 'qrcode';
import { archiveTicket } from './archive.js';
import { UserError, KeyedLock, parseAmount, parseQuantity, channelName, catalogTotal } from './domain.js';
import { isAdmin, privateOverwrites } from './permissions.js';
import { setupShop, unsetupShop } from './setup.js';
import { v2Notice, paymentModal, orderPanel, ticketPanel, closedDm, ratingPicker, reviewPanel, purchaseMethodsPanel, purchaseDurationModal, purchasePriceChangedPanel } from './ui.js';
import { getPaymentMethods, requirePaymentMethod, getPaymentConfig, savePaymentSettings, upsertCustomPaymentMethod, removePaymentMethod } from './payments.js';
import { getPurchasePlans, setPlanPrice, planRevision } from './purchase.js';
import { icon } from './emojis.js';

export const nonce = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const missingChannel = error => error.code === 10003;
const missingMessage = error => error.code === 10008;

class PurchasePriceChanged extends UserError {
  constructor(session) {
    super('The plan or price has changed. Refresh prices before ordering.');
    this.session = session;
  }
}

function isTicketPanel(message, ticket, botId) {
  if (message.author?.id !== botId) return false;
  const matches = components => (components || []).some(component => {
    const data = component.toJSON?.() || component;
    return ['ticket:payment','ticket:paid','ticket:close',`payment:choose:${ticket.id}`].includes(data.custom_id)
      || matches(data.components);
  });
  return matches(message.components);
}

export class TicketService {
  constructor({ client, config, store, archive = archiveTicket, inviteService = null, keyService = null, rewardService = null, featuresService = null }) {
    Object.assign(this, { client, config, store, archive, inviteService, keyService, rewardService, featuresService });
    this.locks = new KeyedLock();
    this.purchaseReplies = new Map();
    this.panelUpdates = new Map();
  }
  get paymentConfig() { return getPaymentConfig(this.config, this.store); }
  async runPanelUpdate(id, action) {
    const previous = this.panelUpdates.get(id) || Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    this.panelUpdates.set(id, pending);
    try { return await pending; }
    finally { if (this.panelUpdates.get(id) === pending) this.panelUpdates.delete(id); }
  }
  async respond(interaction, text) {
    if (interaction.deferred || interaction.replied) return interaction.editReply(v2Notice(text));
    return interaction.reply(v2Notice(text, { ephemeral: interaction.inGuild() }));
  }
  requireAdmin(interaction) {
    if (!isAdmin(interaction,this.config)) throw new UserError('ปุ่มนี้สำหรับแอดมินของร้านเท่านั้น / Only shop staff can use this control.');
  }
  requireTicket(interaction, { allowClosing = false } = {}) {
    if (interaction.guildId !== this.config.guildId) throw new UserError('ใช้ปุ่มนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this control in the shop server.');
    const ticket = this.store.getTicketByChannel(interaction.channelId);
    if (!ticket || ticket.status === 'closed') throw new UserError('ไม่พบ Ticket ที่เปิดอยู่ในห้องนี้ / No active ticket was found here.');
    if (!allowClosing && ['closing','archived'].includes(ticket.status)) throw new UserError('กำลังบันทึกและปิดห้อง กรุณารอให้เสร็จ / This ticket is being archived. Please wait.');
    return ticket;
  }
  async managePayments(interaction) {
    this.requireAdmin(interaction);
    const subcommand = interaction.options.getSubcommand();
    const value = name => interaction.options.getString(name);
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    if (subcommand === 'list') {
      const methods = getPaymentMethods(this.paymentConfig);
      const summary = methods.map(method => `**${escapeMarkdown(method.label.slice(0,50))}** · \`${method.id}\``).join('\n');
      const payload = v2Notice(`## ช่องทางรับเงิน / Payment Methods\n${summary || 'ยังไม่มีช่องทาง / No methods configured.'}`);
      if (methods.length) {
        const details = methods.map(method => `${method.label} (${method.id})\n${method.details}${method.url ? `\n${method.url}` : ''}`).join('\n\n');
        payload.files = [new AttachmentBuilder(Buffer.from(details,'utf8'),{name:'payment-methods.txt'})];
        payload.components[0].addFileComponents(new FileBuilder().setURL('attachment://payment-methods.txt'));
      }
      return interaction.editReply(payload);
    }
    return this.locks.run('setup', async () => {
      if (subcommand === 'refresh') {
        const result = await this.refreshPaymentDisplays();
        return this.respond(interaction,`อัปเดตจากข้อมูลที่บันทึกไว้ ${result.tickets} Ticket และ ${result.menus} เมนู / Refreshed saved payment settings.\n`
          + (result.failed ? `ยังไม่สำเร็จ ${result.failed} รายการ ตรวจสิทธิ์แล้วใช้ /payment refresh อีกครั้ง / Some displays failed. Check bot permissions and retry /payment refresh.`
            : 'อัปเดตครบแล้ว / All available displays refreshed.'));
      }
      let label;
      if (subcommand === 'bank') {
        savePaymentSettings(this.config,this.store,{bankName:value('bank'),bankAccount:value('account'),accountName:value('name')});
        label = 'Bank Transfer';
      } else if (subcommand === 'promptpay') {
        savePaymentSettings(this.config,this.store,{promptpayId:value('id'),...(value('name') !== null ? {promptpayAccountName:value('name')} : {})});
        label = 'PromptPay QR';
      } else if (subcommand === 'wallet') {
        savePaymentSettings(this.config,this.store,{trueMoneyPhone:value('phone'),...(value('name') !== null ? {trueMoneyAccountName:value('name')} : {})});
        label = 'TrueMoney Wallet';
      } else if (subcommand === 'paypal') {
        savePaymentSettings(this.config,this.store,{paypalUrl:value('url')});
        label = 'PayPal';
      } else if (subcommand === 'add' || subcommand === 'edit') {
        const method = {id:value(subcommand === 'add' ? 'id' : 'method')};
        if (subcommand === 'edit' && !(this.paymentConfig.customPaymentMethods || []).some(item => item.id === method.id)) {
          throw new UserError('เลือกช่องทางเพิ่มเติมที่มีอยู่ ใช้คำสั่ง bank / promptpay / wallet / paypal เพื่อแก้ช่องทางหลัก / Choose an existing custom method to edit.');
        }
        for (const key of ['label','details','url','description']) {
          if (value(key) !== null) method[key] = key === 'url' && value(key) === '-' ? '' : value(key);
        }
        if (subcommand === 'edit' && Object.keys(method).length === 1) throw new UserError('ระบุข้อมูลที่ต้องการแก้อย่างน้อยหนึ่งช่อง / Provide at least one field to edit.');
        label = upsertCustomPaymentMethod(this.config,this.store,method,{createOnly:subcommand === 'add'}).label;
      } else if (subcommand === 'remove') {
        label = removePaymentMethod(this.config,this.store,value('method')).label;
      } else throw new UserError('ไม่พบคำสั่ง / Unknown payment command.');
      const result = await this.refreshPaymentDisplays();
      return this.respond(interaction,`บันทึก ${escapeMarkdown(label)} แล้ว มีผลทันที / Payment settings saved and active immediately.\n`
        + `อัปเดต ${result.tickets} Ticket และ ${result.menus} เมนู / Updated tickets and menus.\n`
        + (result.failed ? `มี ${result.failed} รายการอัปเดตข้อความไม่สำเร็จ ตรวจสิทธิ์แล้วใช้ /payment refresh / Some displays failed. Check bot permissions and run /payment refresh.`
          : 'ข้อมูลยังอยู่หลังรีสตาร์ต / Settings persist after restart.'));
    });
  }
  async refreshPaymentDisplays() {
    const result = {tickets:0,menus:0,failed:0};
    for (const ticket of this.store.activeTickets()) {
      if (ticket.guild_id !== this.config.guildId || ticket.kind !== 'order' || ticket.status !== 'open' || ticket.paid_at) continue;
      try {
        await this.locks.run(`ticket:${ticket.id}`, async () => {
          const channel = await this.client.channels.fetch(ticket.channel_id);
          if (!channel) throw new Error('Ticket channel missing');
          if (await this.refreshPanel(ticket,channel,{unpaidOnly:true})) result.tickets++;
        });
      } catch (error) {
        result.failed++;
        console.error(`Payment display refresh failed for ticket ${ticket.id}:`,error.message);
      }
    }
    for (const [id,reply] of this.purchaseReplies) {
      const session = this.store.getPurchaseSession(id);
      if (!session || session.expires_at <= Date.now() || reply.expiresAt <= Date.now() || session.ticket_id || ['opening','completed'].includes(session.state)) {
        this.purchaseReplies.delete(id);
        continue;
      }
      try {
        await this.runPanelUpdate(`purchase:${id}`, async () => {
          const fresh = this.store.getPurchaseSession(id);
          if (this.purchaseReplies.get(id) !== reply || !fresh || fresh.ticket_id
            || fresh.expires_at <= Date.now() || ['opening','completed'].includes(fresh.state)) return;
          const payload = purchaseMethodsPanel(fresh,this.paymentConfig);
          payload.flags = MessageFlags.IsComponentsV2;
          await reply.editReply(payload);
          result.menus++;
        });
      } catch (error) {
        result.failed++;
        console.error(`Payment menu refresh failed for session ${id}:`,error.message);
      }
    }
    return result;
  }
  async onInteraction(interaction) {
    try {
      if (this.inviteService && (
        (interaction.isChatInputCommand?.() && ['invites', 'invite-leaderboard', 'invite-admin'].includes(interaction.commandName))
        || ((interaction.isButton?.() || interaction.isModalSubmit?.()) && interaction.customId.startsWith('invite:'))
      )) {
        return await this.inviteService.onInteraction(interaction);
      }
      if (this.rewardService && (
        (interaction.isChatInputCommand?.() && ['claim', 'reward'].includes(interaction.commandName))
        || (interaction.isButton?.() && interaction.customId.startsWith('reward:'))
      )) {
        return await this.rewardService.onInteraction(interaction);
      }
      if (this.keyService && interaction.isChatInputCommand?.() && interaction.commandName === 'key') {
        return await this.keyService.onInteraction(interaction);
      }
      if (this.featuresService && (
        (interaction.isChatInputCommand?.() && interaction.commandName === 'features')
        || (interaction.isStringSelectMenu?.() && interaction.customId.startsWith('features:'))
      )) {
        return await this.featuresService.onInteraction(interaction);
      }
      if (interaction.isAutocomplete?.()) {
        if (interaction.commandName === 'payment') {
          if (!isAdmin(interaction, this.config)) return await interaction.respond([]);
          const query = String(interaction.options.getFocused()).toLowerCase();
          const customOnly = interaction.options.getSubcommand() === 'edit';
          const methods = getPaymentMethods(this.paymentConfig)
            .filter(method => (!customOnly || !['bank','promptpay','wallet','paypal'].includes(method.id))
              && `${method.id} ${method.label}`.toLowerCase().includes(query));
          return await interaction.respond(methods.slice(0,25).map(method => ({name:`${method.label} (${method.id})`.slice(0,100),value:method.id})));
        }
        if (interaction.commandName !== 'setprice' || !isAdmin(interaction, this.config)) return await interaction.respond([]);
        const focused = interaction.options.getFocused(true);
        if (focused.name !== 'plan') return await interaction.respond([]);
        const query = String(focused.value).toLowerCase();
        const choices = getPurchasePlans(this.config, this.store)
          .filter(plan => `${plan.id} ${plan.label}`.toLowerCase().includes(query)).slice(0, 25)
          .map(plan => ({ name: `${plan.label} (${plan.id})`.slice(0, 100), value: plan.id }));
        return await interaction.respond(choices);
      }
      if (interaction.isChatInputCommand() && interaction.commandName === 'payment') return await this.managePayments(interaction);
      if (interaction.isChatInputCommand() && interaction.commandName === 'setprice') {
        this.requireAdmin(interaction);
        const planId = interaction.options.getString('plan', true);
        const amount = interaction.options.getString('price', true);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return await this.locks.run('setup', async () => {
          const plan = setPlanPrice(this.config, this.store, planId, amount);
          if (!plan) throw new UserError('ไม่พบแพ็กเกจ กรุณาเลือกจากรายการ / Choose a valid license plan.');
          let displayed = false;
          try { displayed = await this.refreshShopPanel(); }
          catch (error) {
            console.error('Price saved but shop panel refresh failed:', error.message);
            return this.respond(interaction, `บันทึกราคา ${plan.label}: ${(plan.price_satang / 100).toFixed(2)} THB แล้ว แต่แก้ข้อความหน้าร้านไม่สำเร็จ ตรวจสิทธิ์บอตแล้วรัน /setup / Price saved and active for new purchases. Run /setup to refresh the shop display.`);
          }
          return this.respond(interaction, `บันทึกราคา ${plan.label}: ${(plan.price_satang / 100).toFixed(2)} THB แล้ว ${displayed ? 'หน้าร้านอัปเดตทันที / Shop prices updated live.' : 'มีผลทันที ติดตั้งหน้าร้านด้วย /setup / Active immediately. Run /setup to display shop prices.'}`);
        });
      }
      if (interaction.isChatInputCommand() && interaction.commandName === 'setup') {
        this.requireAdmin(interaction);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await this.locks.run('setup', async () => {
          const state = await setupShop(interaction.guild,this.store,this.config);
          await this.respond(interaction,`ติดตั้งหน้าร้านแล้ว / Shop is ready: <#${state.orderChannelId}>`);
        });
        return;
      }
      if (interaction.isChatInputCommand() && interaction.commandName === 'unsetup') {
        this.requireAdmin(interaction);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await this.locks.run('setup', async () => {
          const result = await unsetupShop(interaction.guild, this.store);
          await this.respond(interaction, `ลบหน้าร้านและห้องที่ติดตั้งไว้แล้ว ${result.deleted.length} รายการ / Shop setup removed (${result.deleted.length} resources).`);
        });
        return;
      }

      if (interaction.isButton() && interaction.customId.startsWith('shop:')) {
        const shop = this.store.getSetting('shop');
        if (shop?.uninstalling || interaction.guildId !== this.config.guildId || interaction.channelId !== shop?.orderChannelId || interaction.message.id !== shop?.panelMessageId) {
          throw new UserError('ปุ่มหน้าร้านนี้หมดอายุ กรุณาใช้ข้อความหน้าร้านล่าสุด / Use the latest shop panel.');
        }
        if (interaction.customId === 'shop:order') return await this.startPurchase(interaction);
        if (interaction.customId === 'shop:support') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          return await this.open(interaction,{ kind: 'support', product: 'สอบถาม / แจ้งปัญหา', quantity: 1 });
        }
      }
      if (interaction.isButton() && interaction.customId.startsWith('purchase:method:')) return await this.choosePurchaseMethod(interaction);
      if (interaction.isButton() && interaction.customId.startsWith('purchase:refresh:')) return await this.choosePurchaseMethod(interaction, { refresh: true });
      if (interaction.isButton() && interaction.customId.startsWith('purchase:methods:')) return await this.refreshPurchaseMethods(interaction);
      if (interaction.isModalSubmit() && interaction.customId.startsWith('purchase:duration:')) return await this.finishPurchase(interaction);
      if (interaction.isModalSubmit() && interaction.customId === 'shop:order-modal') {
        if (interaction.guildId !== this.config.guildId || interaction.channelId !== this.store.getSetting('shop')?.orderChannelId) throw new UserError('กรุณาเปิดฟอร์มจากหน้าร้าน / Open the order form from the shop panel.');
        const product = interaction.fields.getTextInputValue('product').trim();
        if (!product || product.length > 200) throw new UserError('กรอกชื่อสินค้า 1–200 ตัวอักษร / Product names must contain 1–200 characters.');
        const quantity = parseQuantity(interaction.fields.getTextInputValue('quantity'));
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return await this.open(interaction,{ kind: 'order',product,quantity });
      }
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith('payment:choose:')) return await this.selectPayment(interaction);
      if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('ticket:')) {
        this.requireAdmin(interaction);
        const ticket = this.requireTicket(interaction,{ allowClosing: interaction.customId === 'ticket:close' });
        if (interaction.customId === 'ticket:payment' && ticket.amount_satang === null) return await interaction.showModal(paymentModal(ticket));
        const amount = interaction.customId === 'ticket:payment-modal' ? parseAmount(interaction.fields.getTextInputValue('amount')) : null;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return await this.locks.run(`ticket:${ticket.id}`,async () => {
          const fresh = this.requireTicket(interaction,{ allowClosing: interaction.customId === 'ticket:close' });
          if (interaction.customId === 'ticket:close') {
            await this.respond(interaction,`${icon(this.config,'close')} กำลังเก็บแชทและสลิป จากนั้นจะปิดห้องอัตโนมัติ\nSaving your chat and attachments before closing this ticket.`);
            return await this.closeTicket(fresh,interaction.channel,interaction.user.id);
          }
          if (['ticket:payment','ticket:payment-modal'].includes(interaction.customId)) {
            await this.sendPayment(fresh,interaction.channel,amount);
            return await this.respond(interaction,'อัปเดตยอดและช่องทางแล้ว / Payment updated.');
          }
          if (interaction.customId === 'ticket:paid') {
            if (!fresh.amount_satang) throw new UserError('รายการนี้ยังไม่มียอดเงิน กรุณาตั้งราคาด้วย /setprice แล้วเปิดคำสั่งซื้อใหม่ / Set a plan price with /setprice and create a new order.');
            const updated = this.store.updateTicket(fresh.id,{ status:'paid',paid_at:fresh.paid_at || new Date().toISOString() });
            const paidName = channelName({ username:interaction.channel.name.replace(/^(?:order|paid)-/,''),id:fresh.user_id },'paid');
            if (interaction.channel.name !== paidName) await interaction.channel.setName(paidName);
            await this.refreshPanel(updated,interaction.channel);
            return await this.respond(interaction,`${icon(this.config,'paid')} ยืนยันรับเงินแล้ว รอส่งสินค้า / Payment confirmed. Awaiting delivery.`);
          }
          throw new UserError('ปุ่มนี้หมดอายุ / This control has expired.');
        });
      }
      if ((interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('review:')) return await this.review(interaction);
    } catch (error) {
      if (!(error instanceof UserError)) console.error('Interaction failed:',error);
      if (error instanceof PurchasePriceChanged) {
        const payload = purchasePriceChangedPanel(error.session, this.config, this.store);
        if (interaction.deferred || interaction.replied) payload.flags = MessageFlags.IsComponentsV2;
        await (interaction.deferred || interaction.replied ? interaction.editReply(payload) : interaction.reply(payload))
          .catch(replyError => console.error('Cannot refresh prices:', replyError.message));
        return;
      }
      if (interaction.isAutocomplete?.()) {
        if (!interaction.responded) await interaction.respond([]).catch(replyError => console.error('Cannot autocomplete:',replyError.message));
        return;
      }
      const text = error instanceof UserError ? error.message : 'ดำเนินการไม่สำเร็จ กรุณาลองอีกครั้ง ห้องจะยังอยู่จนกว่าจะเก็บบันทึกครบ\nThe action failed. Please retry. Tickets stay open until the archive is complete.';
      await this.respond(interaction,text).catch(replyError => console.error('Cannot reply:',replyError.message));
    }
  }
  async startPurchase(interaction) {
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    const requireShop = () => {
      const shop = this.store.getSetting('shop');
      if (!shop || shop.uninstalling) throw new UserError('หน้าร้านปิดอยู่ กรุณารอแอดมินติดตั้งด้วย /setup / The shop is unavailable. Wait for staff to run /setup.');
    };
    requireShop();
    let existing = this.store.getActiveTicket(interaction.guildId,interaction.user.id);
    if (existing?.channel_id) {
      const channel = await interaction.guild.channels.fetch(existing.channel_id).catch(error=>{
        if (missingChannel(error)) return null;
        throw error;
      });
      if (channel) {
        if (existing.license_id && existing.status==='open' && (!existing.control_message_id || !existing.payment_message_id)) {
          await this.locks.run(`ticket:${existing.id}`,async () => {
            const fresh = this.store.getTicket(existing.id);
            await this.refreshPanel(fresh,channel);
          });
        }
        return this.respond(interaction,`คุณมีห้องอยู่แล้ว / Your existing ticket: <#${existing.channel_id}>`);
      }
      this.store.updateTicket(existing.id,{status:'closed',closed_at:new Date().toISOString(),dm_error:'Channel manually deleted before archive'});
      existing = null;
    }
    if (existing) throw new UserError('กำลังสร้างห้องของคุณ กรุณารอสักครู่ / Your ticket is being created. Please wait.');
    if (!getPaymentMethods(this.paymentConfig).length) throw new UserError('ร้านยังไม่ได้ตั้งช่องทางชำระเงิน ให้แอดมินใช้ /payment / No payment methods are configured. Ask staff to use /payment.');
    requireShop();
    this.store.cleanPurchaseSessions();
    const session = this.store.createPurchaseSession({id:randomUUID(),guild_id:interaction.guildId,user_id:interaction.user.id,
      channel_id:interaction.channelId,product:this.config.purchaseProductName || this.config.shopName,expires_at:Date.now()+15*60*1000});
    await this.showPurchaseMethods(interaction, session);
  }
  async showPurchaseMethods(interaction, session) {
    for (const [id,reply] of this.purchaseReplies) if (reply.expiresAt <= Date.now()) this.purchaseReplies.delete(id);
    return this.runPanelUpdate(`purchase:${session.id}`, async () => {
      let sent, revision;
      do {
        const config = this.paymentConfig;
        revision = JSON.stringify(getPaymentMethods(config));
        const payload = purchaseMethodsPanel(session, config);
        payload.flags = MessageFlags.IsComponentsV2;
        sent = await interaction.editReply(payload);
      } while (revision !== JSON.stringify(getPaymentMethods(this.paymentConfig)));
      if (!sent?.id) throw new Error('Discord did not return the purchase message ID');
      const fresh = this.store.getPurchaseSession(session.id);
      if (!fresh || fresh.expires_at <= Date.now()) throw new UserError('รายการนี้หมดอายุ กรุณากด Buy Product ใหม่ / This purchase session has expired. Click Buy Product again.');
      this.store.updatePurchaseSession(session.id,{message_id:sent.id});
      this.purchaseReplies.set(session.id,{expiresAt:session.expires_at, editReply:next => interaction.editReply(next)});
    });
  }
  async refreshPurchaseMethods(interaction) {
    const session = this.requirePurchaseSession(interaction, interaction.customId.slice('purchase:methods:'.length));
    if (['opening','completed'].includes(session.state)) throw new UserError('รายการนี้สร้างห้องแล้ว / This purchase has already opened a ticket.');
    if (session.message_id !== interaction.message.id) throw new UserError('เมนูนี้หมดอายุ / Use the latest payment menu.');
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    await this.showPurchaseMethods(interaction, session);
  }
  requirePurchaseSession(interaction,id) {
    if (this.store.getSetting('shop')?.uninstalling) throw new UserError('กำลังลบหน้าร้าน รายการนี้หมดอายุ / The shop is being removed. This purchase has expired.');
    const session = this.store.getPurchaseSession(id);
    if (!session || session.expires_at <= Date.now()) throw new UserError('รายการนี้หมดอายุ กรุณากด Buy Product ใหม่ / This purchase session has expired. Click Buy Product again.');
    if (interaction.guildId !== this.config.guildId || session.guild_id !== interaction.guildId || session.channel_id !== interaction.channelId || session.user_id !== interaction.user.id) {
      throw new UserError('รายการนี้ไม่ใช่ของคุณ / This purchase session belongs to another customer.');
    }
    return session;
  }
  async choosePurchaseMethod(interaction, { refresh = false } = {}) {
    const [, , id, methodId] = interaction.customId.split(':');
    const session = this.requirePurchaseSession(interaction,id);
    if (refresh) {
      if (session.method_id !== methodId) throw new UserError('ช่องทางที่เลือกเปลี่ยนไป กรุณากดเลือกใหม่ / Your payment selection has changed. Please choose again.');
    } else if (session.message_id !== interaction.message.id) throw new UserError('ปุ่มนี้หมดอายุ กรุณากด Buy Product ใหม่ / This purchase message has expired.');
    if (['opening','completed'].includes(session.state)) throw new UserError('รายการนี้กำลังสร้างห้องหรือสร้างห้องแล้ว / This purchase is already opening or completed.');
    const method = requirePaymentMethod(this.paymentConfig,methodId);
    const plans = getPurchasePlans(this.config, this.store).filter(plan => Number.isSafeInteger(plan.price_satang) && plan.price_satang > 0);
    if (!plans.length) throw new UserError('ร้านยังไม่ได้ตั้งราคา ให้แอดมินใช้ /setprice ก่อน / Ask staff to configure prices with /setprice.');
    const updated = this.store.updatePurchaseSession(id,{method_id:method.id,state:'license',plans_json:JSON.stringify(plans)});
    return interaction.showModal(purchaseDurationModal(updated,method,{...this.config,purchasePlans:plans}));
  }
  async finishPurchase(interaction) {
    const [, , id, methodId, revision] = interaction.customId.split(':');
    const session = this.requirePurchaseSession(interaction,id);
    if (!['license','opening','completed'].includes(session.state) || session.method_id !== methodId) throw new UserError('ช่องทางที่เลือกเปลี่ยนไป กรุณากดเลือกใหม่ / Your payment selection has changed. Please choose again.');
    if (!session.ticket_id && revision !== planRevision(session.plans_json)) throw new PurchasePriceChanged(session);
    const values = interaction.fields.getStringSelectValues('duration');
    if (values.length !== 1) throw new UserError('เลือกหนึ่งระยะเวลา / Choose exactly one license duration.');
    const plan = getPurchasePlans(this.config, this.store).find(item=>item.id===values[0]);
    if (!plan) throw new UserError('แพ็กเกจนี้ปิดให้บริการแล้ว / This license plan is no longer available.');
    const shownPlan = session.plans_json ? JSON.parse(session.plans_json).find(item=>item.id===plan.id) : null;
    if (!session.ticket_id && (!shownPlan || ['price_satang','days','label'].some(key=>shownPlan[key] !== plan[key]))) {
      throw new PurchasePriceChanged(session);
    }
    if (!session.ticket_id) requirePaymentMethod(this.paymentConfig,methodId);
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    if (session.ticket_id) {
      const ticket = this.store.getTicket(session.ticket_id);
      if (!ticket || ticket.status === 'closed') return this.respond(interaction,'รายการนี้เสร็จแล้ว กรุณากด Buy Product เพื่อเริ่มใหม่ / This purchase is completed. Click Buy Product to start a new order.');
      if (ticket.channel_id) {
        return this.locks.run(`ticket:${ticket.id}`,async () => {
          const fresh = this.store.getTicket(ticket.id);
          if (fresh.status === 'open' && (!fresh.control_message_id || !fresh.payment_message_id)) {
            const channel = await interaction.guild.channels.fetch(fresh.channel_id);
            await this.refreshPanel(fresh,channel);
          }
          this.store.updatePurchaseSession(id,{state:'completed'});
          return this.respond(interaction,`เปิดห้องส่วนตัวแล้ว / Your private ticket is ready: <#${fresh.channel_id}>`);
        });
      }
      return this.respond(interaction,'กำลังสร้างห้อง กรุณารอสักครู่ / Your ticket is being created. Please wait.');
    }
    if (!Number.isSafeInteger(plan.price_satang) || plan.price_satang <= 0) throw new UserError('แพ็กเกจนี้ยังไม่มีราคา ให้แอดมินตั้งด้วย /setprice / Ask staff to set this plan price with /setprice.');
    this.store.updatePurchaseSession(id,{plan_id:plan.id});
    return this.open(interaction,{kind:'order',product:session.product,quantity:1,payment_method:methodId,
      license_id:plan.id,license_label:plan.label,license_days:plan.days,amount_satang:plan.price_satang,purchase_session_id:id});
  }
  async open(interaction, details) {
    return this.locks.run(`open:${interaction.user.id}`,async () => {
      const state = this.store.getSetting('shop');
      if (!state || state.uninstalling || !state.ticketCategoryId) throw new UserError('แอดมินต้องติดตั้งร้านด้วย /setup ก่อน / Shop staff must run /setup first.');
      const existing = this.store.getActiveTicket(interaction.guildId,interaction.user.id);
      if (existing) {
        if (!existing.channel_id) throw new UserError('กำลังสร้างห้องของคุณ กรุณารอสักครู่ / Your ticket is being created. Please wait.');
        const channel = await interaction.guild.channels.fetch(existing.channel_id).catch(error => {
          if (missingChannel(error)) return null;
          throw error;
        });
        if (channel) {
          if (!existing.control_message_id && ['open','paid'].includes(existing.status)) await this.refreshPanel(existing,channel);
          if (details.purchase_session_id) this.store.updatePurchaseSession(details.purchase_session_id,{ticket_id:existing.id,state:'completed'});
          return this.respond(interaction,`คุณมีห้องอยู่แล้ว / Your existing ticket: <#${channel.id}>`);
        }
        // A manually deleted room cannot be recovered; retain its record, then release the slot.
        this.store.updateTicket(existing.id,{ status:'closed',closed_at:new Date().toISOString(),dm_error:'Channel manually deleted before archive' });
      }
      if (details.purchase_session_id) {
        const current = getPurchasePlans(this.config, this.store).find(plan => plan.id === details.license_id);
        if (!current || current.price_satang !== details.amount_satang || current.label !== details.license_label || current.days !== details.license_days) {
          throw new PurchasePriceChanged(this.store.getPurchaseSession(details.purchase_session_id));
        }
        requirePaymentMethod(this.paymentConfig, details.payment_method);
      }
      const ticket = this.store.createTicket({ id:randomUUID(),guild_id:interaction.guildId,user_id:interaction.user.id,
        ...details, amount_satang:Object.hasOwn(details,'amount_satang') ? details.amount_satang : details.kind === 'order' ? catalogTotal(details.product,details.quantity,this.config.catalog) : null, created_at:new Date().toISOString() });
      let channel;
      try {
        channel = await interaction.guild.channels.create({ name:channelName(interaction.user),type:ChannelType.GuildText,
          parent:state.ticketCategoryId,topic:`shop-ticket:${ticket.id}`,permissionOverwrites:privateOverwrites(interaction.guild,this.config,interaction.user.id),reason:`Private shop ticket ${ticket.id}` });
      } catch (error) {
        // A lost HTTP response may still create a channel; reconcile before releasing the reservation.
        const channels = await interaction.guild.channels.fetch();
        channel = channels.find(item => item?.topic === `shop-ticket:${ticket.id}`);
        if (!channel) {
          this.store.updateTicket(ticket.id,{ status:'closed',closed_at:new Date().toISOString() });
          throw error;
        }
      }
      const updated = this.store.updateTicket(ticket.id,{ channel_id:channel.id });
      await this.refreshPanel(updated,channel);
      if (details.purchase_session_id) {
        this.store.updatePurchaseSession(details.purchase_session_id,{state:'completed'});
      }
      return this.respond(interaction,`เปิดห้องส่วนตัวแล้ว / Your private ticket is ready: <#${channel.id}>`);
    });
  }
  async refreshPanel(ticket,channel, { unpaidOnly = false } = {}) {
    return this.runPanelUpdate(ticket.id, () => {
      const fresh = this.store.getTicket(ticket.id) || ticket;
      if (unpaidOnly && (fresh.kind !== 'order' || fresh.status !== 'open' || fresh.paid_at)) return null;
      return this.updatePanel(fresh, channel);
    });
  }
  async updatePanel(ticket,channel) {
    const oldIds = [...new Set([ticket.control_message_id,ticket.payment_message_id].filter(Boolean))];
    let message;
    for (const id of oldIds) {
      message = await channel.messages.fetch(id).catch(error => {
        if (missingMessage(error)) return null;
        throw error;
      });
      if (message) break;
    }
    if (!message) {
      // Reuse an accepted card when a previous send lost its acknowledgement.
      const recent = await channel.messages.fetch({limit:100});
      message = recent.find(item => isTicketPanel(item,ticket,this.client.user.id));
    }
    const payload = await this.panelPayload(ticket);
    if (message) await message.edit({...payload,attachments:[],files:payload.files || []});
    else message = await channel.send({...payload,nonce:nonce(`ticket-panel:${ticket.id}`),enforceNonce:true});
    const updated = this.store.updateTicket(ticket.id,{
      control_message_id:message.id,payment_message_id:ticket.kind === 'order' ? message.id : null,
    });
    for (const id of oldIds.filter(id => id !== message.id)) {
      const obsolete = await channel.messages.fetch(id).catch(error => {
        if (missingMessage(error)) return null;
        throw error;
      });
      if (obsolete && isTicketPanel(obsolete,ticket,this.client.user.id)) await obsolete.delete().catch(error => {
        if (!missingMessage(error)) throw error;
      });
    }
    return updated;
  }
  async panelPayload(ticket) {
    const config = this.paymentConfig;
    const method = getPaymentMethods(config).find(item=>item.id===ticket.payment_method);
    if (ticket.kind === 'order' && ticket.status === 'open' && !ticket.paid_at && method) return this.paymentDetails(ticket,method);
    return ticketPanel(ticket,config);
  }
  async removeDuplicatePanels(ticket,channel) {
    const key = `compact-panel:${ticket.id}`;
    if (this.store.getSetting(key)) return;
    let before;
    do {
      const messages = await channel.messages.fetch({limit:100,...(before ? {before} : {})});
      for (const message of messages.values()) {
        if (message.id !== ticket.control_message_id && isTicketPanel(message,ticket,this.client.user.id)) {
          await message.delete().catch(error => { if (!missingMessage(error)) throw error; });
        }
      }
      const last = messages.last()?.id;
      if (messages.size < 100 || !last || last === before) break;
      before = last;
    } while (true);
    this.store.setSetting(key,true);
  }
  async sendPayment(ticket,channel,amount) {
    if (!getPaymentMethods(this.paymentConfig).length) throw new UserError('กรุณาตั้งช่องทางชำระเงินด้วย /payment ก่อน / Configure a payment method with /payment first.');
    if (amount !== null && ticket.paid_at && ticket.amount_satang !== amount) throw new UserError('ดีลนี้ยืนยันรับเงินแล้ว จึงเปลี่ยนยอดชำระจากฟอร์มเดิมไม่ได้ / A confirmed payment amount cannot be changed.');
    if (amount !== null) ticket = this.store.updateTicket(ticket.id,{ amount_satang:amount });
    return this.refreshPanel(ticket,channel);
  }
  async paymentDetails(ticket,method) {
    const config = this.paymentConfig;
    const showQr = method.type === 'promptpay' && ticket.kind === 'order' && ticket.status === 'open'
      && !ticket.paid_at && Number.isSafeInteger(ticket.amount_satang) && ticket.amount_satang > 0;
    const options = ticketPanel(ticket,config,showQr ? 'qr.png' : undefined,method);
    if (showQr) {
      const payload = generatePayload(config.promptpayId,{ amount:ticket.amount_satang / 100 });
      const qr = await QRCode.toBuffer(payload,{ type:'png',width:720,margin:3,errorCorrectionLevel:'M' });
      options.files = [new AttachmentBuilder(qr,{ name:'qr.png' })];
    }
    return options;
  }
  async selectPayment(interaction) {
    const ticket = this.requireTicket(interaction);
    if (interaction.user.id !== ticket.user_id && !isAdmin(interaction,this.config)) throw new UserError('เฉพาะเจ้าของ Ticket หรือแอดมินเท่านั้น / Only the ticket owner or shop staff can choose a payment method.');
    const id = interaction.customId.slice('payment:choose:'.length);
    if (id !== ticket.id || interaction.message.id !== ticket.payment_message_id) throw new UserError('เมนูนี้หมดอายุ กรุณาใช้ Ticket card ล่าสุด / Use the latest Ticket card.');
    if (interaction.values.length !== 1) throw new UserError('เลือกหนึ่งช่องทางชำระเงิน / Choose exactly one payment method.');
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    return this.locks.run(`ticket:${ticket.id}`,() => this.runPanelUpdate(ticket.id, async () => {
      let fresh = this.requireTicket(interaction);
      if (interaction.message.id !== fresh.payment_message_id) throw new UserError('เมนูนี้หมดอายุ / This payment menu has expired.');
      if (fresh.paid_at) throw new UserError('ดีลนี้ยืนยันรับเงินแล้ว / This ticket has already been marked as paid.');
      const method = requirePaymentMethod(this.paymentConfig,interaction.values[0]);
      const options = await this.paymentDetails({...fresh,payment_method:method.id},method);
      // Switching away from QR must remove its attachment from the shared card.
      await interaction.message.edit({...options,attachments:[],files:options.files || []});
      this.store.updateTicket(fresh.id,{payment_method:method.id});
      return this.respond(interaction,`เลือกแล้ว / Selected: **${method.label}**`);
    }));
  }
  async logChannel() {
    const id = this.store.getSetting('shop')?.logChannelId;
    const channel = id ? await this.client.channels.fetch(id) : null;
    if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) throw new Error('Private log channel not available');
    return channel;
  }
  async closeTicket(ticket,channel,adminId) {
    const log = await this.logChannel();
    if (!['closing','archived'].includes(ticket.status)) {
      ticket = this.store.updateTicket(ticket.id,{ status:'closing',close_previous_status:ticket.status,closing_by:adminId });
    }
    // Freeze ordinary writers throughout snapshot/retries; Administrator inherently bypasses overwrites.
    if (channel) {
      const overwrites = privateOverwrites(channel.guild,this.config,ticket.user_id).map(overwrite => overwrite.id === this.client.user.id ? overwrite : {
        ...overwrite,allow:overwrite.allow?.filter(bit => ![P.SendMessages,P.AttachFiles,P.SendMessagesInThreads,P.CreatePublicThreads,P.CreatePrivateThreads].includes(bit)),
        deny:[...(overwrite.deny || []),P.SendMessages,P.AttachFiles,P.SendMessagesInThreads,P.CreatePublicThreads,P.CreatePrivateThreads],
      });
      await channel.permissionOverwrites.set(overwrites,'Archive in progress');
    }
    if (!channel && ticket.status !== 'archived') throw new Error('Ticket channel disappeared before archival');
    const archive = await this.archive({ channel,ticket,store:this.store,config:this.config,logChannel:log });
    ticket = this.store.updateTicket(ticket.id,{ status:'archived' });
    if (!ticket.dm_sent) {
      try {
        const user = await this.client.users.fetch(ticket.user_id);
        const dm = await user.createDM();
        const done = new Set(this.store.getDmUploads(ticket.id).map(row => row.key));
        for (const file of archive.files) {
          if (done.has(file.name)) continue;
          const sent = await dm.send({
            flags:MessageFlags.IsComponentsV2,allowedMentions:{parse:[]},
            components:[new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`${icon(this.config,'archive')} ประวัติแชทและไฟล์แนบของคุณ / Your chat history and attachments`))
              .addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`))],
            files:[new AttachmentBuilder(file.attachment,{name:file.name})],nonce:nonce(`dm:${ticket.id}:${file.name}`),enforceNonce:true,
          });
          this.store.recordDmUpload(ticket.id,file.name,sent.id);
        }
        await dm.send({ ...closedDm(ticket,this.config),nonce:nonce(`dm-card:${ticket.id}`),enforceNonce:true });
        ticket = this.store.updateTicket(ticket.id,{ dm_sent:1,dm_error:null });
      } catch (error) {
        this.store.updateTicket(ticket.id,{ dm_error:String(error.code || error.message).slice(0,300) });
        // Delivery failure is visible to the shop, while the complete archive stays in the log.
        await log.send(v2Notice(`${icon(this.config,'warning')} ส่ง DM ให้ <@${ticket.user_id}> ไม่สำเร็จ · Ticket \`${ticket.id}\`\nประวัติและสลิปเก็บในห้องบันทึกครบแล้ว\nDM delivery failed. The full archive is saved in this log.`));
      }
    }
    if (channel) await channel.delete(`Ticket ${ticket.id}: archive saved`);
    this.store.updateTicket(ticket.id,{ status:'closed',closed_at:new Date().toISOString() });
  }
  async review(interaction) {
    const [,action,id] = interaction.customId.split(':');
    const ticket = this.store.getTicket(id);
    if (!ticket || ticket.user_id !== interaction.user.id) throw new UserError('เฉพาะเจ้าของ Ticket เท่านั้นที่ให้คะแนนได้ / Only the ticket owner can leave a rating.');
    if (ticket.status !== 'closed' || ticket.kind !== 'order' || !ticket.paid_at) throw new UserError('ให้คะแนนได้หลังแอดมินยืนยันรับเงินและปิดดีลเรียบร้อยแล้ว / Ratings are available after payment confirmation and ticket closure.');
    if (ticket.review_message_id) throw new UserError('คุณให้คะแนนดีลนี้ไปแล้ว ขอบคุณสำหรับรีวิวครับ / You have already rated this order. Thank you.');
    if (action === 'open' && interaction.isButton()) return interaction.reply(ratingPicker(ticket,this.config));
    if (action !== 'stars' || !interaction.isStringSelectMenu()) throw new UserError('ปุ่มรีวิวนี้หมดอายุ / This rating control has expired.');
    const rating = Number(interaction.values[0]);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new UserError('คะแนนต้องอยู่ระหว่าง 1–5 ดาว / Choose a rating from 1 to 5.');
    await interaction.deferReply({ flags:interaction.inGuild() ? MessageFlags.Ephemeral : undefined });
    return this.locks.run(`review:${ticket.id}`,async () => {
      let fresh = this.store.getTicket(ticket.id);
      if (fresh.review_message_id) throw new UserError('คุณให้คะแนนดีลนี้ไปแล้ว / You have already rated this order.');
      if (fresh.review_rating && fresh.review_rating !== rating) throw new UserError('คะแนนถูกบันทึกแล้ว กรุณาเลือกคะแนนเดิมเพื่อส่งซ้ำหากครั้งก่อนล้มเหลว / Your rating is saved. Select the same rating to retry delivery.');
      const retry = Boolean(fresh.review_rating);
      fresh = this.store.updateTicket(ticket.id,{ review_rating:rating });
      const channel = await this.client.channels.fetch(this.store.getSetting('shop')?.reviewChannelId);
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) throw new Error('Review channel unavailable');
      // Recover an accepted post whose acknowledgement was lost, including after a restart.
      const marker = `รีวิวดีล ${ticket.id}`;
      const posted = retry ? await this.findPostedReview(channel,marker) : null;
      const payload = reviewPanel(fresh,rating,this.config);
      payload.components[0].addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${marker}`));
      const sent = posted || await channel.send({ ...payload,nonce:nonce(`review:${ticket.id}`),enforceNonce:true });
      this.store.updateTicket(ticket.id,{ review_message_id:sent.id });
      await this.respond(interaction,`ขอบคุณสำหรับคะแนน ${rating}/5 ดาว รีวิวของคุณลงห้องเครดิตแล้ว\nThank you for rating us ${rating}/5. Your review has been published.`);
    });
  }
  async findPostedReview(channel,marker) {
    let before;
    // Scan recent review messages after ambiguous delivery, rather than posting a second rating.
    for (let page = 0; page < 10; page++) {
      const messages = await channel.messages.fetch({limit:100,...(before ? {before} : {})});
      const found = messages.find(message => message.author.id === this.client.user.id && JSON.stringify(message.components).includes(marker));
      if (found) return found;
      if (messages.size < 100) return null;
      before = messages.last().id;
    }
    throw new Error('Cannot prove prior review absent within recent history; manual log check required');
  }
  async recover() {
    const guild = await this.client.guilds.fetch(this.config.guildId);
    const channels = await guild.channels.fetch();
    for (const ticket of this.store.pendingCreates()) {
      try {
        const channel = channels.find(item => item?.topic === `shop-ticket:${ticket.id}`);
        if (channel) {
          const updated = this.store.updateTicket(ticket.id,{channel_id:channel.id});
          await this.refreshPanel(updated,channel);
        } else this.store.updateTicket(ticket.id,{status:'closed',closed_at:new Date().toISOString()});
      } catch (error) { console.error(`Recover open ticket ${ticket.id} failed; will retry its panel:`,error.message); }
    }
    for (const ticket of this.store.pendingClosures()) {
      try {
        const channel = channels.get(ticket.channel_id) || null;
        await this.locks.run(`ticket:${ticket.id}`,() => this.closeTicket(ticket,channel,ticket.closing_by));
      } catch (error) {
        console.error(`Recovery ${ticket.id} failed:`,error);
        const log = await this.logChannel().catch(() => null);
        if (log) await log.send(v2Notice(`${icon(this.config,'warning')} ปิด Ticket \`${ticket.id}\` ยังไม่สำเร็จ\nห้อง <#${ticket.channel_id}> ยังคงล็อกอยู่ กด Save & Close อีกครั้งหลังแก้สาเหตุ\nClosure is incomplete. Fix the error and retry Save & Close.`)).catch(() => {});
      }
    }
  }
  async refreshShopPanel() {
    const shop = this.store.getSetting('shop');
    if (!shop?.panelMessageId || !shop.orderChannelId || shop.uninstalling) return false;
    const channel = await this.client.channels.fetch(shop.orderChannelId);
    if (!channel) throw new Error('Shop channel is missing');
    const message = await channel.messages.fetch(shop.panelMessageId);
    await message.edit(orderPanel(this.config, this.store));
    return true;
  }
  async refreshActivePanels() {
    try { await this.locks.run('setup', () => this.refreshShopPanel()); }
    catch (error) { console.error('Refresh shop panel failed; run /setup:',error.message); }
    for (const ticket of this.store.activeTickets()) {
      try {
        await this.locks.run(`ticket:${ticket.id}`,async () => {
          const fresh = this.store.getTicket(ticket.id);
          if (!['open','paid'].includes(fresh.status)) return;
          const channel = await this.client.channels.fetch(fresh.channel_id);
          if (!channel) return;
          const updated = await this.refreshPanel(fresh,channel);
          await this.removeDuplicatePanels(updated,channel);
        });
      } catch (error) { console.error(`Refresh ticket ${ticket.id} failed:`,error.message); }
    }
  }
}
