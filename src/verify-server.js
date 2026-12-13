import http from 'node:http';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { getOrCreateInviteSecret } from './invite-config.js';
import { hashSignal, normalizeIp, signVerifyToken, verifyPowSolution, verifySignedToken } from './invite-risk.js';
import { exchangeDiscordOAuth, verifyTurnstile } from './invite-intel.js';

const POW_DIFFICULTY = 4;
const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;

export function extractClientIp(req, trustProxy = 'false') {
  const mode = String(trustProxy || 'false').toLowerCase();
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  if (mode === 'false') return remote;
  if (mode === 'cloudflare') {
    const cfIp = normalizeIp(req.headers['cf-connecting-ip'] || '');
    if (net.isIP(cfIp)) return cfIp;
  }
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(part => normalizeIp(part))
    .filter(part => net.isIP(part));
  if (!forwarded.length) return remote;
  if (mode === 'true') return forwarded[forwarded.length - 1];
  const hops = Number(mode);
  if (Number.isInteger(hops) && hops >= 1) {
    const idx = Math.max(0, forwarded.length - hops);
    return forwarded[idx];
  }
  return remote;
}

function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  const result = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try { result[key] = decodeURIComponent(val); }
    catch { result[key] = val; }
  }
  return result;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function securityHeaders(turnstileSiteKey, contentType) {
  const csp = turnstileSiteKey
    ? "default-src 'none'; script-src 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; connect-src 'self';"
    : "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self';";
  return {
    'Content-Type': contentType,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp,
  };
}

