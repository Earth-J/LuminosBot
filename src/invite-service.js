import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { MessageFlags } from 'discord.js';
import { KeyedLock, UserError } from './domain.js';
import { isAdmin } from './permissions.js';
import { getInvitePolicy, getOrCreateInviteSecret, saveInvitePolicy } from './invite-config.js';
import {
  checkMaturity,
  evaluateJoinRisk,
  evaluateVerificationSignals,
  extractSubnet,
  generateDiscordCaptcha,
  hashSignal,
  isValidActivityMessage,
  normalizeIp,
  normalizeMessageHash,
  signVerifyToken,
  snowflakeTimestamp,
} from './invite-risk.js';
import { checkIpIntelligence } from './invite-intel.js';
import {
  inviteAlertPanel,
  inviteDiscordCaptchaModal,
  inviteFlaggedPanel,
  inviteInspectPanel,
  inviteLeaderboardPanel,
  inviteStatsPanel,
  inviteVerifyPanel,
  inviteWebLinkNotice,
} from './invite-ui.js';
import { v2Notice } from './ui.js';

export class InviteService {
  constructor({ client, config, store, intel = { checkIpIntelligence }, blocklist = null, now = () => Date.now() }) {
    this.client = client;
    this.config = config;
    this.store = store;
    this.intel = intel;
    this.blocklist = blocklist;
    this.now = now;
    this.locks = new KeyedLock();
    this.inviteCache = new Map();
    this.vanityUses = null;
    this.sweepTimer = null;
  }

