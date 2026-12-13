import {
  AttachmentBuilder,
  ContainerBuilder,
  FileBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  escapeMarkdown,
} from 'discord.js';
import { UserError } from './domain.js';
import { isAdmin } from './permissions.js';
import { icon } from './emojis.js';
import { v2Notice } from './ui.js';

const safe = value => escapeMarkdown(String(value ?? ''), { maskedLink: true });

function formatDurationLabel(hours) {
  const h = Number(hours);
  if (!Number.isFinite(h)) return String(hours);
  if (h >= 87600) return `${h}h (Lifetime)`;
  if (h >= 24 && h % 24 === 0) return `${h}h (${h / 24}d)`;
  return `${h}h`;
}

function buildAdminNote(note, adminId, sendToId) {
  const parts = [];
  if (note && note.trim()) parts.push(note.trim());
  parts.push(`discord_admin:${adminId}`);
  if (sendToId) parts.push(`for:${sendToId}`);
  return parts.join(' | ').slice(0, 200);
}

export class KeyService {
  constructor({ client, config, store, keyClient }) {
    this.client = client;
    this.config = config;
    this.store = store;
    this.keyClient = keyClient;
  }

  requireAdmin(interaction) {
    if (!isAdmin(interaction, this.config)) {
      throw new UserError('คำสั่งนี้สำหรับแอดมินของร้านเท่านั้น / Only shop staff can use this control.');
    }
  }

