import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  escapeMarkdown,
} from 'discord.js';
import { KeyedLock, UserError } from './domain.js';
import { isAdmin } from './permissions.js';
import { componentEmoji, icon } from './emojis.js';
import { v2Notice } from './ui.js';

const TIER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const noMentions = () => ({ parse: [], repliedUser: false });
const safe = value => escapeMarkdown(String(value ?? ''), { maskedLink: true });
const text = content => new TextDisplayBuilder().setContent(content);
const divider = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

function formatDurationLabel(hours) {
  const h = Number(hours);
  if (!Number.isFinite(h)) return String(hours);
  if (h >= 87600) return `${h}h (Lifetime)`;
  if (h >= 24 && h % 24 === 0) return `${h}h (${h / 24}d)`;
  return `${h}h`;
}

function formatRequirement(tier) {
  const parts = [];
  if (Number(tier.min_invites) > 0) parts.push(`เชิญจริงครบ **${tier.min_invites}** คน`);
  if (tier.role_id) parts.push(`ยศ <@&${tier.role_id}>`);
  return parts.join(' + ') || 'ไม่ระบุเงื่อนไข';
}

function formatGrantRole(tier) {
  if (!tier?.grant_role_id) return '';
  const hours = Number(tier.grant_role_hours || 0);
  return `ยศ <@&${tier.grant_role_id}> (${hours > 0 ? formatDurationLabel(hours) : 'ถาวร / Permanent'})`;
}

function memberHasRole(member, roleId) {
  const roles = member?.roles;
  if (!roles) return false;
  if (Array.isArray(roles)) return roles.includes(roleId);
  if (typeof roles.cache?.has === 'function') return roles.cache.has(roleId);
  return false;
}

export function isTierEligible(tier, { member, verifiedInvites = 0 }) {
  const hasInvReq = Number(tier.min_invites) > 0;
  const hasRoleReq = Boolean(tier.role_id);
  if (!hasInvReq && !hasRoleReq) return false;
  if (hasRoleReq && !memberHasRole(member, tier.role_id)) return false;
  if (hasInvReq && Number(verifiedInvites) < Number(tier.min_invites)) return false;
  return true;
}