  async init(guild) {
    await this.syncInvites(guild);
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.sweepPending(guild.id).catch(err => console.error('Invite maturity sweep failed:', err.message));
      }, 5 * 60_000);
      this.sweepTimer.unref();
    }
  }

  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.blocklist?.stop();
  }

  async syncInvites(guild) {
    let fetched;
    try {
      fetched = await guild.invites.fetch();
    } catch (error) {
      if (error?.code === 50013) {
        console.warn('Invite tracking: missing Manage Guild permission to fetch invites.');
        return { synced: 0, permissionMissing: true };
      }
      throw error;
    }
    const nextCache = new Map();
    const snapshots = [];
    const ts = this.now();
    for (const invite of fetched.values()) {
      const snap = {
        code: invite.code,
        inviter_id: invite.inviterId || invite.inviter?.id || null,
        uses: Number(invite.uses || 0),
        max_uses: Number(invite.maxUses || 0),
        expires_at: invite.expiresTimestamp || null,
        updated_at: ts,
      };
      nextCache.set(invite.code, snap);
      snapshots.push(snap);
    }
    this.inviteCache = nextCache;
    this.store.replaceInviteSnapshots(guild.id, snapshots);

    if (guild.vanityURLCode && typeof guild.fetchVanityData === 'function') {
      try {
        const vanity = await guild.fetchVanityData();
        this.vanityUses = Number(vanity?.uses ?? 0);
      } catch {
        this.vanityUses = null;
      }
    }
    return { synced: snapshots.length, permissionMissing: false };
  }

  onInviteCreate(invite) {
    if (invite.guild?.id !== this.config.guildId) return;
    const snap = {
      code: invite.code,
      inviter_id: invite.inviterId || invite.inviter?.id || null,
      uses: Number(invite.uses || 0),
      max_uses: Number(invite.maxUses || 0),
      expires_at: invite.expiresTimestamp || null,
      updated_at: this.now(),
    };
    this.inviteCache.set(invite.code, snap);
    this.store.upsertInviteSnapshot(invite.guild.id, snap);
  }

  onInviteDelete(invite) {
    if (invite.guild?.id !== this.config.guildId) return;
    this.inviteCache.delete(invite.code);
    this.store.deleteInviteSnapshot(invite.guild.id, invite.code);
  }

  async onMemberAdd(member) {
    if (!member?.guild || member.guild.id !== this.config.guildId) return null;
    const guild = member.guild;
    return this.locks.run(`guild:${guild.id}`, async () => {
      const ts = this.now();
      let inviter = null;
      let inviteCode = null;
      let joinSource = 'unknown';

      let fetched = null;
      try {
        fetched = await guild.invites.fetch();
      } catch (error) {
        if (error?.code !== 50013) console.error('Failed to fetch invites on member join:', error.message);
      }

      if (fetched) {
        const prevCache = this.inviteCache;
        const nextCache = new Map();
        const snapshots = [];
        const increased = [];

        for (const invite of fetched.values()) {
          const uses = Number(invite.uses || 0);
          const snap = {
            code: invite.code,
            inviter_id: invite.inviterId || invite.inviter?.id || null,
            uses,
            max_uses: Number(invite.maxUses || 0),
            expires_at: invite.expiresTimestamp || null,
            updated_at: ts,
          };
          nextCache.set(invite.code, snap);
          snapshots.push(snap);

          const cached = prevCache.get(invite.code);
          if (cached && uses > cached.uses) {
            increased.push({ invite, delta: uses - cached.uses });
          } else if (!cached && uses === 1) {
            increased.push({ invite, delta: 1 });
          }
        }

        if (increased.length === 1 && increased[0].delta === 1) {
          const matched = increased[0].invite;
          inviteCode = matched.code;
          inviter = matched.inviter || (matched.inviterId ? { id: matched.inviterId } : null);
          joinSource = 'invite';
        } else if (increased.length === 0) {
          const singleUseCandidates = [];
          for (const [code, cached] of prevCache) {
            if (!nextCache.has(code) && cached.max_uses > 0 && cached.uses + 1 === cached.max_uses) {
              singleUseCandidates.push(cached);
            }
          }
          if (singleUseCandidates.length === 1) {
            const matched = singleUseCandidates[0];
            inviteCode = matched.code;
            inviter = matched.inviter_id ? { id: matched.inviter_id } : null;
            joinSource = 'single_use_invite';
          }
        }

        this.inviteCache = nextCache;
        this.store.replaceInviteSnapshots(guild.id, snapshots);
      }

      if (joinSource === 'unknown' && guild.vanityURLCode && typeof guild.fetchVanityData === 'function') {
        try {
          const vanity = await guild.fetchVanityData();
          const newUses = Number(vanity?.uses ?? 0);
          if (this.vanityUses !== null && newUses > this.vanityUses) {
            joinSource = 'vanity';
            inviteCode = guild.vanityURLCode;
          }
          this.vanityUses = newUses;
        } catch { /* ignore vanity fetch errors */ }
      }

      const policy = getInvitePolicy(this.config, this.store);
      const userObj = member.user || member;
      const existing = this.store.getInviteJoin(guild.id, member.id);

      if (existing) {
        const { record } = this.store.recordInviteJoin({
          guild_id: guild.id,
          user_id: member.id,
          joined_at: ts,
        });
        this.store.logInviteAudit({
          guildId: guild.id,
          eventType: 'member_rejoin',
          userId: member.id,
          inviterId: record.inviter_id,
          details: { rejoinCount: record.rejoin_count, restoredStatus: record.status, observedCode: inviteCode },
        });
        if (record.status === 'pending') {
          await this.evaluateAndPromote(guild.id, member.id);
        }
        return record;
      }

      const inviterId = inviter?.id || null;
      let resolvedInviter = inviter;
      if (inviterId && !resolvedInviter?.username) {
        const cachedMember = guild.members?.cache?.get?.(inviterId);
        if (cachedMember?.user) resolvedInviter = cachedMember.user;
      }

      const recentInviterJoins = inviterId
        ? this.store.listRecentInviterJoins(guild.id, inviterId, ts - 24 * 3_600_000)
        : [];
      const inviterHistory = inviterId
        ? this.store.listInviterJoins(guild.id, inviterId, 50)
        : [];
      const isInviterBlacklisted = inviterId
        ? this.store.isBlacklisted(guild.id, 'inviter', inviterId)
        : false;

      const assessment = evaluateJoinRisk({
        member: userObj,
        inviter: resolvedInviter,
        policy,
        recentInviterJoins,
        inviterHistory,
        isInviterBlacklisted,
        now: ts,
      });

      const createdAt = userObj.createdTimestamp ?? snowflakeTimestamp(member.id) ?? ts;
      const { record } = this.store.recordInviteJoin({
        id: randomUUID(),
        guild_id: guild.id,
        user_id: member.id,
        inviter_id: inviterId,
        invite_code: inviteCode,
        join_source: joinSource,
        status: assessment.status,
        account_created_at: createdAt,
        joined_at: ts,
        first_joined_at: ts,
        risk_score: assessment.riskScore,
        risk_reasons_json: JSON.stringify(assessment.reasons),
        decision_reason: assessment.decisionReason,
      });

      this.store.logInviteAudit({
        guildId: guild.id,
        eventType: `join_${assessment.status}`,
        userId: member.id,
        inviterId,
        details: { inviteCode, joinSource, riskScore: assessment.riskScore, reasons: assessment.reasons },
      });

      if (record.status === 'pending') {
        await this.evaluateAndPromote(guild.id, member.id);
      } else if (['flagged', 'rejected'].includes(record.status) && !userObj.bot) {
        await this.sendSecurityAlert({
          kind: record.status,
          memberId: member.id,
          inviterId,
          inviteCode: inviteCode || joinSource,
          riskScore: assessment.riskScore,
          reasons: assessment.reasons,
        });
      }

      return this.store.getInviteJoin(guild.id, member.id);
    });
  }

  async onMemberRemove(member) {
    if (!member?.guild || member.guild.id !== this.config.guildId) return null;
    return this.locks.run(`verify:${member.id}`, async () => {
      const existing = this.store.getInviteJoin(member.guild.id, member.id);
      if (!existing || existing.status === 'left') return null;
      const updated = this.store.updateInviteJoin(member.guild.id, member.id, {
        previous_status: existing.status,
        status: 'left',
        left_at: this.now(),
      });
      this.store.logInviteAudit({
        guildId: member.guild.id,
        eventType: 'member_left',
        userId: member.id,
        inviterId: existing.inviter_id,
        details: { previousStatus: existing.status },
      });
      return updated;
    });
  }

  async onMessageCreate(message) {
    if (!message?.guildId || message.guildId !== this.config.guildId || message.author?.bot) return;
    const join = this.store.getInviteJoin(message.guildId, message.author.id);
    if (!join || join.status !== 'pending') return;
    const policy = getInvitePolicy(this.config, this.store);
    const ts = this.now();
    if (!isValidActivityMessage(message, join, policy, ts)) return;

    this.store.updateInviteJoin(message.guildId, message.author.id, {
      message_count: Number(join.message_count || 0) + 1,
      last_message_at: ts,
      last_message_hash: normalizeMessageHash(message.content),
    });
    await this.evaluateAndPromote(message.guildId, message.author.id);
  }

  async evaluateAndPromote(guildId, userId) {
    const join = this.store.getInviteJoin(guildId, userId);
    if (!join || join.status !== 'pending') return false;
    const policy = getInvitePolicy(this.config, this.store);
    const maturity = checkMaturity(join, policy, this.now());
    if (!maturity.ready) return false;

    this.store.updateInviteJoin(guildId, userId, {
      status: 'verified',
      decision_reason: 'maturity_passed',
    });
    this.store.logInviteAudit({
      guildId,
      eventType: 'invite_verified',
      userId,
      inviterId: join.inviter_id,
      details: { inviteCode: join.invite_code },
    });
    await this.grantVerifyRole(guildId, userId, policy.verifyRoleId);
    return true;
  }

  async sweepPending(guildId) {
    const rows = this.store.listPendingInviteJoins(guildId);
    let promoted = 0;
    for (const row of rows) {
      if (await this.evaluateAndPromote(guildId, row.user_id)) promoted++;
    }
    return promoted;
  }

  async grantVerifyRole(guildId, userId, roleId) {
    if (!roleId) return;
    try {
      const guild = await this.client.guilds.fetch(guildId);
      const member = await guild.members.fetch(userId);
      if (member && !member.roles.cache.has(roleId)) {
        await member.roles.add(roleId, 'Passed anti-alt invite verification');
      }
    } catch (error) {
      console.error(`Cannot grant verify role ${roleId} to ${userId}:`, error.message);
    }
  }

  async sendSecurityAlert({ kind, memberId, inviterId, inviteCode, riskScore, reasons, collisionUsers = [] }) {
    const policy = getInvitePolicy(this.config, this.store);
    const channelId = policy.logChannelId || this.store.getSetting('shop')?.logChannelId;
    if (!channelId) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) return;
      await channel.send(inviteAlertPanel({
        kind,
        memberId,
        inviterId,
        inviteCode,
        riskScore,
        reasons,
        collisionUsers,
        config: this.config,
      }));
    } catch (error) {
      console.error('Failed to send invite security alert:', error.message);
    }
  }

  async startVerification(interaction) {
    if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
      throw new UserError('ใช้ปุ่มนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this control in the shop server.');
    }
    const existing = this.store.getInviteJoin(interaction.guildId, interaction.user.id);
    if (existing?.status === 'rejected') {
      throw new UserError('บัญชีนี้ไม่ผ่านเกณฑ์ความปลอดภัยอัตโนมัติ กรุณาติดต่อแอดมิน / This account was flagged or rejected. Contact staff.');
    }
    if (existing?.verified_at) {
      const policy = getInvitePolicy(this.config, this.store);
      const maturity = checkMaturity(existing, policy, this.now());
      if (existing.status === 'verified') {
        throw new UserError('คุณยืนยันตัวตนเรียบร้อยแล้ว / Your account is already verified.');
      }
      if (existing.status === 'pending') {
        const mins = Math.ceil(maturity.missing.stayRemainingMs / 60_000);
        throw new UserError(
          `คุณยืนยันตัวตนแล้ว กำลังรอครบเงื่อนไข (เหลือเวลา ~${mins} นาที, ข้อความอีก ${maturity.missing.messagesRemaining}) / Already verified; awaiting stay/message requirements.`,
        );
      }
    }

    const ts = this.now();
    this.store.cleanExpiredChallenges(ts);
    const secret = getOrCreateInviteSecret(this.config, this.store);
    const publicUrl = this.config.verify?.publicUrl;

    if (publicUrl) {
      const challengeId = randomUUID();
      const nonce = randomBytes(16).toString('hex');
      const exp = ts + 15 * 60_000;
      const token = signVerifyToken(secret, {
        cid: challengeId,
        uid: interaction.user.id,
        gid: interaction.guildId,
        nonce,
        exp,
      });
      this.store.createInviteChallenge({
        id: challengeId,
        guild_id: interaction.guildId,
        user_id: interaction.user.id,
        kind: 'web',
        token_hash: hashSignal(secret, 'challenge_token', token),
        issued_at: ts,
        expires_at: exp,
      });
      const verifyUrl = `${publicUrl}/verify?t=${encodeURIComponent(token)}`;
      return interaction.reply(inviteWebLinkNotice({ verifyUrl, config: this.config }));
    }

    const { answer, promptText } = generateDiscordCaptcha();
    const challengeId = randomUUID();
    this.store.createInviteChallenge({
      id: challengeId,
      guild_id: interaction.guildId,
      user_id: interaction.user.id,
      kind: 'discord',
      answer_hash: hashSignal(secret, 'captcha_answer', answer.toUpperCase()),
      issued_at: ts,
      expires_at: ts + 5 * 60_000,
    });
    return interaction.showModal(inviteDiscordCaptchaModal({ challengeId, promptText }));
  }

  async completeDiscordCaptcha(interaction) {
    const challengeId = interaction.customId.slice('invite:verify:modal:'.length);
    const challenge = this.store.getInviteChallenge(challengeId);
    const ts = this.now();

    if (!challenge || challenge.guild_id !== this.config.guildId || challenge.user_id !== interaction.user.id
      || challenge.kind !== 'discord' || challenge.consumed_at || challenge.expires_at < ts) {
      throw new UserError('แบบทดสอบหมดอายุหรือถูกใช้แล้ว กรุณากด Verify Account ใหม่ / Challenge expired or already used.');
    }

    if (ts - Number(challenge.issued_at) < 1500) {
      throw new UserError('ตอบเร็วเกินไป กรุณากด Verify Account ใหม่อีกครั้ง / Submitted too quickly. Please retry.');
    }

    if (Number(challenge.attempts) >= 3) {
      throw new UserError('ตอบผิดเกินจำนวนครั้งที่กำหนด กรุณากด Verify Account ใหม่ / Too many incorrect attempts. Please start again.');
    }

    const secret = getOrCreateInviteSecret(this.config, this.store);
    const submitted = interaction.fields.getTextInputValue('answer').replace(/\s+/g, '').toUpperCase();
    const submittedHash = Buffer.from(hashSignal(secret, 'captcha_answer', submitted), 'hex');
    const expectedHash = Buffer.from(challenge.answer_hash || '', 'hex');

    if (submittedHash.length !== expectedHash.length || !timingSafeEqual(submittedHash, expectedHash)) {
      const updated = this.store.incrementChallengeAttempts(challenge.id);
      const remaining = Math.max(0, 3 - Number(updated.attempts));
      throw new UserError(`คำตอบไม่ถูกต้อง (เหลือโอกาสอีก ${remaining} ครั้ง) / Incorrect answer (${remaining} attempts left).`);
    }

    if (!this.store.consumeInviteChallenge(challenge.id, ts)) {
      throw new UserError('แบบทดสอบนี้ถูกใช้ไปแล้ว / Challenge already consumed.');
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    return this.locks.run(`verify:${interaction.user.id}`, async () => {
      const policy = getInvitePolicy(this.config, this.store);
      const join = this.store.getInviteJoin(interaction.guildId, interaction.user.id);
      if (join) {
        this.store.updateInviteJoin(interaction.guildId, interaction.user.id, {
          verified_at: ts,
          verify_method: 'discord',
        });
        await this.evaluateAndPromote(interaction.guildId, interaction.user.id);
      }
      await this.grantVerifyRole(interaction.guildId, interaction.user.id, policy.verifyRoleId);
      this.store.logInviteAudit({
        guildId: interaction.guildId,
        eventType: 'discord_verified',
        userId: interaction.user.id,
        inviterId: join?.inviter_id || null,
      });
      const fresh = this.store.getInviteJoin(interaction.guildId, interaction.user.id);
      if (fresh?.status === 'pending') {
        const m = checkMaturity(fresh, policy, ts);
        return interaction.editReply(v2Notice(
          `ยืนยันตัวตนสำเร็จแล้ว (รออยู่ครบเวลาและข้อความจริงอีก ${m.missing.messagesRemaining} ข้อความ จึงจะนับยอดเชิญ)\n`
          + 'Verification passed! Complete remaining stay duration & chat messages to finalize invite credit.',
        ));
      }
      return interaction.editReply(v2Notice('ยืนยันตัวตนเรียบร้อยแล้ว / Account verified successfully!'));
    });
  }

  async completeWebVerification({
    challengeId,
    ip,
    deviceHash,
    browserToken,
    webdriverDetected = false,
    turnstilePassed = false,
    powPassed = false,
    oauthEmailVerified = null,
  }) {
    const challenge = this.store.getInviteChallenge(challengeId);
    const ts = this.now();
    if (!challenge || challenge.kind !== 'web' || challenge.consumed_at || challenge.expires_at < ts) {
      return {
        ok: false,
        status: 'invalid',
        messageTh: 'ลิงก์ยืนยันตัวตนหมดอายุหรือถูกใช้แล้ว',
        messageEn: 'Verification link expired or already used.',
      };
    }

    return this.locks.run(`verify:${challenge.user_id}`, async () => {
      if (!this.store.consumeInviteChallenge(challenge.id, ts)) {
        return {
          ok: false,
          status: 'invalid',
          messageTh: 'ลิงก์ยืนยันตัวตนถูกใช้ไปแล้ว',
          messageEn: 'Verification link already used.',
        };
      }

      const secret = getOrCreateInviteSecret(this.config, this.store);
      const policy = getInvitePolicy(this.config, this.store);
      const cleanIp = normalizeIp(ip);
      const subnet = extractSubnet(cleanIp);
      const ipHash = cleanIp ? hashSignal(secret, 'ip', cleanIp) : null;
      const subnetHash = subnet ? hashSignal(secret, 'subnet', subnet) : null;
      const saltedDeviceHash = deviceHash ? hashSignal(secret, 'device', deviceHash) : null;
      const browserTokenHash = browserToken ? hashSignal(secret, 'browser', browserToken) : null;

      const vpnResult = await this.intel.checkIpIntelligence({
        ip: cleanIp,
        ipHash,
        config: this.config,
        store: this.store,
        blocklist: this.blocklist,
        now: () => ts,
      });
      const collisions = this.store.findFingerprintCollisions(challenge.guild_id, challenge.user_id, {
        ipHash,
        subnetHash,
        deviceHash: saltedDeviceHash,
        browserTokenHash,
        subnetSinceMs: ts - 24 * 3_600_000,
      });

      this.store.recordFingerprint({
        id: randomUUID(),
        guild_id: challenge.guild_id,
        user_id: challenge.user_id,
        ip_hash: ipHash,
        subnet_hash: subnetHash,
        device_hash: saltedDeviceHash,
        browser_token_hash: browserTokenHash,
        asn_org: vpnResult.asnOrg,
        vpn_detected: vpnResult.isVpnOrProxy,
        vpn_provider: vpnResult.provider,
        vpn_score: vpnResult.score,
        oauth_email_verified: oauthEmailVerified,
        turnstile_passed: turnstilePassed,
        pow_passed: powPassed,
        webdriver_detected: webdriverDetected,
        created_at: ts,
      });

      const join = this.store.getInviteJoin(challenge.guild_id, challenge.user_id);
      if (!join) {
        await this.grantVerifyRole(challenge.guild_id, challenge.user_id, policy.verifyRoleId);
        this.store.logInviteAudit({
          guildId: challenge.guild_id,
          eventType: 'web_verified_existing_member',
          userId: challenge.user_id,
          details: { vpnDetected: vpnResult.isVpnOrProxy },
        });
        return {
          ok: true,
          status: 'recorded',
          messageTh: 'บันทึกการยืนยันตัวตนเรียบร้อยแล้ว',
          messageEn: 'Verification recorded.',
        };
      }

      const signalEval = evaluateVerificationSignals({
        inviterId: join.inviter_id,
        collisions,
        vpnResult,
        webdriverDetected,
        oauthEmailVerified,
        policy,
      });

      const mergedReasons = [...new Set([...JSON.parse(join.risk_reasons_json || '[]'), ...signalEval.reasons])];
      const totalRisk = Math.min(100, Number(join.risk_score || 0) + signalEval.addedRisk);
      const collisionUsers = [...new Set([...collisions.ipMatches, ...collisions.deviceMatches, ...collisions.browserMatches])];

      if (signalEval.verdict === 'reject') {
        this.store.updateInviteJoin(challenge.guild_id, challenge.user_id, {
          status: 'rejected',
          risk_score: totalRisk,
          risk_reasons_json: JSON.stringify(mergedReasons),
          decision_reason: signalEval.reasons[0] || 'web_signal_rejected',
          verify_method: 'web',
        });
        this.store.logInviteAudit({
          guildId: challenge.guild_id,
          eventType: 'web_verify_rejected',
          userId: challenge.user_id,
          inviterId: join.inviter_id,
          details: { reasons: signalEval.reasons, collisionUsers },
        });
        await this.sendSecurityAlert({
          kind: 'rejected',
          memberId: challenge.user_id,
          inviterId: join.inviter_id,
          inviteCode: join.invite_code || join.join_source,
          riskScore: totalRisk,
          reasons: mergedReasons,
          collisionUsers,
        });
        return {
          ok: false,
          status: 'rejected',
          messageTh: 'ไม่ผ่านการตรวจสอบความปลอดภัย (ตรวจพบ VPN/อุปกรณ์หรือ IP ซ้ำ)',
          messageEn: 'Security check failed (VPN, duplicate IP, or duplicate device detected).',
        };
      }

      if (signalEval.verdict === 'flag') {
        this.store.updateInviteJoin(challenge.guild_id, challenge.user_id, {
          status: 'flagged',
          risk_score: totalRisk,
          risk_reasons_json: JSON.stringify(mergedReasons),
          decision_reason: signalEval.reasons[0] || 'web_signal_flagged',
          verify_method: 'web',
        });
        this.store.logInviteAudit({
          guildId: challenge.guild_id,
          eventType: 'web_verify_flagged',
          userId: challenge.user_id,
          inviterId: join.inviter_id,
          details: { reasons: signalEval.reasons, collisionUsers },
        });
        await this.sendSecurityAlert({
          kind: 'flagged',
          memberId: challenge.user_id,
          inviterId: join.inviter_id,
          inviteCode: join.invite_code || join.join_source,
          riskScore: totalRisk,
          reasons: mergedReasons,
          collisionUsers,
        });
        return {
          ok: true,
          status: 'flagged',
          messageTh: 'ส่งข้อมูลเรียบร้อยแล้ว (รายการถูกส่งให้แอดมินตรวจสอบเพิ่มเติม)',
          messageEn: 'Submitted. A staff member will review your verification.',
        };
      }

      this.store.updateInviteJoin(challenge.guild_id, challenge.user_id, {
        verified_at: ts,
        verify_method: 'web',
        risk_score: totalRisk,
        risk_reasons_json: JSON.stringify(mergedReasons),
      });
      await this.evaluateAndPromote(challenge.guild_id, challenge.user_id);
      await this.grantVerifyRole(challenge.guild_id, challenge.user_id, policy.verifyRoleId);
      this.store.logInviteAudit({
        guildId: challenge.guild_id,
        eventType: 'web_verified',
        userId: challenge.user_id,
        inviterId: join.inviter_id,
      });

      const finalJoin = this.store.getInviteJoin(challenge.guild_id, challenge.user_id);
      if (finalJoin?.status === 'pending') {
        return {
          ok: true,
          status: 'pending',
          messageTh: 'ยืนยันตัวตนสำเร็จ! รออยู่ครบเวลาและมีส่วนร่วมในแชทเพื่อบันทึกยอดเชิญ',
          messageEn: 'Verified! Stay active in the server to complete invite confirmation.',
        };
      }

      return {
        ok: true,
        status: finalJoin?.status || 'verified',
        messageTh: 'ยืนยันตัวตนเสร็จสมบูรณ์แล้ว',
        messageEn: 'Verification completed successfully!',
      };
    });
  }

  requireAdmin(interaction) {
    if (!isAdmin(interaction, this.config)) {
      throw new UserError('คำสั่งนี้สำหรับแอดมินของร้านเท่านั้น / Only shop staff can use this control.');
    }
  }

  async approveMember(guildId, userId, actorId, reason = 'manual_admin_approve') {
    const join = this.store.getInviteJoin(guildId, userId);
    if (!join) throw new UserError('ไม่พบประวัติการเชิญของสมาชิกนี้ / No invite record found for this member.');
    if (join.status === 'left') throw new UserError('สมาชิกนี้ออกจากเซิร์ฟเวอร์ไปแล้ว / Member has already left the server.');
    const ts = this.now();
    const updated = this.store.updateInviteJoin(guildId, userId, {
      status: 'verified',
      verified_at: join.verified_at || ts,
      verify_method: join.verify_method || 'admin',
      decision_reason: reason,
      reviewed_by: actorId,
      reviewed_at: ts,
    });
    const policy = getInvitePolicy(this.config, this.store);
    await this.grantVerifyRole(guildId, userId, policy.verifyRoleId);
    this.store.logInviteAudit({
      guildId,
      eventType: 'admin_approved',
      userId,
      inviterId: join.inviter_id,
      actorId,
      details: { reason },
    });
    return updated;
  }

  async rejectMember(guildId, userId, actorId, reason = 'manual_admin_reject') {
    const join = this.store.getInviteJoin(guildId, userId);
    if (!join) throw new UserError('ไม่พบประวัติการเชิญของสมาชิกนี้ / No invite record found for this member.');
    const ts = this.now();
    const updated = this.store.updateInviteJoin(guildId, userId, {
      status: 'rejected',
      decision_reason: reason,
      reviewed_by: actorId,
      reviewed_at: ts,
    });
    this.store.logInviteAudit({
      guildId,
      eventType: 'admin_rejected',
      userId,
      inviterId: join.inviter_id,
      actorId,
      details: { reason },
    });
    return updated;
  }

  async onInteraction(interaction) {
    if (interaction.isChatInputCommand() && interaction.commandName === 'invites') {
      if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
        throw new UserError('ใช้คำสั่งนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this command in the shop server.');
      }
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const stats = this.store.getInviterStats(interaction.guildId, targetUser.id);
      const joinRecord = this.store.getInviteJoin(interaction.guildId, targetUser.id);
      const policy = getInvitePolicy(this.config, this.store);
      const isBlacklisted = this.store.isBlacklisted(interaction.guildId, 'inviter', targetUser.id);
      return interaction.reply(inviteStatsPanel({
        targetUser,
        stats,
        joinRecord,
        policy,
        config: this.config,
        isBlacklisted,
        ephemeral: true,
      }));
    }

    if (interaction.isChatInputCommand() && interaction.commandName === 'invite-leaderboard') {
      if (!interaction.inGuild() || interaction.guildId !== this.config.guildId) {
        throw new UserError('ใช้คำสั่งนี้ในเซิร์ฟเวอร์ร้านเท่านั้น / Use this command in the shop server.');
      }
      const limit = interaction.options.getInteger('limit') || 10;
      const rows = this.store.getInviteLeaderboard(interaction.guildId, limit);
      return interaction.reply(inviteLeaderboardPanel({ rows, config: this.config }));
    }

    if (interaction.isChatInputCommand() && interaction.commandName === 'invite-admin') {
      this.requireAdmin(interaction);
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (sub === 'inspect') {
        const targetUser = interaction.options.getUser('user', true);
        const joinRecord = this.store.getInviteJoin(interaction.guildId, targetUser.id);
        const stats = this.store.getInviterStats(interaction.guildId, targetUser.id);
        const fingerprints = this.store.getUserFingerprints(interaction.guildId, targetUser.id);
        const latestFp = fingerprints[0];
        const collisions = latestFp
          ? this.store.findFingerprintCollisions(interaction.guildId, targetUser.id, {
              ipHash: latestFp.ip_hash,
              subnetHash: latestFp.subnet_hash,
              deviceHash: latestFp.device_hash,
              browserTokenHash: latestFp.browser_token_hash,
              subnetSinceMs: this.now() - 24 * 3_600_000,
            })
          : null;
        const isBlacklisted = this.store.isBlacklisted(interaction.guildId, 'inviter', targetUser.id);
        return interaction.editReply(inviteInspectPanel({
          targetUser,
          joinRecord,
          stats,
          fingerprints,
          collisions,
          config: this.config,
          isBlacklisted,
        }));
      }

      if (sub === 'flagged') {
        const items = this.store.listFlaggedInviteJoins(interaction.guildId, 20);
        return interaction.editReply(inviteFlaggedPanel({ items, config: this.config }));
      }

      if (sub === 'approve') {
        const targetUser = interaction.options.getUser('user', true);
        const reason = interaction.options.getString('reason') || 'manual_admin_approve';
        await this.approveMember(interaction.guildId, targetUser.id, interaction.user.id, reason);
        return interaction.editReply(v2Notice(`อนุมัติยอดเชิญของ <@${targetUser.id}> แล้ว / Approved <@${targetUser.id}>.`));
      }

      if (sub === 'reject') {
        const targetUser = interaction.options.getUser('user', true);
        const reason = interaction.options.getString('reason') || 'manual_admin_reject';
        await this.rejectMember(interaction.guildId, targetUser.id, interaction.user.id, reason);
        return interaction.editReply(v2Notice(`ปฏิเสธยอดเชิญของ <@${targetUser.id}> แล้ว / Rejected <@${targetUser.id}>.`));
      }

      if (sub === 'blacklist-inviter') {
        const targetUser = interaction.options.getUser('user', true);
        const action = interaction.options.getString('action', true);
        const reason = interaction.options.getString('reason') || null;
        if (action === 'add') {
          this.store.setBlacklist(interaction.guildId, 'inviter', targetUser.id, { reason, addedBy: interaction.user.id });
          this.store.logInviteAudit({
            guildId: interaction.guildId,
            eventType: 'inviter_blacklisted',
            inviterId: targetUser.id,
            actorId: interaction.user.id,
            details: { reason },
          });
          return interaction.editReply(v2Notice(`ระงับสิทธิ์นับยอดเชิญของ <@${targetUser.id}> แล้ว / Blacklisted <@${targetUser.id}>.`));
        }
        this.store.removeBlacklist(interaction.guildId, 'inviter', targetUser.id);
        this.store.logInviteAudit({
          guildId: interaction.guildId,
          eventType: 'inviter_unblacklisted',
          inviterId: targetUser.id,
          actorId: interaction.user.id,
        });
        return interaction.editReply(v2Notice(`ปลดระงับสิทธิ์ของ <@${targetUser.id}> แล้ว / Removed <@${targetUser.id}> from blacklist.`));
      }

      if (sub === 'config') {
        const patch = {};
        const intMap = {
          min_account_days: 'minAccountDays',
          min_stay_hours: 'minStayHours',
          min_messages: 'minMessages',
        };
        for (const [opt, key] of Object.entries(intMap)) {
          const val = interaction.options.getInteger(opt);
          if (val !== null) patch[key] = val;
        }
        const boolMap = {
          require_verify: 'requireVerify',
          block_vpn: 'blockVpn',
          block_duplicate_ip: 'blockDuplicateIp',
          block_duplicate_device: 'blockDuplicateDevice',
        };
        for (const [opt, key] of Object.entries(boolMap)) {
          const val = interaction.options.getBoolean(opt);
          if (val !== null) patch[key] = val;
        }
        const logCh = interaction.options.getChannel('log_channel');
        if (logCh) patch.logChannelId = logCh.id;
        const verifyRole = interaction.options.getRole('verify_role');
        if (verifyRole) patch.verifyRoleId = verifyRole.id;

        const next = Object.keys(patch).length
          ? saveInvitePolicy(this.store, patch)
          : getInvitePolicy(this.config, this.store);
        await this.sweepPending(interaction.guildId);

        return interaction.editReply(v2Notice(
          `## นโยบายระบบเชิญ / Invite Anti-Alt Policy\n`
          + `• อายุบัญชีขั้นต่ำ (minAccountDays): **${next.minAccountDays}** วัน\n`
          + `• อยู่ขั้นต่ำ (minStayHours): **${next.minStayHours}** ชม.\n`
          + `• ข้อความจริงขั้นต่ำ (minMessages): **${next.minMessages}**\n`
          + `• บังคับยืนยันตัวตน (requireVerify): **${next.requireVerify}**\n`
          + `• บล็อก VPN (blockVpn): **${next.blockVpn}**\n`
          + `• บล็อก IP ซ้ำ (blockDuplicateIp): **${next.blockDuplicateIp}**\n`
          + `• บล็อกอุปกรณ์ซ้ำ (blockDuplicateDevice): **${next.blockDuplicateDevice}**\n`
          + `• ห้องแจ้งเตือน (logChannel): ${next.logChannelId ? `<#${next.logChannelId}>` : 'ใช้ห้อง Log ร้าน'}\n`
          + `• ยศหลังยืนยัน (verifyRole): ${next.verifyRoleId ? `<@&${next.verifyRoleId}>` : 'ไม่ตั้งค่า'}`,
        ));
      }

      if (sub === 'panel') {
        const channel = interaction.options.getChannel('channel') || interaction.channel;
        if (!channel?.isTextBased() || channel.guildId !== this.config.guildId) {
          throw new UserError('เลือกห้องข้อความในเซิร์ฟเวอร์นี้ / Choose a text channel in this server.');
        }
        const webEnabled = Boolean(this.config.verify?.publicUrl);
        await channel.send(inviteVerifyPanel({ config: this.config, webEnabled }));
        return interaction.editReply(v2Notice(`ส่งปุ่มยืนยันตัวตนไปยัง <#${channel.id}> แล้ว / Verification panel posted in <#${channel.id}>.`));
      }

      if (sub === 'sync') {
        const result = await this.syncInvites(interaction.guild);
        if (result.permissionMissing) {
          throw new UserError('บอทขาดสิทธิ์ Manage Server (Manage Guild) สำหรับอ่านลิงก์เชิญ / Bot lacks Manage Guild permission.');
        }
        const promoted = await this.sweepPending(interaction.guildId);
        let blocklistMsg = '';
        if (this.blocklist) {
          const refreshed = await this.blocklist.refresh();
          blocklistMsg = `\n• รายการ IP/CIDR กัน VPN/Tor ออฟไลน์: **${refreshed.totalRanges.toLocaleString('en-US')}** ช่วง`;
        }
        return interaction.editReply(v2Notice(
          `ซิงค์ลิงก์เชิญ ${result.synced} รายการ และอัปเดตสถานะผู้ถูกเชิญ ${promoted} คน / Synced ${result.synced} invites and promoted ${promoted} mature joins.${blocklistMsg}`,
        ));
      }
    }

    if (interaction.isButton() && interaction.customId === 'invite:verify:start') {
      return this.startVerification(interaction);
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('invite:verify:modal:')) {
      return this.completeDiscordCaptcha(interaction);
    }

    if (interaction.isButton() && (interaction.customId.startsWith('invite:approve:') || interaction.customId.startsWith('invite:reject:'))) {
      this.requireAdmin(interaction);
      const [, action, userId] = interaction.customId.split(':');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (action === 'approve') {
        await this.approveMember(interaction.guildId, userId, interaction.user.id, 'button_admin_approve');
        return interaction.editReply(v2Notice(`อนุมัติยอดเชิญของ <@${userId}> แล้ว / Approved <@${userId}>.`));
      }
      await this.rejectMember(interaction.guildId, userId, interaction.user.id, 'button_admin_reject');
      return interaction.editReply(v2Notice(`ปฏิเสธยอดเชิญของ <@${userId}> แล้ว / Rejected <@${userId}>.`));
    }

    return null;
  }
}