  async sendLogNotice(text) {
    const channelId = this.store.getSetting('shop')?.logChannelId;
    if (!channelId) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) return;
      await channel.send(v2Notice(text));
    } catch (error) {
      console.error('Failed to send key audit log:', error.message);
    }
  }

  async onInteraction(interaction) {
    if (!interaction.isChatInputCommand?.() || interaction.commandName !== 'key') return null;
    this.requireAdmin(interaction);

    if (!this.keyClient?.isConfigured()) {
      throw new UserError(
        'ยังไม่ได้ตั้งค่า Key Server (ใส่ KEY_SERVER_USERNAME และ KEY_SERVER_PASSWORD ใน .env หรือ Host Variables) / Key Server credentials are not configured.',
      );
    }

    const sub = interaction.options.getSubcommand();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (sub === 'gen') {
      const presetHours = interaction.options.getInteger('duration', true);
      const customHours = interaction.options.getInteger('custom_hours');
      const count = interaction.options.getInteger('count') ?? 1;
      const planInput = interaction.options.getString('plan');
      const maxResetsInput = interaction.options.getInteger('max_resets');
      const noteInput = interaction.options.getString('note') || '';
      const sendTo = interaction.options.getUser('send_to');

      if (sendTo && count > 1) {
        throw new UserError('ตัวเลือก send_to สำหรับส่งทาง DM ใช้ได้เฉพาะ count = 1 เท่านั้น / send_to only supports generating 1 key.');
      }

      const durationHours = customHours ?? presetHours;
      const isTrial = durationHours <= 1;
      const planName = (planInput || (isTrial ? 'Trial' : 'Standard')).trim();
      const maxHwidResets = isTrial ? 0 : (maxResetsInput ?? 2);
      const fullNote = buildAdminNote(noteInput, interaction.user.id, sendTo?.id);

      const res = await this.keyClient.createKeys({
        count,
        durationHours,
        planName,
        maxHwidResets,
        note: fullNote,
        isTrial,
      });
      const created = Array.isArray(res?.created) ? res.created : [];
      if (!created.length) {
        throw new UserError('Key Server ไม่ได้ส่งข้อมูล Key กลับมา / Key Server returned no created keys.');
      }

      let dmStatusLine = '';
      if (sendTo) {
        const item = created[0];
        try {
          const dm = await sendTo.createDM();
          const dmCard = new ContainerBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(
              `## ${icon(this.config, 'paid')} License Key ของคุณ / Your License Key\n**${safe(this.config.shopName)}**`,
            ))
            .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(
              `**Product:** \`${safe(item.product)}\`\n`
              + `**Plan:** ${safe(item.plan_name)} · **Duration:** ${formatDurationLabel(item.duration_hours)}\n`
              + `**Key:**\n\`\`\`\n${item.key}\n\`\`\`\n`
              + '-# เก็บคีย์นี้ไว้เป็นความลับ / Keep this key private. Duration starts on first activation.',
            ));
          await dm.send({
            components: [dmCard],
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: { parse: [], repliedUser: false },
          });
          dmStatusLine = `\n**DM:** ส่งให้ <@${sendTo.id}> แล้ว / Sent via DM.`;
        } catch (error) {
          dmStatusLine = `\n**DM:** ส่งให้ <@${sendTo.id}> ไม่สำเร็จ (${safe(error.code || error.message)}) — คัดลอกด้านล่างส่งให้ลูกค้าแทน / DM failed; copy key below.`;
        }
      }

      const sample = created[0];
      const prefixes = created.map(k => k.key_prefix);
      const auditPrefixes = prefixes.slice(0, 10).map(p => `\`${safe(p)}\``).join(', ')
        + (prefixes.length > 10 ? ` (+${prefixes.length - 10} more)` : '');

      await this.sendLogNotice(
        `${icon(this.config, 'order')} **สร้าง Key ผ่านบอต / Keys Generated**\n`
        + `• โดยแอดมิน: <@${interaction.user.id}>\n`
        + `• จำนวน: **${created.length}** · แผน: **${safe(sample.plan_name)}** · เวลา: **${formatDurationLabel(sample.duration_hours)}**${sample.is_trial ? ' (Trial 1x)' : ''}\n`
        + (sendTo ? `• ผู้รับ: <@${sendTo.id}>\n` : '')
        + `• Prefix: ${auditPrefixes}`,
      );

      if (created.length <= 10) {
        const keyLines = created.map(k => k.key).join('\n');
        return interaction.editReply(v2Notice(
          `## ${icon(this.config, 'paid')} สร้าง License Key สำเร็จ (${created.length})\n`
          + `**Product:** \`${safe(sample.product)}\` · **Plan:** ${safe(sample.plan_name)} · **Duration:** ${formatDurationLabel(sample.duration_hours)} · **Max Resets:** ${sample.max_hwid_resets}`
          + `${sample.is_trial ? ' · **1h Trial**' : ''}${dmStatusLine}\n`
          + `\`\`\`\n${keyLines}\n\`\`\`\n`
          + '-# คีย์แสดงครั้งเดียวในแชทส่วนตัวนี้เท่านั้น / Plaintext keys are shown privately here only.',
        ));
      }

      const txt = created.map(k => k.key).join('\n') + '\n';
      const firstFive = prefixes.slice(0, 5).map(p => `\`${safe(p)}\``).join(', ');
      const payload = v2Notice(
        `## ${icon(this.config, 'paid')} สร้าง License Key สำเร็จ (${created.length})\n`
        + `**Product:** \`${safe(sample.product)}\` · **Plan:** ${safe(sample.plan_name)} · **Duration:** ${formatDurationLabel(sample.duration_hours)}\n`
        + `**Prefixes:** ${firstFive}, ... (ทั้งหมด ${created.length} คีย์ในไฟล์แนบ)\n`
        + '-# คีย์แสดงครั้งเดียวในไฟล์แนบส่วนตัวนี้เท่านั้น / Download the attached file now.',
      );
      payload.files = [new AttachmentBuilder(Buffer.from(txt, 'utf8'), { name: 'luminos-keys.txt' })];
      payload.components[0].addFileComponents(new FileBuilder().setURL('attachment://luminos-keys.txt'));
      return interaction.editReply(payload);
    }

    if (sub === 'stats') {
      const s = await this.keyClient.getStats();
      return interaction.editReply(v2Notice(
        `## ${icon(this.config, 'order')} สถิติ Key Server / Key Server Stats\n`
        + `• **Total Keys:** ${s.total_keys}\n`
        + `• **Unused:** ${s.unused_keys} · **Active:** ${s.active_keys}\n`
        + `• **Expired:** ${s.expired_keys} · **Revoked:** ${s.revoked_keys}\n`
        + `• **Online Sessions:** ${s.active_sessions} · **Trial Claims:** ${s.trial_claims}`,
      ));
    }

    if (sub === 'list') {
      const status = interaction.options.getString('status') || '';
      const q = interaction.options.getString('query') || '';
      const data = await this.keyClient.listKeys({ status, q, limit: 15, offset: 0 });
      const items = Array.isArray(data?.items) ? data.items : [];
      const lines = items.map(k =>
        `• **#${k.id}** \`${safe(k.key_prefix)}\` · \`${safe(k.status)}\` · ${safe(k.plan_name)} (${formatDurationLabel(k.duration_hours)})`
        + ` · HWID: ${k.hwid_bound ? 'Bound' : '-'} (${k.hwid_reset_count}/${k.max_hwid_resets})`
        + (k.note ? `\n  -# ${safe(k.note.slice(0, 80))}` : ''),
      );
      return interaction.editReply(v2Notice(
        `## ${icon(this.config, 'link')} รายการ Key (${items.length})\n`
        + (lines.length ? lines.join('\n') : 'ไม่พบคีย์ที่ตรงเงื่อนไข / No keys matched.'),
      ));
    }

    if (sub === 'revoke') {
      const id = interaction.options.getInteger('id', true);
      const reason = interaction.options.getString('reason') || `revoked_by_${interaction.user.id}`;
      await this.keyClient.revokeKey(id, { reason });
      await this.sendLogNotice(`${icon(this.config, 'close')} แอดมิน <@${interaction.user.id}> ระงับคีย์ **#${id}** (${safe(reason)})`);
      return interaction.editReply(v2Notice(`ระงับคีย์ **#${id}** เรียบร้อยแล้ว (Session ที่ออนไลน์อยู่ถูกตัดทันที) / Key #${id} revoked.`));
    }

    if (sub === 'unrevoke') {
      const id = interaction.options.getInteger('id', true);
      const res = await this.keyClient.unrevokeKey(id);
      await this.sendLogNotice(`${icon(this.config, 'paid')} แอดมิน <@${interaction.user.id}> ปลดระงับคีย์ **#${id}** → \`${safe(res.new_status)}\``);
      return interaction.editReply(v2Notice(`ปลดระงับคีย์ **#${id}** แล้ว (สถานะ: \`${safe(res.new_status)}\`) / Key #${id} restored.`));
    }

    if (sub === 'extend') {
      const id = interaction.options.getInteger('id', true);
      const hours = interaction.options.getInteger('hours', true);
      const reason = interaction.options.getString('reason') || `extended_by_${interaction.user.id}`;
      const res = await this.keyClient.extendKey(id, { addHours: hours, reason });
      await this.sendLogNotice(`${icon(this.config, 'order')} แอดมิน <@${interaction.user.id}> ต่ออายุคีย์ **#${id}** +${hours}h`);
      return interaction.editReply(v2Notice(
        `ต่ออายุคีย์ **#${id}** เพิ่ม **${formatDurationLabel(hours)}** แล้ว (สถานะ: \`${safe(res.new_status)}\`${res.expires_at ? `, หมดอายุ: \`${safe(res.expires_at)}\`` : ''})`,
      ));
    }

    if (sub === 'reset-hwid') {
      const id = interaction.options.getInteger('id', true);
      const reason = interaction.options.getString('reason') || `reset_by_${interaction.user.id}`;
      const force = interaction.options.getBoolean('force') ?? false;
      const increaseMaxBy = interaction.options.getInteger('increase_max');
      const res = await this.keyClient.resetHwid(id, { reason, force, increaseMaxBy });
      await this.sendLogNotice(`${icon(this.config, 'warning')} แอดมิน <@${interaction.user.id}> รีเซ็ต HWID คีย์ **#${id}** (${res.hwid_reset_count}/${res.max_hwid_resets})`);
      return interaction.editReply(v2Notice(
        `รีเซ็ต HWID คีย์ **#${id}** เรียบร้อยแล้ว (${res.hwid_reset_count}/${res.max_hwid_resets}) / HWID reset complete.`,
      ));
    }

    return null;
  }
}
