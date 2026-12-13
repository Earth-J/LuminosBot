import net from 'node:net';
import { normalizeIp } from './invite-risk.js';

const IP_CACHE_TTL_MS = 24 * 3_600_000;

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

async function queryProxyCheck(cleanIp, apiKey, fetchImpl) {
  const url = `https://proxycheck.io/v2/${encodeURIComponent(cleanIp)}?key=${encodeURIComponent(apiKey)}&vpn=1&asn=1&risk=1`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`proxycheck HTTP ${res.status}`);
  const data = await res.json();
  if (data?.status === 'error' || data?.status === 'denied') {
    throw new Error(data.message || `proxycheck ${data.status}`);
  }
  const entry = data?.[cleanIp];
  if (!entry || typeof entry !== 'object') throw new Error('proxycheck missing IP entry');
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
    cached: false,
  };
}

async function queryIpApiIs(cleanIp, apiKey, fetchImpl) {
  const url = `https://api.ipapi.is/?q=${encodeURIComponent(cleanIp)}&key=${encodeURIComponent(apiKey)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`ipapi.is HTTP ${res.status}`);
  const data = await res.json();
  if (data?.error) throw new Error(String(data.error));
  const flagged = Boolean(data?.is_vpn || data?.is_proxy || data?.is_tor || data?.is_datacenter || data?.is_abuser);
  return {
    checked: true,
    isVpnOrProxy: flagged,
    provider: 'ipapi.is',
    score: flagged ? 85 : 0,
    asnOrg: data?.asn?.org || data?.company?.name || null,
    error: null,
    cached: false,
  };
}

async function queryIpqs(cleanIp, apiKey, fetchImpl) {
  const url = `https://ipqualityscore.com/api/json/ip/${encodeURIComponent(apiKey)}/${encodeURIComponent(cleanIp)}?strictness=1&allow_public_access_points=true`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`ipqs HTTP ${res.status}`);
  const data = await res.json();
  if (data?.success === false) throw new Error(data.message || 'ipqs failed');
  const score = Number(data?.fraud_score || 0);
  const flagged = Boolean(data?.vpn || data?.proxy || data?.tor || data?.bot_status || score >= 75);
  return {
    checked: true,
    isVpnOrProxy: flagged,
    provider: 'ipqs',
    score,
    asnOrg: data?.ISP || data?.organization || null,
    error: null,
    cached: false,
  };
}

async function queryIpHub(cleanIp, apiKey, fetchImpl) {
  const url = `http://v2.api.iphub.info/ip/${encodeURIComponent(cleanIp)}`;
  const res = await fetchImpl(url, {
    headers: { 'X-Key': apiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`iphub HTTP ${res.status}`);
  const data = await res.json();
  const block = Number(data?.block || 0);
  return {
    checked: true,
    isVpnOrProxy: block === 1,
    provider: 'iphub',
    score: block === 1 ? 90 : block === 2 ? 50 : 0,
    asnOrg: data?.isp || null,
    error: null,
    cached: false,
  };
}

export async function checkIpIntelligence({
  ip,
  ipHash = null,
  config,
  store = null,
  blocklist = null,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const cleanIp = normalizeIp(ip);
  if (!cleanIp || isPrivateOrLoopbackIp(cleanIp)) {
    return { checked: false, isVpnOrProxy: false, provider: 'private', score: 0, asnOrg: null, error: null, cached: false };
  }

  // Layer 1: Unlimited local offline CIDR blocklist (VPN / Datacenter / Tor / custom)
  if (blocklist) {
    const match = blocklist.check(cleanIp);
    if (match.matched) {
      return {
        checked: true,
        isVpnOrProxy: true,
        provider: `local:${match.source}`,
        score: 95,
        asnOrg: null,
        error: null,
        cached: false,
      };
    }
  }

  // Layer 2: 24-hour privacy-preserving SQLite cache keyed by salted ip_hash
  const ts = now();
  if (store && ipHash) {
    const cached = store.getCachedIpVerdict(ipHash, ts);
    if (cached) return cached;
  }

  // Layer 3: Multi-provider API waterfall (falls through on quota exhaustion or transient failure)
  const verifyCfg = config?.verify || {};
  const providers = [];
  if (verifyCfg.proxycheckApiKey) providers.push(() => queryProxyCheck(cleanIp, verifyCfg.proxycheckApiKey, fetchImpl));
  if (verifyCfg.ipapiIsApiKey) providers.push(() => queryIpApiIs(cleanIp, verifyCfg.ipapiIsApiKey, fetchImpl));
  if (verifyCfg.ipqsApiKey) providers.push(() => queryIpqs(cleanIp, verifyCfg.ipqsApiKey, fetchImpl));
  if (verifyCfg.iphubApiKey) providers.push(() => queryIpHub(cleanIp, verifyCfg.iphubApiKey, fetchImpl));

  let lastError = null;
  for (const runProvider of providers) {
    try {
      const verdict = await runProvider();
      if (store && ipHash) {
        store.setCachedIpVerdict({
          ipHash,
          isVpnOrProxy: verdict.isVpnOrProxy,
          provider: verdict.provider,
          score: verdict.score,
          asnOrg: verdict.asnOrg,
          checkedAt: ts,
          expiresAt: ts + IP_CACHE_TTL_MS,
        });
      }
      return verdict;
    } catch (error) {
      lastError = error.message;
    }
  }

  if (blocklist && blocklist.stats().totalRanges > 0) {
    return {
      checked: true,
      isVpnOrProxy: false,
      provider: 'local:clean',
      score: 0,
      asnOrg: null,
      error: lastError,
      cached: false,
    };
  }

  return { checked: false, isVpnOrProxy: false, provider: 'none', score: 0, asnOrg: null, error: lastError, cached: false };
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