export function rewardPanel(tiers, config) {
  const lines = tiers.map(tier => {
    const grantText = formatGrantRole(tier);
    return `• **${safe(tier.label)}** — ${formatRequirement(tier)} · **${formatDurationLabel(tier.duration_hours)}** (${safe(tier.plan_name)})${grantText ? ` + ${grantText}` : ''}`;
  });
  const btn = new ButtonBuilder()
    .setCustomId('reward:open')
    .setLabel('Claim Reward Key')
    .setStyle(ButtonStyle.Success);
  const emoji = componentEmoji(config, 'paid');
  if (emoji) btn.setEmoji(emoji);

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'paid')} รับรางวัลเชิญเพื่อน / Invite Reward Keys\n`
      + `**${safe(config.shopName)}** · รางวัลผู้เชิญผ่านระบบตรวจสอบ`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      (lines.length ? `${lines.join('\n')}\n\n` : 'ยังไม่มีระดับรางวัลที่ตั้งค่าไว้ / No reward tiers configured yet.\n\n')
      + 'เมื่อเชิญเพื่อนที่ผ่านการตรวจสอบครบตามเกณฑ์แล้ว กดปุ่มด้านล่างหรือใช้ `/claim` เพื่อรับ License Key ทันที (รับได้ 1 ครั้งต่อระดับ)\n'
      + 'Once you reach a verified invite milestone, click **Claim Reward Key** or run `/claim`.',
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(btn));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: noMentions(),
  };
}

export class RewardService {
  constructor({ client, config, store, keyClient, now = () => Date.now(), sweepIntervalMs = 30_000 }) {
    this.client = client;
    this.config = config;
    this.store = store;
    this.keyClient = keyClient;
    this.now = now;
    this.sweepIntervalMs = sweepIntervalMs;
    this.sweepTimer = null;
    this.locks = new KeyedLock();
  }

  start() {
    void this.sweepExpiredRoles().catch(error => console.error('Temp role sweep error:', error.message));
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpiredRoles().catch(error => console.error('Temp role sweep error:', error.message));
      }, this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  requireAdmin(interaction) {
    if (!isAdmin(interaction, this.config)) {
      throw new UserError('คำสั่งนี้สำหรับแอดมินของร้านเท่านั้น / Only shop staff can use this control.');
    }
  }

  async resolveMember(interaction) {
    if (interaction.guild?.members?.fetch) {
      try {
        const fetched = await interaction.guild.members.fetch(interaction.user.id);
        if (fetched) return fetched;
      } catch { /* fall back to interaction.member */ }
    }
    return interaction.member || null;
  }

  async sendLogNotice(content) {
    const channelId = this.store.getSetting('shop')?.logChannelId;
    if (!channelId) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) return;
      await channel.send(v2Notice(content));
    } catch (error) {
      console.error('Failed to send reward audit log:', error.message);
    }
  }

  async notifyUnlockedTiers(userTarget, tiers) {
    if (!tiers.length || !userTarget?.createDM) return;
    try {
      const panelInfo = this.store.getSetting('rewardPanel');
      const channelHint = panelInfo?.channelId ? ` หรือกดปุ่มที่ห้อง <#${panelInfo.channelId}>` : '';
      const tierList = tiers.map(t => `• **${safe(t.label)}** (${formatDurationLabel(t.duration_hours)})`).join('\n');
      const dm = await userTarget.createDM();
      const card = new ContainerBuilder()
        .addTextDisplayComponents(text(
          `## ${icon(this.config, 'paid')} ปลดล็อกรางวัลเชิญเพื่อนแล้ว / Invite Reward Unlocked!\n**${safe(this.config.shopName)}**`,
        ))
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(text(
          `${tierList}\n\n`
          + `พิมพ์คำสั่ง \`/claim\` ในเซิร์ฟเวอร์${channelHint} เพื่อรับ License Key ของคุณได้เลยครับ\n`
          + 'Run `/claim` in the server or click **Claim Reward Key** to receive your key.',
        ));
      await dm.send({
        components: [card],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: noMentions(),
      });
    } catch {
      // Member may have DMs disabled; they can still run /claim or click the panel button anytime.
    }
  }

  async checkInviterUnlocked(guildId, inviterId) {
    if (!inviterId) return;
    const tiers = this.store.listRewardTiers(guildId).filter(t => Number(t.min_invites) > 0 && !t.role_id);
    if (!tiers.length) return;
    const verified = this.store.getInviterStats(guildId, inviterId).verified;
    const newlyUnlocked = [];
    for (const tier of tiers) {
      if (verified >= Number(tier.min_invites)) {
        const existing = this.store.getRewardClaim(guildId, inviterId, tier.id);
        if (!existing) newlyUnlocked.push(tier);
      }
    }
    if (newlyUnlocked.length && this.client.users?.fetch) {
      const user = await this.client.users.fetch(inviterId).catch(() => null);
      if (user) await this.notifyUnlockedTiers(user, newlyUnlocked);
    }
  }

  async onMemberUpdate(oldMember, newMember) {
    if (!newMember?.guild || newMember.guild.id !== this.config.guildId || newMember.user?.bot) return;
    const oldRoles = oldMember?.roles?.cache;
    const newRoles = newMember?.roles?.cache;
    if (!newRoles || typeof newRoles.entries !== 'function') return;

    const addedRoleIds = [];
    for (const [roleId] of newRoles.entries()) {
      if (!oldRoles?.has?.(roleId)) addedRoleIds.push(roleId);
    }
    if (!addedRoleIds.length) return;

    const verifiedInvites = this.store.getInviterStats(newMember.guild.id, newMember.id).verified;
    const unlocked = [];
    for (const roleId of addedRoleIds) {
      const tier = this.store.getRewardTierByRole(newMember.guild.id, roleId);
      if (!tier) continue;
      if (Number(tier.min_invites) > 0 && verifiedInvites < Number(tier.min_invites)) continue;
      const existing = this.store.getRewardClaim(newMember.guild.id, newMember.id, tier.id);
      if (!existing) unlocked.push(tier);
    }
    await this.notifyUnlockedTiers(newMember, unlocked);
  }

  async grantTierRole(interaction, member, tier) {
    if (!tier.grant_role_id) {
      return { granted: false, roleId: null, hours: 0, expiresAt: null, error: null };
    }
    const hours = Number(tier.grant_role_hours || 0);
    let targetMember = member;
    if (typeof targetMember?.roles?.add !== 'function' && interaction.guild?.members?.fetch) {
      try {
        targetMember = await interaction.guild.members.fetch(interaction.user.id);
      } catch {
        targetMember = null;
      }
    }
    if (typeof targetMember?.roles?.add !== 'function') {
      return { granted: false, roleId: tier.grant_role_id, hours, expiresAt: null, error: 'Member role manager unavailable' };
    }
    try {
      await targetMember.roles.add(tier.grant_role_id, `Reward claim: ${tier.id}`);
      let expiresAt = null;
      if (hours > 0) {
        const grantedAt = this.now();
        expiresAt = grantedAt + hours * 3_600_000;
        this.store.upsertTempRole({
          id: randomUUID(),
          guildId: interaction.guildId,
          userId: interaction.user.id,
          roleId: tier.grant_role_id,
          reason: `reward:${tier.id}`,
          grantedAt,
          expiresAt,
        });
      }
      return { granted: true, roleId: tier.grant_role_id, hours, expiresAt, error: null };
    } catch (error) {
      console.error('Failed to grant reward role:', error.message);
      return { granted: false, roleId: tier.grant_role_id, hours, expiresAt: null, error: error.message };
    }
  }

  async sweepExpiredRoles() {
    const due = this.store.listDueTempRoles(this.now(), 50);
    if (!due.length) return { removed: 0, failed: 0 };

    const guildCache = new Map();
    let removed = 0;
    let failed = 0;

    for (const row of due) {
      try {
        let guild = guildCache.get(row.guild_id);
        if (!guild) {
          guild = await this.client.guilds?.fetch?.(row.guild_id);
          if (guild) guildCache.set(row.guild_id, guild);
        }
        if (!guild?.members?.fetch) {
          failed++;
          continue;
        }
        const member = await guild.members.fetch(row.user_id);
        const hasRole = member?.roles?.cache?.has ? member.roles.cache.has(row.role_id) : true;
        if (hasRole && typeof member?.roles?.remove === 'function') {
          await member.roles.remove(row.role_id, 'Temporary reward role expired');
        }
        this.store.markTempRoleRemoved(row.id, this.now());
        removed++;
        await this.sendLogNotice(
          `${icon(this.config, 'paid')} **ยศชั่วคราวหมดอายุ / Temporary Role Expired**\n`
          + `• ผู้ใช้: <@${row.user_id}> (\`${row.user_id}\`)\n`
          + `• ถอดยศ: <@&${row.role_id}> (${safe(row.reason || 'reward')})`,
        );
      } catch (error) {
        if (error?.code === 10007 || error?.code === 10011) {
          this.store.markTempRoleRemoved(row.id, this.now());
          removed++;
        } else {
          console.error(`Failed to remove expired role ${row.role_id} from ${row.user_id}:`, error.message);
          failed++;
        }
      }
    }
    return { removed, failed };
  }

  async claimTier(interaction, tier) {
    if (!this.keyClient?.isConfigured()) {
      throw new UserError(
        'ยังไม่ได้ตั้งค่าระบบ Key Server (KEY_SERVER_USERNAME / KEY_SERVER_PASSWORD) กรุณาแจ้งแอดมิน / Key Server is not configured.',
      );
    }

    const member = await this.resolveMember(interaction);
    const verifiedInvites = this.store.getInviterStats(interaction.guildId, interaction.user.id).verified;
    if (!isTierEligible(tier, { member, verifiedInvites })) {
      throw new UserError(
        `คุณยังไม่ผ่านเงื่อนไขของรางวัล **${safe(tier.label)}** (${formatRequirement(tier)} · ยอดเชิญจริงของคุณ: ${verifiedInvites}) / Requirements not met yet.`,
      );
    }

    const guildId = interaction.guildId;
    const userId = interaction.user.id;

    return this.locks.run(`claim:${userId}`, async () => {
      const reservation = this.store.reserveRewardClaim({
        id: randomUUID(),
        guildId,
        userId,
        tierId: tier.id,
        roleId: tier.role_id || '',
        claimedAt: this.now(),
      });

      if (!reservation.reserved) {
        if (reservation.existing?.status === 'pending') {
          throw new UserError('กำลังสร้างคีย์ให้คุณอยู่ กรุณารอสักครู่ / Your reward key is currently being generated.');
        }
        throw new UserError(
          `คุณรับรางวัล **${safe(tier.label)}** ไปแล้ว (`
          + (reservation.existing?.key_prefix ? `Prefix: \`${safe(reservation.existing.key_prefix)}\`` : 'Claimed')
          + ') / You have already claimed this reward tier.',
        );
      }

      let createdItem;
      try {
        const res = await this.keyClient.createKeys({
          count: 1,
          durationHours: tier.duration_hours,
          planName: tier.plan_name,
          maxHwidResets: tier.max_hwid_resets,
          isTrial: Boolean(tier.is_trial),
          note: `invite_reward:${tier.id} | user:${userId}`,
        });
        createdItem = res?.created?.[0];
        if (!createdItem?.key) {
          throw new UserError('Key Server ไม่ได้ส่งคีย์กลับมา / Key Server returned no key.');
        }
      } catch (error) {
        this.store.releaseRewardClaim(guildId, userId, tier.id);
        throw error;
      }

      this.store.completeRewardClaim(guildId, userId, tier.id, {
        keyId: createdItem.id ?? null,
        keyPrefix: createdItem.key_prefix ?? null,
      });

      const roleResult = await this.grantTierRole(interaction, member, tier);
      let roleLine = '';
      let roleLogLine = '';
      if (roleResult.granted) {
        if (roleResult.expiresAt) {
          roleLine = `\n**ยศที่ได้รับ:** <@&${roleResult.roleId}> (${formatDurationLabel(roleResult.hours)} · หมดอายุ <t:${Math.floor(roleResult.expiresAt / 1000)}:R>)`;
          roleLogLine = `\n• ยศชั่วคราว: <@&${roleResult.roleId}> (${formatDurationLabel(roleResult.hours)})`;
        } else {
          roleLine = `\n**ยศที่ได้รับ:** <@&${roleResult.roleId}> (ถาวร / Permanent)`;
          roleLogLine = `\n• ยศ: <@&${roleResult.roleId}> (ถาวร)`;
        }
      } else if (roleResult.error && roleResult.roleId) {
        roleLine = `\n⚠️ ไม่สามารถให้ยศ <@&${roleResult.roleId}> ได้ (ตรวจสิทธิ์ Manage Roles / ตำแหน่งยศบอต)`;
        roleLogLine = `\n• ยศ: ไม่สามารถให้ยศ <@&${roleResult.roleId}> ได้ (${safe(roleResult.error)})`;
      }

      let dmNote = '';
      try {
        const dm = await interaction.user.createDM();
        const dmCard = new ContainerBuilder()
          .addTextDisplayComponents(text(
            `## ${icon(this.config, 'paid')} รางวัลเชิญเพื่อน / Invite Reward Key\n**${safe(this.config.shopName)}**`,
          ))
          .addSeparatorComponents(divider())
          .addTextDisplayComponents(text(
            `**Reward:** ${safe(tier.label)}\n`
            + `**Product:** \`${safe(createdItem.product)}\` · **Plan:** ${safe(createdItem.plan_name)} · **Duration:** ${formatDurationLabel(createdItem.duration_hours)}${roleLine}\n`
            + `**Key:**\n\`\`\`\n${createdItem.key}\n\`\`\`\n`
            + '-# เก็บคีย์นี้ไว้เป็นความลับ เวลาเริ่มนับเมื่อใช้งานครั้งแรก / Keep this key private.',
          ));
        await dm.send({
          components: [dmCard],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: noMentions(),
        });
        dmNote = '\nส่งสำเนาคีย์ให้ทาง DM แล้วด้วยครับ / A backup copy was sent to your DMs.';
      } catch {
        dmNote = '\n(ไม่สามารถส่ง DM ได้ กรุณาคัดลอกคีย์จากข้อความนี้เก็บไว้ / DMs closed; save your key from this message.)';
      }

      await this.sendLogNotice(
        `${icon(this.config, 'paid')} **รับรางวัลเชิญเพื่อน / Reward Key Claimed**\n`
        + `• ผู้รับ: <@${userId}> (\`${userId}\`)\n`
        + `• รางวัล: **${safe(tier.label)}** (${formatRequirement(tier)})\n`
        + `• ระยะเวลา: **${formatDurationLabel(createdItem.duration_hours)}** · Key Prefix: \`${safe(createdItem.key_prefix)}\`${roleLogLine}`,
      );

      return interaction.editReply(v2Notice(
        `## ${icon(this.config, 'paid')} รับ License Key สำเร็จ / Reward Claimed!\n`
        + `**รางวัล:** ${safe(tier.label)}\n`
        + `**Product:** \`${safe(createdItem.product)}\` · **Plan:** ${safe(createdItem.plan_name)} · **Duration:** ${formatDurationLabel(createdItem.duration_hours)}${roleLine}\n`
        + `\`\`\`\n${createdItem.key}\n\`\`\`${dmNote}`,
      ));
    });
  }

  async handleClaimEntry(interaction) {
    if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
      throw new UserError('ใช้คำสั่งนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this command in the shop server.');
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const tiers = this.store.listRewardTiers(interaction.guildId);
    if (!tiers.length) {
      throw new UserError('ร้านยังไม่ได้ตั้งค่ารางวัลเชิญเพื่อนด้วย /reward add / No invite reward tiers are configured yet.');
    }

    const member = await this.resolveMember(interaction);
    const stats = this.store.getInviterStats(interaction.guildId, interaction.user.id);
    const verifiedInvites = stats.verified;
    const claims = this.store.listUserRewardClaims(interaction.guildId, interaction.user.id);
    const claimedIds = new Set(claims.map(c => c.tier_id));

    const matchedTiers = tiers.filter(t => isTierEligible(t, { member, verifiedInvites }));
    const eligible = matchedTiers.filter(t => !claimedIds.has(t.id));

    if (!eligible.length) {
      if (matchedTiers.length) {
        return interaction.editReply(v2Notice(
          `คุณรับรางวัลที่ปลดล็อกแล้วครบทั้งหมดครับ (ยอดเชิญจริง: **${verifiedInvites}**) / You have already claimed all unlocked reward tiers.`,
        ));
      }
      const list = tiers.map(t => `• **${safe(t.label)}** — ${formatRequirement(t)} (${formatDurationLabel(t.duration_hours)})`).join('\n');
      return interaction.editReply(v2Notice(
        `## ยังไม่ครบเงื่อนไขรับรางวัล / Not Eligible Yet\n`
        + `ยอดเชิญจริงที่ผ่านการตรวจสอบของคุณ: **${verifiedInvites}** คน (รอตรวจสอบ: ${stats.pending})\n\n`
        + `${list}\n\n`
        + '-# เช็กสถานะเพื่อนที่เชิญด้วย `/invites` แล้วให้เพื่อนยืนยันตัวตนให้ครบเกณฑ์',
      ));
    }

    if (eligible.length === 1) {
      return this.claimTier(interaction, eligible[0]);
    }

    const container = new ContainerBuilder()
      .addTextDisplayComponents(text(
        `## ${icon(this.config, 'paid')} เลือกรางวัลที่ต้องการรับ / Choose Reward Tier\n`
        + 'คุณปลดล็อกหลายระดับแล้ว เลือกรางวัลที่ต้องการรับด้านล่าง:',
      ));
    for (let i = 0; i < Math.min(eligible.length, 25); i += 5) {
      container.addActionRowComponents(new ActionRowBuilder().addComponents(
        eligible.slice(i, i + 5).map(tier => {
          const b = new ButtonBuilder()
            .setCustomId(`reward:claim:${tier.id}`)
            .setLabel(tier.label.slice(0, 80))
            .setStyle(ButtonStyle.Success);
          const emoji = componentEmoji(this.config, 'paid');
          if (emoji) b.setEmoji(emoji);
          return b;
        }),
      ));
    }
    return interaction.editReply({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: noMentions(),
    });
  }

  async onInteraction(interaction) {
    if (interaction.isChatInputCommand?.() && interaction.commandName === 'claim') {
      return this.handleClaimEntry(interaction);
    }

    if (interaction.isButton?.() && interaction.customId === 'reward:open') {
      return this.handleClaimEntry(interaction);
    }

    if (interaction.isButton?.() && interaction.customId.startsWith('reward:claim:')) {
      if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
        throw new UserError('ใช้ปุ่มนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this control in the shop server.');
      }
      const tierId = interaction.customId.slice('reward:claim:'.length);
      const tier = this.store.getRewardTier(interaction.guildId, tierId);
      if (!tier) throw new UserError('ระดับรางวัลนี้ถูกลบออกแล้ว / This reward tier no longer exists.');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      return this.claimTier(interaction, tier);
    }

    if (interaction.isChatInputCommand?.() && interaction.commandName === 'reward') {
      this.requireAdmin(interaction);
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (sub === 'add') {
        const id = interaction.options.getString('id', true).trim().toLowerCase();
        if (!TIER_ID_PATTERN.test(id)) {
          throw new UserError('ID ต้องเป็นภาษาอังกฤษพิมพ์เล็ก/ตัวเลข/_/- ยาว 1–32 ตัว (เช่น inv3) / Invalid tier ID format.');
        }
        const minInvites = interaction.options.getInteger('min_invites') ?? 0;
        const role = interaction.options.getRole('role');
        if (!minInvites && !role) {
          throw new UserError('ต้องระบุอย่างน้อยหนึ่งเงื่อนไข (`min_invites` หรือ `role`) / Provide min_invites or role.');
        }
        if (role && role.id === interaction.guildId) {
          throw new UserError('ห้ามใช้ @everyone เป็นยศรางวัล / Cannot use @everyone as a reward role.');
        }
        if (role) {
          const existingRoleOwner = this.store.getRewardTierByRole(interaction.guildId, role.id);
          if (existingRoleOwner && existingRoleOwner.id !== id) {
            throw new UserError(`ยศ <@&${role.id}> ถูกผูกกับระดับ \`${safe(existingRoleOwner.id)}\` อยู่แล้ว / This role is already mapped to another tier.`);
          }
        }
        const presetHours = interaction.options.getInteger('duration', true);
        const customHours = interaction.options.getInteger('custom_hours');
        const durationHours = customHours ?? presetHours;
        const label = interaction.options.getString('label', true).trim();
        const isTrial = durationHours <= 1;
        const planName = (interaction.options.getString('plan') || (isTrial ? 'Trial' : 'Standard')).trim();
        const maxResetsInput = interaction.options.getInteger('max_resets');
        const maxHwidResets = isTrial ? 0 : (maxResetsInput ?? 2);
        const grantRole = interaction.options.getRole('grant_role');
        if (grantRole && grantRole.id === interaction.guildId) {
          throw new UserError('ห้ามแจกยศ @everyone / Cannot grant @everyone.');
        }
        const grantRoleId = grantRole?.id || '';
        const grantRoleHoursInput = interaction.options.getInteger('grant_role_hours');
        const grantRoleHours = grantRoleId ? (grantRoleHoursInput ?? durationHours) : 0;

        const saved = this.store.upsertRewardTier({
          id,
          guild_id: interaction.guildId,
          role_id: role?.id || '',
          min_invites: minInvites,
          grant_role_id: grantRoleId,
          grant_role_hours: grantRoleHours,
          label,
          duration_hours: durationHours,
          plan_name: planName,
          max_hwid_resets: maxHwidResets,
          is_trial: isTrial,
          created_at: this.now(),
        });

        const grantInfo = formatGrantRole(saved);
        return interaction.editReply(v2Notice(
          `## บันทึกระดับรางวัลแล้ว / Reward Tier Saved\n`
          + `• **ID:** \`${safe(saved.id)}\` · **Label:** ${safe(saved.label)}\n`
          + `• **เงื่อนไข:** ${formatRequirement(saved)}\n`
          + `• **Key:** ${formatDurationLabel(saved.duration_hours)} (${safe(saved.plan_name)}, Max Resets: ${saved.max_hwid_resets})`
          + (grantInfo ? `\n• **แจกยศอัตโนมัติ:** ${grantInfo}` : ''),
        ));
      }

      if (sub === 'list') {
        const tiers = this.store.listRewardTiers(interaction.guildId);
        const lines = tiers.map(t => {
          const grantInfo = formatGrantRole(t);
          return `• \`${safe(t.id)}\` — **${safe(t.label)}** (${formatRequirement(t)}) · ${formatDurationLabel(t.duration_hours)}${grantInfo ? ` + ${grantInfo}` : ''} · รับแล้ว **${t.claim_count}** คน`;
        });
        return interaction.editReply(v2Notice(
          `## ระดับรางวัลเชิญเพื่อน / Invite Reward Tiers (${tiers.length})\n`
          + (lines.length ? lines.join('\n') : 'ยังไม่มีระดับรางวัล ใช้ `/reward add` เพื่อเพิ่ม / No reward tiers configured.'),
        ));
      }

      if (sub === 'remove') {
        const id = interaction.options.getString('id', true).trim().toLowerCase();
        const removed = this.store.removeRewardTier(interaction.guildId, id);
        if (!removed) throw new UserError(`ไม่พบระดับรางวัล \`${safe(id)}\` / Tier not found.`);
        return interaction.editReply(v2Notice(`ลบระดับรางวัล \`${safe(id)}\` เรียบร้อยแล้ว / Removed reward tier.`));
      }

      if (sub === 'panel') {
        const channel = interaction.options.getChannel('channel') || interaction.channel;
        if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) {
          throw new UserError('เลือกห้องข้อความในเซิร์ฟเวอร์นี้ / Choose a text channel in this server.');
        }
        const tiers = this.store.listRewardTiers(interaction.guildId);
        const sent = await channel.send(rewardPanel(tiers, this.config));
        this.store.setSetting('rewardPanel', { channelId: channel.id, messageId: sent.id });
        return interaction.editReply(v2Notice(`ส่งปุ่มรับรางวัลไปยัง <#${channel.id}> แล้ว / Reward claim panel posted in <#${channel.id}>.`));
      }

      if (sub === 'claims') {
        const target = interaction.options.getUser('user');
        const rows = target
          ? this.store.listUserRewardClaims(interaction.guildId, target.id)
          : this.store.listRecentRewardClaims(interaction.guildId, 20);
        const lines = rows.map(r =>
          `• <@${r.user_id}> · \`${safe(r.tier_id)}\` · **${safe(r.status)}**${r.key_prefix ? ` · \`${safe(r.key_prefix)}\`` : ''}`,
        );
        return interaction.editReply(v2Notice(
          `## ประวัติการรับรางวัล / Reward Claims (${rows.length})\n`
          + (lines.length ? lines.join('\n') : 'ยังไม่มีประวัติการรับรางวัล / No claims recorded.'),
        ));
      }

      if (sub === 'reset-claim') {
        const target = interaction.options.getUser('user', true);
        const id = interaction.options.getString('id', true).trim().toLowerCase();
        const reset = this.store.resetRewardClaim(interaction.guildId, target.id, id);
        if (!reset) throw new UserError(`ไม่พบประวัติรับรางวัล \`${safe(id)}\` ของ <@${target.id}> / No claim found to reset.`);
        return interaction.editReply(v2Notice(`รีเซ็ตสิทธิ์รับรางวัล \`${safe(id)}\` ของ <@${target.id}> แล้ว / Claim reset.`));
      }
    }

    return null;
  }
}
