import { MessageFlags } from 'discord.js';
import { UserError } from './domain.js';
import { isAdmin } from './permissions.js';
import { v2Notice } from './ui.js';
import {
  FEATURES_SELECT_EPHEMERAL_ID,
  featuresPanel,
  featuresUpdatePayload,
  normalizeFeatureLang,
} from './features-ui.js';

const missingChannel = (error) => error?.code === 10003;
const missingMessage = (error) => error?.code === 10008;

export class FeaturesService {
  constructor({ client, config, store }) {
    this.client = client;
    this.config = config;
    this.store = store;
  }

  requireAdmin(interaction) {
    if (!isAdmin(interaction, this.config)) {
      throw new UserError('คำสั่งนี้สำหรับแอดมินของร้านเท่านั้น / Only shop staff can use this control.');
    }
  }

  async onInteraction(interaction) {
    if (interaction.isStringSelectMenu?.() && interaction.customId.startsWith('features:lang')) {
      const lang = normalizeFeatureLang(interaction.values?.[0]);
      if (interaction.customId === FEATURES_SELECT_EPHEMERAL_ID) {
        return interaction.update(featuresUpdatePayload({ lang, config: this.config }));
      }
      return interaction.reply(featuresPanel({
        lang,
        config: this.config,
        ephemeral: true,
        mode: 'ephemeral',
      }));
    }

    if (!interaction.isChatInputCommand?.() || interaction.commandName !== 'features') {
      return null;
    }

    if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
      throw new UserError('ใช้คำสั่งนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this command in the shop server.');
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'view') {
      const lang = normalizeFeatureLang(interaction.options.getString('language') || 'en');
      return interaction.reply(featuresPanel({
        lang,
        config: this.config,
        ephemeral: true,
        mode: 'ephemeral',
      }));
    }

    if (sub === 'panel') {
      this.requireAdmin(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const channel = interaction.options.getChannel('channel') || interaction.channel;
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) {
        throw new UserError('เลือกห้องข้อความในเซิร์ฟเวอร์นี้ / Choose a text channel in this server.');
      }
      const lang = normalizeFeatureLang(interaction.options.getString('language') || 'en');
      const sent = await channel.send(featuresPanel({
        lang,
        config: this.config,
        ephemeral: false,
        mode: 'public',
      }));
      this.store.setSetting('featuresPanel', { channelId: channel.id, messageId: sent.id, lang });
      return interaction.editReply(v2Notice(
        `ส่งแผงฟีเจอร์ไปยัง <#${channel.id}> แล้ว (${lang === 'th' ? 'ภาษาไทย' : 'English'}) / Features panel posted in <#${channel.id}>.`,
      ));
    }

    if (sub === 'refresh') {
      this.requireAdmin(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const saved = this.store.getSetting('featuresPanel');
      if (!saved?.channelId || !saved?.messageId) {
        throw new UserError('ยังไม่ได้ติดตั้งแผงฟีเจอร์ ใช้ /features panel ก่อน / No features panel posted yet. Run /features panel first.');
      }
      const channel = await this.client.channels.fetch(saved.channelId).catch((error) => {
        if (missingChannel(error)) return null;
        throw error;
      });
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) {
        throw new UserError('ไม่พบห้องของแผงฟีเจอร์เดิม กรุณาใช้ /features panel ใหม่ / Saved features channel is missing. Run /features panel again.');
      }
      const message = await channel.messages.fetch(saved.messageId).catch((error) => {
        if (missingMessage(error)) return null;
        throw error;
      });
      if (!message) {
        throw new UserError('ข้อความแผงฟีเจอร์ถูกลบแล้ว กรุณาใช้ /features panel ใหม่ / Features panel message was deleted. Run /features panel again.');
      }
      const lang = normalizeFeatureLang(interaction.options.getString('language') || saved.lang || 'en');
      await message.edit(featuresPanel({
        lang,
        config: this.config,
        ephemeral: false,
        mode: 'public',
      }));
      this.store.setSetting('featuresPanel', { ...saved, lang });
      return interaction.editReply(v2Notice(
        `อัปเดตแผงฟีเจอร์ใน <#${saved.channelId}> แล้ว (${lang === 'th' ? 'ภาษาไทย' : 'English'}) / Features panel refreshed in <#${saved.channelId}>.`,
      ));
    }

    return null;
  }
}
