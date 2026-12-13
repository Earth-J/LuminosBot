import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ticketColumns = new Set(['channel_id', 'control_message_id', 'status', 'amount_satang', 'payment_method', 'payment_message_id', 'license_id', 'license_label', 'license_days', 'paid_at', 'closed_at', 'close_previous_status', 'closing_by', 'dm_sent', 'dm_error', 'review_rating', 'review_message_id']);

const inviteJoinColumns = new Set([
  'inviter_id', 'invite_code', 'join_source', 'status', 'previous_status',
  'account_created_at', 'joined_at', 'first_joined_at', 'rejoin_count',
  'left_at', 'verified_at', 'verify_method', 'message_count',
  'last_message_at', 'last_message_hash', 'risk_score', 'risk_reasons_json',
  'decision_reason', 'reviewed_by', 'reviewed_at',
]);

export class Store {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'tickets.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        channel_id TEXT UNIQUE, control_message_id TEXT, kind TEXT NOT NULL,
        product TEXT NOT NULL, quantity INTEGER NOT NULL, amount_satang INTEGER,
        status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
        paid_at TEXT, closed_at TEXT, close_previous_status TEXT, closing_by TEXT,
        dm_sent INTEGER NOT NULL DEFAULT 0, dm_error TEXT,
        review_rating INTEGER, review_message_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_ticket ON tickets(guild_id, user_id)
        WHERE status != 'closed';
      CREATE TABLE IF NOT EXISTS archive_uploads (
        ticket_id TEXT NOT NULL REFERENCES tickets(id), key TEXT NOT NULL,
        message_id TEXT NOT NULL, PRIMARY KEY(ticket_id,key)
      );
      CREATE TABLE IF NOT EXISTS dm_uploads (
        ticket_id TEXT NOT NULL REFERENCES tickets(id), key TEXT NOT NULL,
        message_id TEXT NOT NULL, PRIMARY KEY(ticket_id,key)
      );
      CREATE TABLE IF NOT EXISTS purchase_sessions (
        id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL, message_id TEXT, product TEXT NOT NULL,
        method_id TEXT, plan_id TEXT, plans_json TEXT, ticket_id TEXT REFERENCES tickets(id),
        state TEXT NOT NULL DEFAULT 'payment', expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reward_tiers (
        id TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        role_id TEXT NOT NULL DEFAULT '',
        min_invites INTEGER NOT NULL DEFAULT 0,
        grant_role_id TEXT NOT NULL DEFAULT '',
        grant_role_hours INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL,
        duration_hours INTEGER NOT NULL,
        plan_name TEXT NOT NULL,
        max_hwid_resets INTEGER NOT NULL DEFAULT 2,
        is_trial INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(guild_id, id)
      );
      CREATE TABLE IF NOT EXISTS temp_roles (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        granted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        removed_at INTEGER,
        UNIQUE(guild_id, user_id, role_id)
      );
      CREATE INDEX IF NOT EXISTS idx_temp_roles_due ON temp_roles(removed_at, expires_at);
      CREATE TABLE IF NOT EXISTS reward_claims (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        tier_id TEXT NOT NULL,
        role_id TEXT NOT NULL DEFAULT '',
        key_id INTEGER,
        key_prefix TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        claimed_at INTEGER NOT NULL,
        UNIQUE(guild_id, user_id, tier_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reward_claims_user ON reward_claims(guild_id, user_id);
      CREATE TABLE IF NOT EXISTS invite_snapshots (
        guild_id TEXT NOT NULL,
        code TEXT NOT NULL,
        inviter_id TEXT,
        uses INTEGER NOT NULL DEFAULT 0,
        max_uses INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(guild_id, code)
      );
      CREATE TABLE IF NOT EXISTS invite_joins (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        inviter_id TEXT,
        invite_code TEXT,
        join_source TEXT NOT NULL,
        status TEXT NOT NULL,
        previous_status TEXT,
        account_created_at INTEGER NOT NULL,
        joined_at INTEGER NOT NULL,
        first_joined_at INTEGER NOT NULL,
        rejoin_count INTEGER NOT NULL DEFAULT 0,
        left_at INTEGER,
        verified_at INTEGER,
        verify_method TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER,
        last_message_hash TEXT,
        risk_score INTEGER NOT NULL DEFAULT 0,
        risk_reasons_json TEXT NOT NULL DEFAULT '[]',
        decision_reason TEXT,
        reviewed_by TEXT,
        reviewed_at INTEGER,
        UNIQUE(guild_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_invite_joins_inviter ON invite_joins(guild_id, inviter_id, status);
      CREATE INDEX IF NOT EXISTS idx_invite_joins_code ON invite_joins(guild_id, invite_code, status);
      CREATE INDEX IF NOT EXISTS idx_invite_joins_status ON invite_joins(guild_id, status);
      CREATE TABLE IF NOT EXISTS invite_fingerprints (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        ip_hash TEXT,
        subnet_hash TEXT,
        device_hash TEXT,
        browser_token_hash TEXT,
        asn_org TEXT,
        vpn_detected INTEGER NOT NULL DEFAULT 0,
        vpn_provider TEXT,
        vpn_score INTEGER NOT NULL DEFAULT 0,
        oauth_email_verified INTEGER,
        turnstile_passed INTEGER NOT NULL DEFAULT 0,
        pow_passed INTEGER NOT NULL DEFAULT 0,
        webdriver_detected INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fp_ip ON invite_fingerprints(guild_id, ip_hash);
      CREATE INDEX IF NOT EXISTS idx_fp_subnet ON invite_fingerprints(guild_id, subnet_hash);
      CREATE INDEX IF NOT EXISTS idx_fp_device ON invite_fingerprints(guild_id, device_hash);
      CREATE INDEX IF NOT EXISTS idx_fp_browser ON invite_fingerprints(guild_id, browser_token_hash);
      CREATE INDEX IF NOT EXISTS idx_fp_user ON invite_fingerprints(guild_id, user_id);
      CREATE TABLE IF NOT EXISTS invite_challenges (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        token_hash TEXT,
        answer_hash TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_invite_challenges_user ON invite_challenges(guild_id, user_id);
      CREATE TABLE IF NOT EXISTS invite_blacklist (
        guild_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_value TEXT NOT NULL,
        reason TEXT,
        added_by TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(guild_id, target_type, target_value)
      );
      CREATE TABLE IF NOT EXISTS invite_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        user_id TEXT,
        inviter_id TEXT,
        actor_id TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invite_ip_cache (
        ip_hash TEXT PRIMARY KEY,
        is_vpn_or_proxy INTEGER NOT NULL,
        provider TEXT NOT NULL,
        score INTEGER NOT NULL DEFAULT 0,
        asn_org TEXT,
        checked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ip_cache_exp ON invite_ip_cache(expires_at);
    `);
    const tierColumns = new Set(this.db.prepare('PRAGMA table_info(reward_tiers)').all().map(column => column.name));
    if (!tierColumns.has('min_invites')) this.db.exec('ALTER TABLE reward_tiers ADD COLUMN min_invites INTEGER NOT NULL DEFAULT 0');
    if (!tierColumns.has('grant_role_id')) this.db.exec("ALTER TABLE reward_tiers ADD COLUMN grant_role_id TEXT NOT NULL DEFAULT ''");
    if (!tierColumns.has('grant_role_hours')) this.db.exec('ALTER TABLE reward_tiers ADD COLUMN grant_role_hours INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`
      DROP INDEX IF EXISTS idx_reward_tiers_role;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_reward_tiers_role
        ON reward_tiers(guild_id, role_id) WHERE role_id != '';
    `);
    const columns = new Set(this.db.prepare('PRAGMA table_info(tickets)').all().map(column => column.name));
    for (const name of ['payment_method','payment_message_id']) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE tickets ADD COLUMN ${name} TEXT`);
    }
    for (const [name,type] of [['license_id','TEXT'],['license_label','TEXT'],['license_days','INTEGER']]) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${type}`);
    }
    const sessionColumns = new Set(this.db.prepare('PRAGMA table_info(purchase_sessions)').all().map(column=>column.name));
    if (!sessionColumns.has('plans_json')) this.db.exec('ALTER TABLE purchase_sessions ADD COLUMN plans_json TEXT');
  }
  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
  }
  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  createTicket(ticket) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO tickets(id,guild_id,user_id,kind,product,quantity,amount_satang,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(ticket.id, ticket.guild_id, ticket.user_id, ticket.kind, ticket.product, ticket.quantity, ticket.amount_satang, ticket.created_at);
      const patch = Object.fromEntries(['payment_method','license_id','license_label','license_days'].filter(key=>ticket[key] !== undefined).map(key=>[key,ticket[key]]));
      const result = this.updateTicket(ticket.id,patch);
      if (ticket.purchase_session_id) this.updatePurchaseSession(ticket.purchase_session_id,{ticket_id:ticket.id,state:'opening'});
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  getTicket(id) { return this.db.prepare('SELECT * FROM tickets WHERE id=?').get(id); }
  getTicketByChannel(id) { return this.db.prepare('SELECT * FROM tickets WHERE channel_id=?').get(id); }
  getActiveTicket(guildId, userId) {
    return this.db.prepare("SELECT * FROM tickets WHERE guild_id=? AND user_id=? AND status!='closed'").get(guildId, userId);
  }
  pendingClosures() { return this.db.prepare("SELECT * FROM tickets WHERE status IN ('closing','archived')").all(); }
  pendingCreates() { return this.db.prepare("SELECT * FROM tickets WHERE channel_id IS NULL AND status='open'").all(); }
  activeTickets() { return this.db.prepare("SELECT * FROM tickets WHERE status IN ('open','paid') AND channel_id IS NOT NULL").all(); }
  unfinishedTickets(guildId) { return this.db.prepare("SELECT * FROM tickets WHERE guild_id=? AND status!='closed'").all(guildId); }
  clearShop(guildId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM purchase_sessions WHERE guild_id=?').run(guildId);
      this.setSetting('shop', null);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  updateTicket(id, patch) {
    const entries = Object.entries(patch);
    if (!entries.length) return this.getTicket(id);
    for (const [key] of entries) if (!ticketColumns.has(key)) throw new Error(`Invalid ticket column: ${key}`);
    this.db.prepare(`UPDATE tickets SET ${entries.map(([key]) => `${key}=?`).join(',')} WHERE id=?`).run(...entries.map(([, value]) => value), id);
    return this.getTicket(id);
  }
  getArchiveUploads(id) { return this.db.prepare('SELECT key,message_id FROM archive_uploads WHERE ticket_id=?').all(id); }
  recordArchiveUpload(id, key, messageId) {
    this.db.prepare('INSERT INTO archive_uploads VALUES (?,?,?) ON CONFLICT(ticket_id,key) DO UPDATE SET message_id=excluded.message_id').run(id,key,messageId);
  }
  getDmUploads(id) { return this.db.prepare('SELECT key,message_id FROM dm_uploads WHERE ticket_id=?').all(id); }
  recordDmUpload(id, key, messageId) {
    this.db.prepare('INSERT INTO dm_uploads VALUES (?,?,?) ON CONFLICT(ticket_id,key) DO UPDATE SET message_id=excluded.message_id').run(id,key,messageId);
  }
  createPurchaseSession(session) {
    this.db.prepare('INSERT INTO purchase_sessions(id,guild_id,user_id,channel_id,product,expires_at) VALUES (?,?,?,?,?,?)')
      .run(session.id,session.guild_id,session.user_id,session.channel_id,session.product,session.expires_at);
    return this.getPurchaseSession(session.id);
  }
  getPurchaseSession(id) { return this.db.prepare('SELECT * FROM purchase_sessions WHERE id=?').get(id); }
  updatePurchaseSession(id,patch) {
    const allowed = new Set(['method_id','plan_id','plans_json','ticket_id','state','message_id']);
    const entries = Object.entries(patch);
    if (!entries.length) return this.getPurchaseSession(id);
    for (const [key] of entries) if (!allowed.has(key)) throw new Error(`Invalid purchase session column: ${key}`);
    this.db.prepare(`UPDATE purchase_sessions SET ${entries.map(([key])=>`${key}=?`).join(',')} WHERE id=?`).run(...entries.map(([,value])=>value),id);
    return this.getPurchaseSession(id);
  }
  cleanPurchaseSessions(now = Date.now()) {
    this.db.prepare('DELETE FROM purchase_sessions WHERE expires_at < ?').run(now);
  }
  upsertRewardTier(tier) {
    this.db.prepare(`INSERT INTO reward_tiers(id,guild_id,role_id,min_invites,grant_role_id,grant_role_hours,label,duration_hours,plan_name,max_hwid_resets,is_trial,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(guild_id,id) DO UPDATE SET
        role_id=excluded.role_id, min_invites=excluded.min_invites,
        grant_role_id=excluded.grant_role_id, grant_role_hours=excluded.grant_role_hours,
        label=excluded.label, duration_hours=excluded.duration_hours, plan_name=excluded.plan_name,
        max_hwid_resets=excluded.max_hwid_resets, is_trial=excluded.is_trial`)
      .run(
        tier.id,
        tier.guild_id,
        tier.role_id || '',
        Number(tier.min_invites ?? 0),
        tier.grant_role_id || '',
        Number(tier.grant_role_hours ?? 0),
        tier.label,
        Number(tier.duration_hours),
        tier.plan_name,
        Number(tier.max_hwid_resets ?? 2),
        tier.is_trial ? 1 : 0,
        Number(tier.created_at ?? Date.now()),
      );
    return this.getRewardTier(tier.guild_id, tier.id);
  }
  removeRewardTier(guildId, tierId) {
    const result = this.db.prepare('DELETE FROM reward_tiers WHERE guild_id=? AND id=?').run(guildId, tierId);
    return result.changes > 0;
  }
  getRewardTier(guildId, tierId) {
    return this.db.prepare('SELECT * FROM reward_tiers WHERE guild_id=? AND id=?').get(guildId, tierId);
  }
  getRewardTierByRole(guildId, roleId) {
    if (!roleId) return null;
    return this.db.prepare('SELECT * FROM reward_tiers WHERE guild_id=? AND role_id=?').get(guildId, roleId);
  }
  listRewardTiers(guildId) {
    return this.db.prepare(`SELECT t.*,
        COALESCE((SELECT COUNT(*) FROM reward_claims c WHERE c.guild_id=t.guild_id AND c.tier_id=t.id AND c.status='claimed'), 0) AS claim_count
      FROM reward_tiers t
      WHERE t.guild_id=?
      ORDER BY t.duration_hours ASC, t.created_at ASC`).all(guildId).map(row => ({
        ...row,
        claim_count: Number(row.claim_count || 0),
      }));
  }
  getRewardClaim(guildId, userId, tierId) {
    return this.db.prepare('SELECT * FROM reward_claims WHERE guild_id=? AND user_id=? AND tier_id=?').get(guildId, userId, tierId);
  }
  listUserRewardClaims(guildId, userId) {
    return this.db.prepare('SELECT * FROM reward_claims WHERE guild_id=? AND user_id=? ORDER BY claimed_at DESC').all(guildId, userId);
  }
  listRecentRewardClaims(guildId, limit = 20) {
    return this.db.prepare('SELECT * FROM reward_claims WHERE guild_id=? ORDER BY claimed_at DESC LIMIT ?').all(guildId, limit);
  }
  reserveRewardClaim({ id, guildId, userId, tierId, roleId, claimedAt = Date.now() }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getRewardClaim(guildId, userId, tierId);
      if (existing) {
        this.db.exec('COMMIT');
        return { reserved: false, existing };
      }
      this.db.prepare(`INSERT INTO reward_claims(id,guild_id,user_id,tier_id,role_id,status,claimed_at)
        VALUES (?,?,?,?,?,'pending',?)`)
        .run(id, guildId, userId, tierId, roleId || '', claimedAt);
      const created = this.getRewardClaim(guildId, userId, tierId);
      this.db.exec('COMMIT');
      return { reserved: true, existing: created };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  completeRewardClaim(guildId, userId, tierId, { keyId = null, keyPrefix = null } = {}) {
    this.db.prepare("UPDATE reward_claims SET status='claimed', key_id=?, key_prefix=? WHERE guild_id=? AND user_id=? AND tier_id=?")
      .run(keyId ?? null, keyPrefix ?? null, guildId, userId, tierId);
    return this.getRewardClaim(guildId, userId, tierId);
  }
  releaseRewardClaim(guildId, userId, tierId) {
    this.db.prepare("DELETE FROM reward_claims WHERE guild_id=? AND user_id=? AND tier_id=? AND status='pending'")
      .run(guildId, userId, tierId);
  }
  resetRewardClaim(guildId, userId, tierId) {
    const result = this.db.prepare('DELETE FROM reward_claims WHERE guild_id=? AND user_id=? AND tier_id=?')
      .run(guildId, userId, tierId);
    return result.changes > 0;
  }
  upsertTempRole({ id, guildId, userId, roleId, reason = '', grantedAt = Date.now(), expiresAt }) {
    this.db.prepare(`INSERT INTO temp_roles(id,guild_id,user_id,role_id,reason,granted_at,expires_at,removed_at)
      VALUES (?,?,?,?,?,?,?,NULL)
      ON CONFLICT(guild_id,user_id,role_id) DO UPDATE SET
        reason=excluded.reason,
        granted_at=excluded.granted_at,
        expires_at=CASE
          WHEN temp_roles.removed_at IS NULL AND temp_roles.expires_at > excluded.expires_at
            THEN temp_roles.expires_at
          ELSE excluded.expires_at
        END,
        removed_at=NULL`)
      .run(id, guildId, userId, roleId, reason || '', Number(grantedAt), Number(expiresAt));
    return this.getTempRole(guildId, userId, roleId);
  }
  getTempRole(guildId, userId, roleId) {
    return this.db.prepare('SELECT * FROM temp_roles WHERE guild_id=? AND user_id=? AND role_id=?').get(guildId, userId, roleId);
  }
  listDueTempRoles(now = Date.now(), limit = 50) {
    return this.db.prepare('SELECT * FROM temp_roles WHERE removed_at IS NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT ?')
      .all(now, limit);
  }
  listActiveTempRoles(guildId) {
    return this.db.prepare('SELECT * FROM temp_roles WHERE guild_id=? AND removed_at IS NULL ORDER BY expires_at ASC')
      .all(guildId);
  }
  markTempRoleRemoved(id, removedAt = Date.now()) {
    this.db.prepare('UPDATE temp_roles SET removed_at=? WHERE id=?').run(removedAt, id);
  }
  replaceInviteSnapshots(guildId, snapshots) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM invite_snapshots WHERE guild_id=?').run(guildId);
      const insert = this.db.prepare(`INSERT INTO invite_snapshots(guild_id,code,inviter_id,uses,max_uses,expires_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`);
      const now = Date.now();
      for (const snap of snapshots) {
        insert.run(guildId, snap.code, snap.inviter_id ?? null, Number(snap.uses ?? 0), Number(snap.max_uses ?? 0), snap.expires_at ?? null, snap.updated_at ?? now);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  upsertInviteSnapshot(guildId, snap) {
    this.db.prepare(`INSERT INTO invite_snapshots(guild_id,code,inviter_id,uses,max_uses,expires_at,updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(guild_id,code) DO UPDATE SET
        inviter_id=excluded.inviter_id, uses=excluded.uses, max_uses=excluded.max_uses,
        expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
      .run(guildId, snap.code, snap.inviter_id ?? null, Number(snap.uses ?? 0), Number(snap.max_uses ?? 0), snap.expires_at ?? null, snap.updated_at ?? Date.now());
  }
  deleteInviteSnapshot(guildId, code) {
    this.db.prepare('DELETE FROM invite_snapshots WHERE guild_id=? AND code=?').run(guildId, code);
  }
  getInviteSnapshots(guildId) {
    return this.db.prepare('SELECT * FROM invite_snapshots WHERE guild_id=?').all(guildId);
  }
  getInviteJoin(guildId, userId) {
    return this.db.prepare('SELECT * FROM invite_joins WHERE guild_id=? AND user_id=?').get(guildId, userId);
  }
  recordInviteJoin(record) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getInviteJoin(record.guild_id, record.user_id);
      if (existing) {
        let restored = existing.status;
        if (existing.status === 'left') {
          restored = existing.previous_status && existing.previous_status !== 'left' ? existing.previous_status : 'pending';
        }
        this.db.prepare(`UPDATE invite_joins SET
          rejoin_count = rejoin_count + 1,
          joined_at = ?,
          left_at = NULL,
          status = ?,
          previous_status = NULL
          WHERE guild_id=? AND user_id=?`)
          .run(record.joined_at, restored, record.guild_id, record.user_id);
        const updated = this.getInviteJoin(record.guild_id, record.user_id);
        this.db.exec('COMMIT');
        return { record: updated, isRejoin: true };
      }
      this.db.prepare(`INSERT INTO invite_joins(
        id,guild_id,user_id,inviter_id,invite_code,join_source,status,previous_status,
        account_created_at,joined_at,first_joined_at,rejoin_count,left_at,verified_at,
        verify_method,message_count,last_message_at,last_message_hash,risk_score,
        risk_reasons_json,decision_reason,reviewed_by,reviewed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        record.id,
        record.guild_id,
        record.user_id,
        record.inviter_id ?? null,
        record.invite_code ?? null,
        record.join_source,
        record.status,
        record.previous_status ?? null,
        record.account_created_at,
        record.joined_at,
        record.first_joined_at ?? record.joined_at,
        Number(record.rejoin_count ?? 0),
        record.left_at ?? null,
        record.verified_at ?? null,
        record.verify_method ?? null,
        Number(record.message_count ?? 0),
        record.last_message_at ?? null,
        record.last_message_hash ?? null,
        Number(record.risk_score ?? 0),
        record.risk_reasons_json ?? '[]',
        record.decision_reason ?? null,
        record.reviewed_by ?? null,
        record.reviewed_at ?? null,
      );
      const inserted = this.getInviteJoin(record.guild_id, record.user_id);
      this.db.exec('COMMIT');
      return { record: inserted, isRejoin: false };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  updateInviteJoin(guildId, userId, patch) {
    const entries = Object.entries(patch);
    if (!entries.length) return this.getInviteJoin(guildId, userId);
    for (const [key] of entries) {
      if (!inviteJoinColumns.has(key)) throw new Error(`Invalid invite_joins column: ${key}`);
    }
    this.db.prepare(`UPDATE invite_joins SET ${entries.map(([key]) => `${key}=?`).join(',')} WHERE guild_id=? AND user_id=?`)
      .run(...entries.map(([, value]) => value ?? null), guildId, userId);
    return this.getInviteJoin(guildId, userId);
  }
  listPendingInviteJoins(guildId) {
    return this.db.prepare("SELECT * FROM invite_joins WHERE guild_id=? AND status='pending'").all(guildId);
  }
  listFlaggedInviteJoins(guildId, limit = 20) {
    return this.db.prepare("SELECT * FROM invite_joins WHERE guild_id=? AND status='flagged' ORDER BY risk_score DESC, joined_at DESC LIMIT ?")
      .all(guildId, limit);
  }
  listRecentInviterJoins(guildId, inviterId, sinceMs) {
    return this.db.prepare('SELECT * FROM invite_joins WHERE guild_id=? AND inviter_id=? AND joined_at >= ? ORDER BY joined_at DESC')
      .all(guildId, inviterId, sinceMs);
  }
  listInviterJoins(guildId, inviterId, limit = 50) {
    return this.db.prepare('SELECT * FROM invite_joins WHERE guild_id=? AND inviter_id=? ORDER BY joined_at DESC LIMIT ?')
      .all(guildId, inviterId, limit);
  }
  getInviterStats(guildId, inviterId) {
    const rows = this.db.prepare(`SELECT
        COALESCE(invite_code, join_source) AS code,
        SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified,
        SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='flagged' THEN 1 ELSE 0 END) AS flagged,
        SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status='left' THEN 1 ELSE 0 END) AS left_count,
        COUNT(*) AS total
      FROM invite_joins
      WHERE guild_id=? AND inviter_id=?
      GROUP BY COALESCE(invite_code, join_source)
      ORDER BY verified DESC, total DESC, code ASC`).all(guildId, inviterId);
    const totals = { verified: 0, pending: 0, flagged: 0, rejected: 0, left: 0, total: 0 };
    const codes = rows.map(row => {
      const item = {
        code: row.code,
        verified: Number(row.verified || 0),
        pending: Number(row.pending || 0),
        flagged: Number(row.flagged || 0),
        rejected: Number(row.rejected || 0),
        left: Number(row.left_count || 0),
        total: Number(row.total || 0),
      };
      totals.verified += item.verified;
      totals.pending += item.pending;
      totals.flagged += item.flagged;
      totals.rejected += item.rejected;
      totals.left += item.left;
      totals.total += item.total;
      return item;
    });
    return { ...totals, codes };
  }
  getInviteLeaderboard(guildId, limit = 10) {
    return this.db.prepare(`SELECT
        inviter_id,
        SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified,
        SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='flagged' THEN 1 ELSE 0 END) AS flagged,
        SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status='left' THEN 1 ELSE 0 END) AS left_count,
        COUNT(*) AS total
      FROM invite_joins
      WHERE guild_id=? AND inviter_id IS NOT NULL
      GROUP BY inviter_id
      HAVING verified > 0 OR pending > 0 OR total > 0
      ORDER BY verified DESC, pending DESC, inviter_id ASC
      LIMIT ?`).all(guildId, limit).map(row => ({
        inviter_id: row.inviter_id,
        verified: Number(row.verified || 0),
        pending: Number(row.pending || 0),
        flagged: Number(row.flagged || 0),
        rejected: Number(row.rejected || 0),
        left: Number(row.left_count || 0),
        total: Number(row.total || 0),
      }));
  }
  recordFingerprint(fp) {
    this.db.prepare(`INSERT INTO invite_fingerprints(
      id,guild_id,user_id,ip_hash,subnet_hash,device_hash,browser_token_hash,
      asn_org,vpn_detected,vpn_provider,vpn_score,oauth_email_verified,
      turnstile_passed,pow_passed,webdriver_detected,created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      fp.id,
      fp.guild_id,
      fp.user_id,
      fp.ip_hash ?? null,
      fp.subnet_hash ?? null,
      fp.device_hash ?? null,
      fp.browser_token_hash ?? null,
      fp.asn_org ?? null,
      fp.vpn_detected ? 1 : 0,
      fp.vpn_provider ?? null,
      Number(fp.vpn_score ?? 0),
      fp.oauth_email_verified === null || fp.oauth_email_verified === undefined ? null : (fp.oauth_email_verified ? 1 : 0),
      fp.turnstile_passed ? 1 : 0,
      fp.pow_passed ? 1 : 0,
      fp.webdriver_detected ? 1 : 0,
      fp.created_at,
    );
  }
  getUserFingerprints(guildId, userId) {
    return this.db.prepare('SELECT * FROM invite_fingerprints WHERE guild_id=? AND user_id=? ORDER BY created_at DESC').all(guildId, userId);
  }
  findFingerprintCollisions(guildId, userId, { ipHash = null, subnetHash = null, deviceHash = null, browserTokenHash = null, subnetSinceMs = 0 } = {}) {
    const queryDistinctUsers = (column, value, extraClause = '', extraParams = []) => {
      if (!value) return [];
      return this.db.prepare(`SELECT DISTINCT user_id FROM invite_fingerprints WHERE guild_id=? AND user_id!=? AND ${column}=?${extraClause}`)
        .all(guildId, userId, value, ...extraParams).map(row => row.user_id);
    };
    return {
      ipMatches: queryDistinctUsers('ip_hash', ipHash),
      deviceMatches: queryDistinctUsers('device_hash', deviceHash),
      browserMatches: queryDistinctUsers('browser_token_hash', browserTokenHash),
      subnetMatches: queryDistinctUsers('subnet_hash', subnetHash, ' AND created_at >= ?', [subnetSinceMs]),
    };
  }
  createInviteChallenge(challenge) {
    this.db.prepare(`INSERT INTO invite_challenges(id,guild_id,user_id,kind,token_hash,answer_hash,attempts,issued_at,expires_at,consumed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      challenge.id,
      challenge.guild_id,
      challenge.user_id,
      challenge.kind,
      challenge.token_hash ?? null,
      challenge.answer_hash ?? null,
      Number(challenge.attempts ?? 0),
      challenge.issued_at,
      challenge.expires_at,
      challenge.consumed_at ?? null,
    );
    return this.getInviteChallenge(challenge.id);
  }
  getInviteChallenge(id) {
    return this.db.prepare('SELECT * FROM invite_challenges WHERE id=?').get(id);
  }
  getLatestActiveChallenge(guildId, userId, kind) {
    return this.db.prepare('SELECT * FROM invite_challenges WHERE guild_id=? AND user_id=? AND kind=? AND consumed_at IS NULL ORDER BY issued_at DESC LIMIT 1')
      .get(guildId, userId, kind);
  }
  incrementChallengeAttempts(id) {
    this.db.prepare('UPDATE invite_challenges SET attempts = attempts + 1 WHERE id=?').run(id);
    return this.getInviteChallenge(id);
  }
  consumeInviteChallenge(id, now = Date.now()) {
    const result = this.db.prepare('UPDATE invite_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at >= ?')
      .run(now, id, now);
    return result.changes === 1;
  }
  cleanExpiredChallenges(now = Date.now()) {
    this.db.prepare('DELETE FROM invite_challenges WHERE expires_at < ?').run(now);
  }
  isBlacklisted(guildId, targetType, targetValue) {
    return Boolean(this.db.prepare('SELECT 1 FROM invite_blacklist WHERE guild_id=? AND target_type=? AND target_value=?')
      .get(guildId, targetType, targetValue));
  }
  setBlacklist(guildId, targetType, targetValue, { reason = null, addedBy = null } = {}) {
    this.db.prepare(`INSERT INTO invite_blacklist(guild_id,target_type,target_value,reason,added_by,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(guild_id,target_type,target_value) DO UPDATE SET
        reason=excluded.reason, added_by=excluded.added_by, created_at=excluded.created_at`)
      .run(guildId, targetType, targetValue, reason ?? null, addedBy ?? null, Date.now());
  }
  removeBlacklist(guildId, targetType, targetValue) {
    const result = this.db.prepare('DELETE FROM invite_blacklist WHERE guild_id=? AND target_type=? AND target_value=?')
      .run(guildId, targetType, targetValue);
    return result.changes > 0;
  }
  logInviteAudit({ guildId, eventType, userId = null, inviterId = null, actorId = null, details = {} }) {
    this.db.prepare(`INSERT INTO invite_audit_log(guild_id,event_type,user_id,inviter_id,actor_id,details_json,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(guildId, eventType, userId ?? null, inviterId ?? null, actorId ?? null, JSON.stringify(details || {}), Date.now());
  }
  getCachedIpVerdict(ipHash, now = Date.now()) {
    if (!ipHash) return null;
    const row = this.db.prepare('SELECT * FROM invite_ip_cache WHERE ip_hash=? AND expires_at > ?').get(ipHash, now);
    if (!row) return null;
    return {
      checked: true,
      isVpnOrProxy: Boolean(row.is_vpn_or_proxy),
      provider: row.provider,
      score: Number(row.score || 0),
      asnOrg: row.asn_org ?? null,
      error: null,
      cached: true,
    };
  }
  setCachedIpVerdict({ ipHash, isVpnOrProxy, provider, score = 0, asnOrg = null, checkedAt = Date.now(), expiresAt }) {
    if (!ipHash) return;
    this.db.prepare(`INSERT INTO invite_ip_cache(ip_hash,is_vpn_or_proxy,provider,score,asn_org,checked_at,expires_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(ip_hash) DO UPDATE SET
        is_vpn_or_proxy=excluded.is_vpn_or_proxy, provider=excluded.provider, score=excluded.score,
        asn_org=excluded.asn_org, checked_at=excluded.checked_at, expires_at=excluded.expires_at`)
      .run(ipHash, isVpnOrProxy ? 1 : 0, provider, Number(score || 0), asnOrg ?? null, checkedAt, expiresAt);
    this.db.prepare('DELETE FROM invite_ip_cache WHERE expires_at <= ?').run(checkedAt);
  }
  close() { this.db.close(); }
}
