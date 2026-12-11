import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ticketColumns = new Set(['channel_id', 'control_message_id', 'status', 'amount_satang', 'payment_method', 'payment_message_id', 'license_id', 'license_label', 'license_days', 'paid_at', 'closed_at', 'close_previous_status', 'closing_by', 'dm_sent', 'dm_error', 'review_rating', 'review_message_id']);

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
  close() { this.db.close(); }
}