function renderStatusHtml({ title, heading, bodyTh, bodyEn, ok = false, turnstileSiteKey = '' }) {
  return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0e14; color: #e5e7eb; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }
    .card { width: 100%; max-width: 460px; background: #131823; border: 1px solid #232c3d; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${ok ? '#4ade80' : '#f87171'}; }
    p { margin: 8px 0; line-height: 1.55; color: #cbd5e1; font-size: 14px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(bodyTh)}</p>
    <p>${escapeHtml(bodyEn)}</p>
  </main>
</body>
</html>`;
}

function renderVerifyHtml({ shopName, token, nonce, turnstileSiteKey, oauthVerified }) {
  const safeShop = escapeHtml(shopName || 'Luminos');
  const safeToken = escapeHtml(token);
  const safeNonce = escapeHtml(nonce);
  const safeSiteKey = escapeHtml(turnstileSiteKey || '');
  return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Verify Account · ${safeShop}</title>
  ${turnstileSiteKey ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : ''}
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: radial-gradient(circle at top, #182236, #0b0e14 65%); color: #f1f5f9; font-family: system-ui, -apple-system, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 480px; background: #131823; border: 1px solid #263145; border-radius: 16px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #1e293b; color: #93c5fd; font-size: 12px; font-weight: 600; margin-bottom: 12px; }
    h1 { margin: 0 0 8px; font-size: 21px; }
    .sub { margin: 0 0 18px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
    .box { background: #0f141e; border: 1px solid #1f293a; border-radius: 10px; padding: 14px; margin-bottom: 16px; font-size: 13px; color: #cbd5e1; }
    .btn { width: 100%; border: 0; border-radius: 10px; padding: 13px 16px; font-size: 15px; font-weight: 600; cursor: pointer; background: #22c55e; color: #052e16; transition: opacity .15s; }
    .btn:disabled { opacity: .55; cursor: not-allowed; }
    .status { margin-top: 14px; font-size: 13.5px; line-height: 1.5; min-height: 22px; color: #cbd5e1; }
    .ok { color: #4ade80; }
    .err { color: #f87171; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${safeShop} · Security Check</div>
    <h1>ยืนยันตัวตน / Account Verification</h1>
    <p class="sub">
      ระบบตรวจสอบความปลอดภัยเพื่อป้องกันบัญชีปลอมและบอต<br />
      One-time verification to protect against alt accounts and automated farming.
    </p>
    ${oauthVerified !== null ? `<div class="box">Discord Identity: Verified (${oauthVerified ? 'Email Verified' : 'Email Unverified'})</div>` : ''}
    ${turnstileSiteKey
      ? `<div class="box"><div class="cf-turnstile" data-sitekey="${safeSiteKey}" data-theme="dark"></div></div>`
      : `<div class="box" id="powBox">กำลังเตรียมรหัสความปลอดภัย... / Preparing security check...</div>`}
    <button class="btn" id="verifyBtn" type="button" disabled>รอสักครู่... / Initializing...</button>
    <div class="status" id="statusMsg"></div>
  </main>
  <script>
    (function () {
      const TOKEN = ${JSON.stringify(safeToken)};
      const NONCE = ${JSON.stringify(safeNonce)};
      const USE_TURNSTILE = ${JSON.stringify(Boolean(turnstileSiteKey))};
      const DIFFICULTY = ${POW_DIFFICULTY};
      const loadedAt = Date.now();
      let pointerMoved = false;
      let powSolution = null;

      window.addEventListener('pointerdown', () => { pointerMoved = true; }, { once: true });
      window.addEventListener('keydown', () => { pointerMoved = true; }, { once: true });

      async function sha256Hex(text) {
        const bytes = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      }

      async function solvePow() {
        const prefix = '0'.repeat(DIFFICULTY);
        let i = 0;
        while (true) {
          const hex = await sha256Hex(NONCE + ':' + i);
          if (hex.startsWith(prefix)) return String(i);
          i++;
          if (i % 400 === 0) await new Promise(r => setTimeout(r, 0));
        }
      }

      function getCanvasFingerprint() {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 240; canvas.height = 60;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#142033'; ctx.fillRect(0, 0, 240, 60);
          ctx.font = '16px sans-serif'; ctx.fillStyle = '#4ade80';
          ctx.fillText('Luminos-Check-v1', 10, 32);
          ctx.strokeStyle = '#60a5fa'; ctx.beginPath(); ctx.arc(190, 30, 18, 0, Math.PI * 2); ctx.stroke();
          return canvas.toDataURL();
        } catch { return 'no-canvas'; }
      }

      function getWebGLFingerprint() {
        try {
          const c = document.createElement('canvas');
          const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
          if (!gl) return 'no-webgl';
          const dbg = gl.getExtension('WEBGL_debug_renderer_info');
          if (!dbg) return String(gl.getParameter(gl.RENDERER) || 'webgl');
          return gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) + '|' + gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        } catch { return 'no-webgl'; }
      }

      function getOrCreateLocalToken() {
        const key = 'lum_browser_id_v1';
        try {
          let existing = localStorage.getItem(key);
          if (!existing) {
            const arr = new Uint8Array(18);
            crypto.getRandomValues(arr);
            existing = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
            localStorage.setItem(key, existing);
          }
          return existing;
        } catch { return ''; }
      }

      async function getOrCreateIdbToken(fallback) {
        return new Promise((resolve) => {
          try {
            const req = indexedDB.open('lum_sec_db', 1);
            req.onupgradeneeded = () => {
              if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
            };
            req.onerror = () => resolve(fallback);
            req.onsuccess = () => {
              try {
                const db = req.result;
                const tx = db.transaction('kv', 'readwrite');
                const store = tx.objectStore('kv');
                const g = store.get('id');
                g.onsuccess = () => {
                  if (g.result) { resolve(String(g.result)); return; }
                  const val = fallback || String(Math.random()).slice(2);
                  store.put(val, 'id');
                  resolve(val);
                };
                g.onerror = () => resolve(fallback);
              } catch { resolve(fallback); }
            };
          } catch { resolve(fallback); }
        });
      }

      async function collectDeviceHash() {
        const payload = [
          navigator.platform || '',
          navigator.hardwareConcurrency || 0,
          navigator.deviceMemory || 0,
          screen.width + 'x' + screen.height + 'x' + screen.colorDepth + '@' + (window.devicePixelRatio || 1),
          Intl.DateTimeFormat().resolvedOptions().timeZone || '',
          (navigator.languages || [navigator.language || '']).join(','),
          getCanvasFingerprint(),
          getWebGLFingerprint(),
        ].join('||');
        return sha256Hex(payload);
      }

      const btn = document.getElementById('verifyBtn');
      const statusMsg = document.getElementById('statusMsg');
      const powBox = document.getElementById('powBox');

      async function init() {
        if (!USE_TURNSTILE) {
          powSolution = await solvePow();
          if (powBox) powBox.textContent = 'รหัสความปลอดภัยพร้อมแล้ว / Security proof ready';
        }
        btn.disabled = false;
        btn.textContent = 'ยืนยันตัวตน / Verify Now';
      }

      btn.addEventListener('click', async () => {
        btn.disabled = true;
        statusMsg.className = 'status';
        statusMsg.textContent = 'กำลังตรวจสอบ... / Verifying...';
        try {
          const turnstileInput = document.querySelector('input[name="cf-turnstile-response"]');
          const turnstileToken = turnstileInput ? turnstileInput.value : '';
          if (USE_TURNSTILE && !turnstileToken) {
            throw new Error('กรุณาทำ Cloudflare check ก่อนกดยืนยัน / Please complete the security check first.');
          }
          const localToken = getOrCreateLocalToken();
          const persistentToken = await getOrCreateIdbToken(localToken);
          const deviceHash = await collectDeviceHash();
          const webdriverDetected = Boolean(
            navigator.webdriver || window.__nightmare || window._phantom || window.callPhantom
          );
          const res = await fetch('/api/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: TOKEN,
              powSolution,
              turnstileToken,
              deviceHash,
              clientBrowserToken: persistentToken || localToken,
              webdriverDetected,
              elapsedMs: Date.now() - loadedAt,
              interacted: pointerMoved,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.messageTh || data.error || 'Verification failed');
          }
          statusMsg.className = 'status ok';
          statusMsg.textContent = data.messageTh + ' · ' + data.messageEn;
          btn.textContent = 'ดำเนินการเสร็จสิ้น / Completed';
        } catch (err) {
          statusMsg.className = 'status err';
          statusMsg.textContent = err.message || 'เกิดข้อผิดพลาด';
          btn.disabled = false;
        }
      });

      init();
    })();
  </script>
</body>
</html>`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createVerifyServer({ config, store, inviteService, intel = { verifyTurnstile, exchangeDiscordOAuth } }) {
  const rateBuckets = new Map();
  const verifyCfg = config?.verify || {};

  function checkRateLimit(ip) {
    const now = Date.now();
    if (rateBuckets.size > 5000) {
      for (const [key, list] of rateBuckets) {
        const kept = list.filter(ts => now - ts < RATE_WINDOW_MS);
        if (kept.length) rateBuckets.set(key, kept);
        else rateBuckets.delete(key);
      }
    }
    const key = ip || 'unknown';
    const recent = (rateBuckets.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX) return false;
    recent.push(now);
    rateBuckets.set(key, recent);
    return true;
  }

  function send(res, status, contentType, body, extraHeaders = {}) {
    res.writeHead(status, { ...securityHeaders(verifyCfg.turnstileSiteKey, contentType), ...extraHeaders });
    res.end(body);
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    send(res, status, 'application/json; charset=utf-8', JSON.stringify(data), extraHeaders);
  }

  const server = http.createServer(async (req, res) => {
    const ip = extractClientIp(req, verifyCfg.trustProxy);
    try {
      const url = new URL(req.url || '/', 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      if (!checkRateLimit(ip)) {
        return sendJson(res, 429, { ok: false, error: 'Too many requests', messageTh: 'ส่งคำขอถี่เกินไป กรุณารอสักครู่' });
      }

      const secret = getOrCreateInviteSecret(config, store);
      const cookies = parseCookies(req);
      const isHttps = String(verifyCfg.publicUrl || '').startsWith('https://');
      const cookieFlags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}${isHttps ? '; Secure' : ''}`;

      if (req.method === 'GET' && url.pathname === '/verify') {
        const token = url.searchParams.get('t') || '';
        const payload = verifySignedToken(secret, token);
        const challenge = payload?.cid ? store.getInviteChallenge(payload.cid) : null;
        if (!payload || !challenge || challenge.kind !== 'web' || challenge.consumed_at
          || challenge.expires_at < Date.now()
          || challenge.token_hash !== hashSignal(secret, 'challenge_token', token)) {
          return send(res, 400, 'text/html; charset=utf-8', renderStatusHtml({
            title: 'Invalid Link',
            heading: 'ลิงก์หมดอายุหรือถูกใช้แล้ว / Link Expired or Used',
            bodyTh: 'กรุณากลับไปกดปุ่ม Verify Account ใน Discord เพื่อรับลิงก์ใหม่',
            bodyEn: 'Please click Verify Account in Discord again to generate a fresh link.',
          }));
        }

        let oauthVerified = null;
        if (verifyCfg.discordClientId && verifyCfg.discordClientSecret && verifyCfg.publicUrl) {
          const oauthProof = cookies.lum_oauth ? verifySignedToken(secret, cookies.lum_oauth) : null;
          if (!oauthProof || oauthProof.cid !== challenge.id || oauthProof.uid !== challenge.user_id) {
            const state = signVerifyToken(secret, {
              cid: challenge.id,
              t: token,
              exp: Math.min(challenge.expires_at, Date.now() + 10 * 60_000),
            });
            const redirectUri = `${verifyCfg.publicUrl}/oauth/callback`;
            const authUrl = `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(verifyCfg.discordClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent('identify email')}&state=${encodeURIComponent(state)}`;
            res.writeHead(302, { Location: authUrl, 'Cache-Control': 'no-store' });
            return res.end();
          }
          oauthVerified = Boolean(oauthProof.verified);
        }

        const extraHeaders = {};
        const existingCookie = cookies.lum_dev ? verifySignedToken(secret, cookies.lum_dev) : null;
        if (!existingCookie?.bt) {
          const signedDev = signVerifyToken(secret, { bt: randomBytes(24).toString('hex') });
          extraHeaders['Set-Cookie'] = `lum_dev=${encodeURIComponent(signedDev)}; ${cookieFlags}`;
        }

        return send(res, 200, 'text/html; charset=utf-8', renderVerifyHtml({
          shopName: config.shopName,
          token,
          nonce: payload.nonce,
          turnstileSiteKey: verifyCfg.turnstileSiteKey,
          oauthVerified,
        }), extraHeaders);
      }

      if (req.method === 'GET' && url.pathname === '/oauth/callback') {
        if (!verifyCfg.discordClientId || !verifyCfg.discordClientSecret || !verifyCfg.publicUrl) {
          return send(res, 404, 'text/plain; charset=utf-8', 'Not configured');
        }
        const stateToken = url.searchParams.get('state') || '';
        const code = url.searchParams.get('code') || '';
        const state = verifySignedToken(secret, stateToken);
        const challenge = state?.cid ? store.getInviteChallenge(state.cid) : null;
        if (!state || !code || !challenge || challenge.consumed_at || challenge.expires_at < Date.now()) {
          return send(res, 400, 'text/html; charset=utf-8', renderStatusHtml({
            title: 'OAuth Expired',
            heading: 'คำขอยืนยันหมดอายุ / OAuth Session Expired',
            bodyTh: 'กรุณากลับไปกด Verify Account ใน Discord ใหม่อีกครั้ง',
            bodyEn: 'Please restart verification from Discord.',
          }));
        }
        const oauthUser = await intel.exchangeDiscordOAuth({
          code,
          redirectUri: `${verifyCfg.publicUrl}/oauth/callback`,
          clientId: verifyCfg.discordClientId,
          clientSecret: verifyCfg.discordClientSecret,
        });
        if (oauthUser.id !== challenge.user_id) {
          store.logInviteAudit({
            guildId: challenge.guild_id,
            eventType: 'oauth_user_mismatch',
            userId: challenge.user_id,
            details: { oauthUserId: oauthUser.id },
          });
          return send(res, 403, 'text/html; charset=utf-8', renderStatusHtml({
            title: 'Account Mismatch',
            heading: 'บัญชี Discord ไม่ตรงกัน / Discord Account Mismatch',
            bodyTh: 'บัญชีที่ล็อกอินในเบราว์เซอร์ไม่ตรงกับบัญชีที่กดปุ่มยืนยันตัวตนในเซิร์ฟเวอร์',
            bodyEn: 'The logged-in Discord account does not match the member who requested verification.',
          }));
        }
        const oauthProof = signVerifyToken(secret, {
          cid: challenge.id,
          uid: challenge.user_id,
          verified: oauthUser.verified,
          exp: challenge.expires_at,
        });
        res.writeHead(302, {
          Location: `/verify?t=${encodeURIComponent(state.t)}`,
          'Set-Cookie': `lum_oauth=${encodeURIComponent(oauthProof)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=900${isHttps ? '; Secure' : ''}`,
          'Cache-Control': 'no-store',
        });
        return res.end();
      }

      if (req.method === 'POST' && url.pathname === '/api/verify') {
        const body = await readJsonBody(req);
        const token = String(body.token || '');
        const payload = verifySignedToken(secret, token);
        const challenge = payload?.cid ? store.getInviteChallenge(payload.cid) : null;

        if (!payload || !challenge || challenge.kind !== 'web' || challenge.consumed_at
          || challenge.expires_at < Date.now()
          || challenge.token_hash !== hashSignal(secret, 'challenge_token', token)) {
          return sendJson(res, 400, {
            ok: false,
            error: 'invalid_challenge',
            messageTh: 'ลิงก์ยืนยันตัวตนหมดอายุหรือถูกใช้ไปแล้ว',
            messageEn: 'Verification link expired or already used.',
          });
        }

        if (Number(body.elapsedMs || 0) < 800) {
          return sendJson(res, 400, {
            ok: false,
            error: 'too_fast',
            messageTh: 'ส่งคำขอเร็วผิดปกติ กรุณาลองอีกครั้ง',
            messageEn: 'Submitted too quickly. Please try again.',
          });
        }

        let turnstilePassed = false;
        let powPassed = false;
        if (verifyCfg.turnstileSiteKey && verifyCfg.turnstileSecretKey) {
          const tsResult = await intel.verifyTurnstile({
            token: body.turnstileToken,
            ip,
            secretKey: verifyCfg.turnstileSecretKey,
          });
          if (!tsResult.success) {
            return sendJson(res, 400, {
              ok: false,
              error: tsResult.error || 'turnstile_failed',
              messageTh: 'การตรวจสอบ Cloudflare ไม่ผ่าน กรุณาลองใหม่',
              messageEn: 'Cloudflare check failed. Please retry.',
            });
          }
          turnstilePassed = true;
        } else {
          if (!verifyPowSolution(payload.nonce, body.powSolution, POW_DIFFICULTY)) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_pow',
              messageTh: 'รหัสความปลอดภัยไม่ถูกต้อง กรุณารีเฟรชหน้าเว็บ',
              messageEn: 'Security proof invalid. Please reload the page.',
            });
          }
          powPassed = true;
        }

        let oauthEmailVerified = null;
        if (verifyCfg.discordClientId && verifyCfg.discordClientSecret && verifyCfg.publicUrl) {
          const oauthProof = cookies.lum_oauth ? verifySignedToken(secret, cookies.lum_oauth) : null;
          if (!oauthProof || oauthProof.cid !== challenge.id || oauthProof.uid !== challenge.user_id) {
            return sendJson(res, 403, {
              ok: false,
              error: 'oauth_required',
              messageTh: 'กรุณายืนยันตัวตนผ่าน Discord OAuth ให้เรียบร้อยก่อน',
              messageEn: 'Discord OAuth confirmation is required.',
            });
          }
          oauthEmailVerified = Boolean(oauthProof.verified);
        }

        const devCookie = cookies.lum_dev ? verifySignedToken(secret, cookies.lum_dev) : null;
        const browserToken = devCookie?.bt || (body.clientBrowserToken ? `client:${String(body.clientBrowserToken).slice(0, 128)}` : '');
        const deviceHash = typeof body.deviceHash === 'string' && /^[a-f0-9]{32,128}$/i.test(body.deviceHash)
          ? body.deviceHash.toLowerCase()
          : '';

        const result = await inviteService.completeWebVerification({
          challengeId: challenge.id,
          ip,
          deviceHash,
          browserToken,
          webdriverDetected: Boolean(body.webdriverDetected),
          turnstilePassed,
          powPassed,
          oauthEmailVerified,
        });

        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (error) {
      const code = error?.statusCode || 500;
      if (code >= 500) console.error('Verify server error:', error);
      return sendJson(res, code, {
        ok: false,
        error: error.message || 'Server error',
        messageTh: 'เกิดข้อผิดพลาด กรุณาลองใหม่ภายหลัง',
      });
    }
  });

  return server;
}
