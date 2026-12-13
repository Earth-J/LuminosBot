import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from 'discord.js';
import { componentEmoji, icon } from './emojis.js';

const noMentions = () => ({ parse: [], repliedUser: false });
const text = content => new TextDisplayBuilder().setContent(content);
const divider = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
const safe = value => escapeMarkdown(String(value ?? ''), { maskedLink: true });

function message(container, ephemeral = false) {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: noMentions(),
  };
}

function button(id, label, style, config, emojiKey) {
  const result = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
  const emoji = componentEmoji(config, emojiKey);
  if (emoji) result.setEmoji(emoji);
  return result;
}

const REASON_LABELS = Object.freeze({
  bot_account: 'บัญชีบอต / Bot account',
  self_invite: 'เชิญตัวเอง / Self-invite',
  inviter_blacklisted: 'ผู้เชิญถูกแบล็กลิสต์ / Blacklisted inviter',
  account_too_new: 'อายุบัญชีไม่ถึงเกณฑ์ / Account too new',
  young_account: 'บัญชีค่อนข้างใหม่ / Young account',
  default_avatar: 'ไม่ตั้งรูปโปรไฟล์ / Default avatar',
  username_matches_inviter: 'ชื่อคล้ายผู้เชิญ / Name similar to inviter',
  throwaway_username: 'รูปแบบชื่อสุ่ม/บัญชีรอง / Throwaway username pattern',
  creation_time_cluster: 'กลุ่มบัญชีสร้างเวลาใกล้กัน / Batch-created cluster',
  burst_join_10m: 'เข้าถี่ผิดปกติใน 10 นาที / 10m join burst',
  burst_join_1h: 'เข้าถี่ผิดปกติใน 1 ชั่วโมง / 1h join burst',
  inviter_high_churn: 'ผู้เชิญมีอัตราทิ้ง/โดนคัดออกสูง / High churn rate',
  inviter_alt_match: 'IP/อุปกรณ์ตรงกับผู้เชิญ / Matches inviter IP or device',
  vpn_or_proxy: 'ใช้ VPN หรือ Proxy / VPN or Proxy detected',
  duplicate_device: 'อุปกรณ์ซ้ำกับบัญชีอื่น / Duplicate device',
  duplicate_browser_token: 'เบราว์เซอร์ซ้ำกับบัญชีอื่น / Duplicate browser',
  duplicate_ip: 'IP ซ้ำกับบัญชีอื่น / Duplicate IP',
  subnet_cluster: 'กลุ่ม IP ย่านเดียวกัน / Same /24 subnet cluster',
  automation_detected: 'ตรวจพบตัวช่วยอัตโนมัติ / WebDriver automation',
  unverified_discord_email: 'อีเมล Discord ยังไม่ยืนยัน / Unverified Discord email',
});

export function formatReasons(reasons = []) {
  if (!reasons.length) return 'ไม่มี / None';
  return reasons.map(r => REASON_LABELS[r] || safe(r)).join(', ');
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMinutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

export function inviteStatsPanel({ targetUser, stats, joinRecord = null, policy, config, isBlacklisted = false, ephemeral = true }) {
  const linkLines = stats.codes.slice(0, 10).map(item =>
    `• \`${safe(item.code)}\` — ผ่าน **${item.verified}** · รอ **${item.pending}** · ออก **${item.left}** · คัดออก **${item.rejected + item.flagged}**`,
  );

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'link')} สถิติการเชิญเพื่อน / Invite Tracker\n`
      + `<@${targetUser.id}> (**${safe(targetUser.username || targetUser.id)}**)`
      + (isBlacklisted ? '\n**สถานะ:** ถูกระงับสิทธิ์นับยอดเชิญ / Blacklisted from invite credit' : ''),
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      `**ยอดเชิญจริง (Verified):** ${stats.verified}\n`
      + `**รอตรวจสอบ (Pending):** ${stats.pending}\n`
      + `**ออกจากเซิร์ฟเวอร์ (Left):** ${stats.left}\n`
      + `**ไม่ผ่าน / บัญชีต้องสงสัย (Rejected/Flagged):** ${stats.rejected + stats.flagged}\n`
      + `**รวมทั้งหมด (Total Joins):** ${stats.total}`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      `**แยกตามลิงก์เชิญ / By Invite Link**\n`
      + (linkLines.length ? linkLines.join('\n') : 'ยังไม่มีคนเข้าผ่านลิงก์ของผู้ใช้นี้ / No tracked joins yet.'),
    ));

  if (joinRecord && joinRecord.status === 'pending') {
    const stayLeft = Math.max(0, policy.minStayHours * 3_600_000 - (Date.now() - Number(joinRecord.joined_at)));
    const msgLeft = Math.max(0, policy.minMessages - Number(joinRecord.message_count || 0));
    const needVerify = policy.requireVerify && !joinRecord.verified_at;
    container.addSeparatorComponents(divider())
      .addTextDisplayComponents(text(
        `**สถานะผู้ถูกเชิญของคุณ / Your Probation Status:** \`${joinRecord.status}\`\n`
        + `• อยู่ครบเวลา: ${stayLeft === 0 ? 'ผ่านแล้ว' : `อีก ${formatDurationMs(stayLeft)}`}\n`
        + `• ข้อความจริง: ${joinRecord.message_count}/${policy.minMessages}${msgLeft === 0 ? ' (ผ่านแล้ว)' : ''}\n`
        + `• ยืนยันตัวตน: ${needVerify ? 'ยังไม่ยืนยัน (กดปุ่ม Verify Account)' : 'ผ่านแล้ว'}`,
      ));
  }

  container.addTextDisplayComponents(text(
    `-# เกณฑ์นับยอดจริง: อายุบัญชี >= ${policy.minAccountDays} วัน · อยู่ในเซิร์ฟ >= ${policy.minStayHours} ชม. · พิมพ์จริง >= ${policy.minMessages} ข้อความ${policy.requireVerify ? ' · ยืนยันตัวตน' : ''}`,
  ));

  return message(container, ephemeral);
}

