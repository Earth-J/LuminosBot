import { UserError } from './domain.js';

const TOKEN_REFRESH_MS = 7 * 3_600_000;
const REQUEST_TIMEOUT_MS = 10_000;

function extractErrorCode(data) {
  if (!data || typeof data !== 'object') return '';
  return String(data.error || data.detail?.error || data.detail || '').trim();
}

function mapServerError(status, code) {
  switch (code) {
    case 'INVALID_CREDENTIALS':
      return 'ชื่อผู้ใช้หรือรหัสผ่านของ Key Server ไม่ถูกต้อง (ตรวจ KEY_SERVER_USERNAME / KEY_SERVER_PASSWORD) / Invalid Key Server credentials.';
    case 'TOO_MANY_ATTEMPTS':
      return 'ล็อกอิน Key Server ผิดเกินกำหนด ถูกล็อกชั่วคราว 15 นาที / Too many login attempts; Key Server locked this IP for 15 minutes.';
    case 'ADMIN_UNAUTHORIZED':
      return 'Session ของ Key Server หมดอายุหรือไม่ถูกต้อง / Key Server admin session unauthorized.';
    case 'KEY_NOT_FOUND':
      return 'ไม่พบ Key ID นี้ในระบบ / Key ID not found.';
    case 'CANNOT_EXTEND_REVOKED':
      return 'Key นี้ถูกระงับ (revoked) อยู่ ไม่สามารถต่ออายุได้ (ใช้ unrevoke ก่อน) / Cannot extend a revoked key.';
    case 'TRIAL_RESET_DISABLED':
      return 'Key ทดลอง 1 ชั่วโมงไม่อนุญาตให้รีเซ็ต HWID (ใช้ force:true หากต้องการบังคับ) / Trial keys cannot reset HWID unless force is true.';
    case 'RESET_LIMIT_REACHED':
      return 'Key นี้ใช้โควตารีเซ็ต HWID ครบแล้ว (ใช้ increase_max หรือ force:true) / HWID reset limit reached.';
    default:
      if (status === 429) return 'ส่งคำขอไปยัง Key Server ถี่เกินไป กรุณารอสักครู่ / Rate limited by Key Server.';
      return `Key Server ตอบกลับผิดพลาด (HTTP ${status}${code ? `: ${code}` : ''})`;
  }
}

export class KeyServerClient {
  constructor({ baseUrl, username, password, product = 'luminos-pp', fetchImpl = fetch, now = () => Date.now() }) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.username = String(username || '').trim();
    this.password = String(password || '');
    this.product = String(product || 'luminos-pp').trim() || 'luminos-pp';
    this.fetch = fetchImpl;
    this.now = now;
    this.token = null;
    this.expiresAt = 0;
    this.loginPromise = null;
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.username && this.password);
  }

  clearToken() {
    this.token = null;
    this.expiresAt = 0;
  }

  async ensureToken() {
    if (!this.isConfigured()) {
      throw new UserError(
        'ยังไม่ได้ตั้งค่าบัญชีแอดมิน Key Server (ตั้งค่า KEY_SERVER_USERNAME และ KEY_SERVER_PASSWORD ใน .env หรือ Host Variables) / Key Server credentials are not configured.',
      );
    }
    if (this.token && this.now() < this.expiresAt) return this.token;
    if (!this.loginPromise) {
      this.loginPromise = this.login().finally(() => {
        this.loginPromise = null;
      });
    }
    return this.loginPromise;
  }

  async login() {
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}/v1/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: this.username, password: this.password }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new UserError(`เชื่อมต่อ Key Server ไม่สำเร็จ: ${error.message} / Cannot reach Key Server.`);
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.token) {
      this.clearToken();
      throw new UserError(mapServerError(response.status, extractErrorCode(data)));
    }

    this.token = String(data.token);
    this.expiresAt = this.now() + TOKEN_REFRESH_MS;
    return this.token;
  }

  async request(path, { method = 'GET', body } = {}, allowReauth = true) {
    const token = await this.ensureToken();
    const headers = { authorization: `Bearer ${token}` };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, init);
    } catch (error) {
      throw new UserError(`เชื่อมต่อ Key Server ไม่สำเร็จ: ${error.message} / Cannot reach Key Server.`);
    }

    if (response.status === 401 && allowReauth) {
      this.clearToken();
      return this.request(path, { method, body }, false);
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new UserError(mapServerError(response.status, extractErrorCode(data)));
    }
    return data;
  }

  createKeys({
    count = 1,
    durationHours,
    planName,
    product = this.product,
    maxHwidResets = 2,
    note = '',
    isTrial = null,
  }) {
    const payload = {
      count: Number(count),
      duration_hours: Number(durationHours),
      plan_name: String(planName || 'Standard').slice(0, 48),
      product: String(product || this.product).slice(0, 48),
      max_hwid_resets: Number(maxHwidResets),
      note: String(note || '').slice(0, 200),
    };
    if (typeof isTrial === 'boolean') payload.is_trial = isTrial;
    return this.request('/v1/admin/keys', { method: 'POST', body: payload });
  }

  listKeys({ status = '', q = '', limit = 15, offset = 0 } = {}) {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (q) params.set('q', q);
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    return this.request(`/v1/admin/keys?${params.toString()}`);
  }

  getStats() {
    return this.request('/v1/admin/stats');
  }

  revokeKey(keyId, { reason = 'revoked_via_discord' } = {}) {
    return this.request(`/v1/admin/keys/${Number(keyId)}/revoke`, {
      method: 'POST',
      body: { reason: String(reason || 'revoked_via_discord').slice(0, 200) },
    });
  }

  unrevokeKey(keyId) {
    return this.request(`/v1/admin/keys/${Number(keyId)}/unrevoke`, { method: 'POST' });
  }

  extendKey(keyId, { addHours, reason = 'extended_via_discord' }) {
    return this.request(`/v1/admin/keys/${Number(keyId)}/extend`, {
      method: 'POST',
      body: {
        add_hours: Number(addHours),
        reason: String(reason || 'extended_via_discord').slice(0, 200),
      },
    });
  }

  resetHwid(keyId, { reason = 'hwid_reset_via_discord', force = false, increaseMaxBy = null } = {}) {
    const body = {
      reason: String(reason || 'hwid_reset_via_discord').slice(0, 200),
      force: Boolean(force),
    };
    if (increaseMaxBy !== null && increaseMaxBy !== undefined) {
      body.increase_max_by = Number(increaseMaxBy);
    }
    return this.request(`/v1/admin/keys/${Number(keyId)}/reset-hwid`, {
      method: 'POST',
      body,
    });
  }
}
