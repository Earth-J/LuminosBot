import net from 'node:net';
import { normalizeIp } from './invite-risk.js';

export function isPrivateOrLoopbackIp(ip) {
  const clean = normalizeIp(ip).toLowerCase();
  if (!clean) return true;
  if (clean === '::1' || clean === 'localhost' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
    return true;
  }
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export async function verifyTurnstile({ token, ip, secretKey, fetchImpl = fetch }) {
  if (!secretKey) return { checked: false, success: true };
  if (!token) return { checked: true, success: false, error: 'missing_turnstile_token' };
  const body = new URLSearchParams({
    secret: secretKey,
    response: String(token),
  });
  if (ip && !isPrivateOrLoopbackIp(ip)) body.set('remoteip', normalizeIp(ip));
  const response = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    return { checked: true, success: false, error: `turnstile_http_${response.status}` };
  }
  const data = await response.json();
  return {
    checked: true,
    success: Boolean(data?.success),
    error: data?.success ? null : (data?.['error-codes']?.[0] || 'turnstile_failed'),
  };
}

export async function checkIpIntelligence({ ip, config, fetchImpl = fetch }) {
  const cleanIp = normalizeIp(ip);
  if (!cleanIp || isPrivateOrLoopbackIp(cleanIp)) {
    return { checked: false, isVpnOrProxy: false, provider: 'private', score: 0, asnOrg: null, error: null };
  }

  const verifyCfg = config?.verify || {};
  if (verifyCfg.proxycheckApiKey) {
    try {
      const url = `https://proxycheck.io/v2/${encodeURIComponent(cleanIp)}?key=${encodeURIComponent(verifyCfg.proxycheckApiKey)}&vpn=1&asn=1&risk=1`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data = await res.json();
        const entry = data?.[cleanIp];
        if (entry && typeof entry === 'object') {
          const type = String(entry.type || '');
          const risk = Number(entry.risk || 0);
          const flagged = entry.proxy === 'yes'
            || ['VPN', 'TOR', 'Compromised Server', 'Hosting'].includes(type)
            || risk >= 66;
          return {
            checked: true,
            isVpnOrProxy: flagged,
            provider: 'proxycheck',
            score: risk,
            asnOrg: entry.provider || entry.organisation || entry.asn || null,
            error: null,
          };
        }
      }
    } catch (error) {
      return { checked: false, isVpnOrProxy: false, provider: 'proxycheck', score: 0, asnOrg: null, error: error.message };
    }
  }

  if (verifyCfg.ipqsApiKey) {
    try {
      const url = `https://ipqualityscore.com/api/json/ip/${encodeURIComponent(verifyCfg.ipqsApiKey)}/${encodeURIComponent(cleanIp)}?strictness=1&allow_public_access_points=true`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data = await res.json();
        if (data?.success !== false) {
          const score = Number(data?.fraud_score || 0);
          const flagged = Boolean(data?.vpn || data?.proxy || data?.tor || data?.bot_status || score >= 75);
          return {
            checked: true,
            isVpnOrProxy: flagged,
            provider: 'ipqs',
            score,
            asnOrg: data?.ISP || data?.organization || null,
            error: null,
          };
        }
      }
    } catch (error) {
      return { checked: false, isVpnOrProxy: false, provider: 'ipqs', score: 0, asnOrg: null, error: error.message };
    }
  }

  if (verifyCfg.iphubApiKey) {
    try {
      const url = `http://v2.api.iphub.info/ip/${encodeURIComponent(cleanIp)}`;
      const res = await fetchImpl(url, {
        headers: { 'X-Key': verifyCfg.iphubApiKey },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        const block = Number(data?.block || 0);
        return {
          checked: true,
          isVpnOrProxy: block === 1,
          provider: 'iphub',
          score: block === 1 ? 90 : block === 2 ? 50 : 0,
          asnOrg: data?.isp || null,
          error: null,
        };
      }
    } catch (error) {
      return { checked: false, isVpnOrProxy: false, provider: 'iphub', score: 0, asnOrg: null, error: error.message };
    }
  }

  return { checked: false, isVpnOrProxy: false, provider: 'none', score: 0, asnOrg: null, error: null };
}

export async function exchangeDiscordOAuth({ code, redirectUri, clientId, clientSecret, fetchImpl = fetch }) {
  const tokenRes = await fetchImpl('https://discord.com/api/v10/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!tokenRes.ok) {
    throw new Error(`Discord OAuth token exchange failed (${tokenRes.status})`);
  }
  const tokenData = await tokenRes.json();
  if (!tokenData?.access_token) {
    throw new Error('Discord OAuth did not return an access token');
  }
  const meRes = await fetchImpl('https://discord.com/api/v10/users/@me', {
    headers: { authorization: `Bearer ${tokenData.access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!meRes.ok) {
    throw new Error(`Discord OAuth user lookup failed (${meRes.status})`);
  }
  const user = await meRes.json();
  return {
    id: String(user.id),
    username: String(user.username || ''),
    verified: Boolean(user.verified),
  };
}