export function inviteLeaderboardPanel({ rows, config }) {
  const lines = rows.map((row, idx) =>
    `**#${idx + 1}** <@${row.inviter_id}> — ยืนยันแล้ว **${row.verified}** (รอ ${row.pending} · ออก ${row.left} · คัดออก ${row.rejected + row.flagged})`,
  );
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'star')} อันดับผู้เชิญ / Invite Leaderboard\n`
      + 'จัดอันดับตามยอดผู้ถูกเชิญที่ผ่านการตรวจสอบจริงเท่านั้น / Ranked by verified real invites only.',
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      lines.length ? lines.join('\n') : 'ยังไม่มีข้อมูลการเชิญ / No invite records yet.',
    ));
  return message(container, false);
}

export function inviteInspectPanel({ targetUser, joinRecord, stats, fingerprints = [], collisions = null, config, isBlacklisted = false }) {
  const reasons = joinRecord?.risk_reasons_json ? JSON.parse(joinRecord.risk_reasons_json) : [];
  const collisionCount = collisions
    ? new Set([...collisions.ipMatches, ...collisions.deviceMatches, ...collisions.browserMatches]).size
    : 0;

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'warning')} ตรวจสอบสมาชิก / Invite Inspection\n`
      + `<@${targetUser.id}> (\`${targetUser.id}\`) · สถานะ: **${joinRecord ? safe(joinRecord.status) : 'no_join_record'}**`,
    ))
    .addSeparatorComponents(divider());

  if (joinRecord) {
    container.addTextDisplayComponents(text(
      `**ผู้เชิญ (Inviter):** ${joinRecord.inviter_id ? `<@${joinRecord.inviter_id}>` : 'ไม่ทราบ / Unknown'}\n`
      + `**ลิงก์เชิญ (Code):** \`${safe(joinRecord.invite_code || joinRecord.join_source)}\` (${safe(joinRecord.join_source)})\n`
      + `**Risk Score:** ${joinRecord.risk_score}/100\n`
      + `**เหตุผล (Signals):** ${formatReasons(reasons)}\n`
      + `**ข้อความ / ยืนยันตัวตน:** ${joinRecord.message_count} msgs · ${joinRecord.verified_at ? `Verified (${safe(joinRecord.verify_method || 'yes')})` : 'Not verified'}\n`
      + `**เข้าซ้ำ (Rejoins):** ${joinRecord.rejoin_count} · **Fingerprints:** ${fingerprints.length} · **บัญชีชนซ้ำ:** ${collisionCount}`
      + (joinRecord.decision_reason ? `\n**Decision:** ${safe(joinRecord.decision_reason)}` : ''),
    ));
  } else {
    container.addTextDisplayComponents(text(
      `ไม่พบประวัติการเข้าร่วมผ่านระบบติดตามเชิญ (อาจเข้าก่อนติดตั้งบอต) · Fingerprints: ${fingerprints.length}`,
    ));
  }

  container.addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      `**ผลงานในฐานะผู้เชิญ:** ผ่าน **${stats.verified}** · รอ **${stats.pending}** · ออก **${stats.left}** · คัดออก **${stats.rejected + stats.flagged}**`
      + (isBlacklisted ? '\n**Inviter Blacklisted:** YES' : ''),
    ));

  if (joinRecord && ['flagged', 'pending', 'rejected'].includes(joinRecord.status)) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(
      button(`invite:approve:${targetUser.id}`, 'Approve Invite', ButtonStyle.Success, config, 'paid'),
      button(`invite:reject:${targetUser.id}`, 'Reject as Fake', ButtonStyle.Danger, config, 'close'),
    ));
  }

  return message(container, true);
}

export function inviteFlaggedPanel({ items, config }) {
  const lines = items.map((item, i) => {
    const reasons = JSON.parse(item.risk_reasons_json || '[]');
    return `**${i + 1}.** <@${item.user_id}> · Risk **${item.risk_score}** · โดย ${item.inviter_id ? `<@${item.inviter_id}>` : 'Unknown'} (\`${safe(item.invite_code || item.join_source)}\`)\n`
      + `-# ${formatReasons(reasons)}`;
  });

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'warning')} รายการต้องสงสัย / Flagged Invites\n`
      + 'ใช้ `/invite-admin inspect user:@ชื่อ` เพื่อดูรายละเอียดหรือกดอนุมัติ/คัดออก',
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      lines.length ? lines.join('\n\n') : 'ไม่มีรายการค้างตรวจสอบ / No flagged entries right now.',
    ));
  return message(container, true);
}

export function inviteVerifyPanel({ config, webEnabled = false }) {
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'paid')} ยืนยันตัวตนสมาชิก / Member Verification\n`
      + `**${safe(config.shopName)}** · Anti-Alt Security`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      'กดปุ่มด้านล่างเพื่อยืนยันว่าคุณเป็นผู้ใช้จริง ระบบจะบันทึกสิทธิ์เชิญให้ผู้ที่เชิญคุณเมื่อคุณอยู่ครบเวลาและมีส่วนร่วมในเซิร์ฟเวอร์\n'
      + (webEnabled
        ? 'Click **Verify Account** to open your one-time verification check.'
        : 'Click **Verify Account** to complete the quick humanity check.'),
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      button('invite:verify:start', 'Verify Account', ButtonStyle.Success, config, 'paid'),
    ));
  return message(container, false);
}

export function inviteWebLinkNotice({ verifyUrl, config }) {
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${icon(config, 'link')} ลิงก์ยืนยันตัวตนส่วนตัว / Personal Verification Link\n`
      + 'ลิงก์นี้ใช้ได้ครั้งเดียวภายใน 15 นาที ห้ามส่งต่อให้ผู้อื่น (มีข้อมูลเฉพาะบัญชีของคุณ)\n'
      + 'This one-time link expires in 15 minutes. Do not share it with anyone.',
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('Open Verification Page')
        .setStyle(ButtonStyle.Link)
        .setURL(verifyUrl),
    ));
  return message(container, true);
}

export function inviteDiscordCaptchaModal({ challengeId, promptText }) {
  return new ModalBuilder()
    .setCustomId(`invite:verify:modal:${challengeId}`)
    .setTitle('Account Verification')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Security Question')
        .setDescription(promptText.slice(0, 100))
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('answer')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Enter answer without spaces')
            .setMinLength(2)
            .setMaxLength(20)
            .setRequired(true),
        ),
    );
}

export function inviteAlertPanel({ kind, memberId, inviterId, inviteCode, riskScore, reasons, collisionUsers = [], config }) {
  const isRejected = kind === 'rejected';
  const heading = isRejected ? 'คัดกรองบัญชีต้องสงสัย / Auto-Rejected Invite' : 'แจ้งเตือนบัญชีต้องสงสัย / Flagged Invite';
  const lines = [
    `**สมาชิก / Member:** <@${memberId}> (\`${memberId}\`)`,
    `**ผู้เชิญ / Inviter:** ${inviterId ? `<@${inviterId}>` : 'ไม่ทราบ / Unknown'}`,
    `**รหัสเชิญ / Code:** \`${safe(inviteCode || 'unknown')}\``,
    `**Risk Score:** ${riskScore}/100`,
    `**สาเหตุ / Signals:** ${formatReasons(reasons)}`,
  ];
  if (collisionUsers.length) {
    lines.push(`**บัญชีที่ซ้ำกัน / Matched Accounts:** ${collisionUsers.slice(0, 5).map(id => `<@${id}>`).join(', ')}`);
  }

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(`## ${icon(config, 'warning')} ${heading}`))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(lines.join('\n')))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      button(`invite:approve:${memberId}`, 'Approve Invite', ButtonStyle.Success, config, 'paid'),
      button(`invite:reject:${memberId}`, 'Reject as Fake', ButtonStyle.Danger, config, 'close'),
    ));
  return message(container, false);
}
