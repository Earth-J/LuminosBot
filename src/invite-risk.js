import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import net from 'node:net';

const DISCORD_EPOCH = 1420070400000n;
const CAPTCHA_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function snowflakeTimestamp(id) {
  if (!/^\d{17,20}$/.test(String(id || ''))) return null;
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

export function hashSignal(secret, scope, value) {
  if (!value) return null;
  return createHmac('sha256', String(secret))
    .update(`${scope}:${String(value)}`)
    .digest('hex');
}

export function normalizeIp(ip) {
  const raw = String(ip || '').trim();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) {
    const mapped = raw.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return raw;
}

export function extractSubnet(ip) {
  const clean = normalizeIp(ip);
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (version === 6) {
    const expanded = expandIpv6(clean);
    if (!expanded) return null;
    return `${expanded.slice(0, 3).join(':')}::/48`;
  }
  return null;
}

function expandIpv6(ip) {
  const [left, right] = ip.toLowerCase().split('::');
  if (ip.split('::').length > 2) return null;
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right ? right.split(':').filter(Boolean) : [];
  const missing = 8 - (leftParts.length + rightParts.length);
  if (missing < 0) return null;
  return [
    ...leftParts.map(p => p.padStart(4, '0')),
    ...Array.from({ length: missing }, () => '0000'),
    ...rightParts.map(p => p.padStart(4, '0')),
  ];
}

export function signVerifyToken(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', String(secret)).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySignedToken(secret, token, now = Date.now()) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = createHmac('sha256', String(secret)).update(encoded).digest();
  let actual;
  try {
    actual = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!data || typeof data !== 'object') return null;
    if (typeof data.exp === 'number' && data.exp < now) return null;
    return data;
  } catch {
    return null;
  }
}

export function verifyPowSolution(nonce, solution, difficulty = 4) {
  if (!nonce || solution === undefined || solution === null) return false;
  const solStr = String(solution);
  if (solStr.length > 64) return false;
  const digest = createHash('sha256').update(`${nonce}:${solStr}`).digest('hex');
  return digest.startsWith('0'.repeat(difficulty));
}

function normalizeHandle(name) {
  return String(name || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u0E00-\u0E7F]/g, '')
    .replace(/\d+$/g, '');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[b.length];
}

export function usernameSimilarity(a, b) {
  const na = normalizeHandle(a);
  const nb = normalizeHandle(b);
  if (na.length < 3 || nb.length < 3) return 0;
  const maxLen = Math.max(na.length, nb.length);
  return 1 - levenshtein(na, nb) / maxLen;
}

function isThrowawayUsername(username) {
  const name = String(username || '');
  if (!name) return false;
  if (/\d{5,}$/.test(name)) return true;
  if (/(?:alt|farm|pump|fake|clone|bot|dummy|test)\d*$/i.test(name)) return true;
  return false;
}

export function evaluateJoinRisk({
  member,
  inviter = null,
  policy,
  recentInviterJoins = [],
  inviterHistory = [],
  isInviterBlacklisted = false,
  now = Date.now(),
}) {
  const reasons = [];
  let riskScore = 0;

  if (member.bot) {
    return {
      status: 'rejected',
      riskScore: 100,
      reasons: ['bot_account'],
      decisionReason: 'bot_account',
    };
  }

  if (inviter?.id && inviter.id === member.id) {
    return {
      status: 'rejected',
      riskScore: 100,
      reasons: ['self_invite'],
      decisionReason: 'self_invite',
    };
  }

  if (isInviterBlacklisted) {
    return {
      status: 'rejected',
      riskScore: 100,
      reasons: ['inviter_blacklisted'],
      decisionReason: 'inviter_blacklisted',
    };
  }

  const createdAt = member.createdTimestamp ?? snowflakeTimestamp(member.id) ?? now;
  const ageDays = (now - createdAt) / 86_400_000;

  if (policy.minAccountDays > 0 && ageDays < policy.minAccountDays) {
    return {
      status: 'rejected',
      riskScore: 100,
      reasons: ['account_too_new'],
      decisionReason: 'account_too_new',
    };
  }

  const softAgeDays = Math.max(policy.minAccountDays * 2, 60);
  if (ageDays < softAgeDays) {
    riskScore += 20;
    reasons.push('young_account');
  }

  if (!member.avatar) {
    riskScore += 15;
    reasons.push('default_avatar');
  }

  if (inviter?.username && usernameSimilarity(member.username, inviter.username) >= 0.78) {
    riskScore += 25;
    reasons.push('username_matches_inviter');
  }

  if (isThrowawayUsername(member.username)) {
    riskScore += 10;
    reasons.push('throwaway_username');
  }

  if (inviter?.id) {
    const clusterWindowMs = policy.creationClusterWindowHours * 3_600_000;
    const closeCreations = recentInviterJoins.filter(
      row => row.user_id !== member.id && Math.abs(Number(row.account_created_at) - createdAt) <= clusterWindowMs,
    ).length + 1;

    if (closeCreations >= policy.creationClusterMinCount) {
      riskScore += 35;
      reasons.push('creation_time_cluster');
    }

    const joins10m = recentInviterJoins.filter(row => (now - Number(row.joined_at)) <= 10 * 60_000).length + 1;
    const joins1h = recentInviterJoins.filter(row => (now - Number(row.joined_at)) <= 60 * 60_000).length + 1;

    if (joins10m >= policy.burstMaxPer10m) {
      riskScore += 45;
      reasons.push('burst_join_10m');
    } else if (joins1h >= policy.burstMaxPer1h) {
      riskScore += 35;
      reasons.push('burst_join_1h');
    }

    if (inviterHistory.length >= 5) {
      const bad = inviterHistory.filter(row => {
        if (row.status === 'rejected') return true;
        if (row.status === 'left' && row.left_at && row.joined_at) {
          return (Number(row.left_at) - Number(row.joined_at)) < policy.minStayHours * 3_600_000;
        }
        return false;
      }).length;
      if (bad / inviterHistory.length >= 0.5) {
        riskScore += 30;
        reasons.push('inviter_high_churn');
      }
    }
  }

  riskScore = Math.min(100, riskScore);

  let status = 'pending';
  let decisionReason = null;
  if (riskScore >= policy.rejectRiskThreshold) {
    status = 'rejected';
    decisionReason = reasons[0] || 'risk_threshold_exceeded';
  } else if (riskScore >= policy.flagRiskThreshold) {
    status = 'flagged';
    decisionReason = reasons[0] || 'risk_flagged';
  }

  return {
    status,
    riskScore,
    reasons,
    decisionReason,
  };
}

export function evaluateVerificationSignals({
  inviterId = null,
  collisions = { ipMatches: [], deviceMatches: [], browserMatches: [], subnetMatches: [] },
  vpnResult = null,
  webdriverDetected = false,
  oauthEmailVerified = null,
  policy,
}) {
  const reasons = [];
  let addedRisk = 0;
  let hardReject = false;

  const inviterHit = inviterId && (
    collisions.ipMatches.includes(inviterId)
    || collisions.deviceMatches.includes(inviterId)
    || collisions.browserMatches.includes(inviterId)
  );

  if (inviterHit) {
    reasons.push('inviter_alt_match');
    addedRisk += 100;
    hardReject = true;
  }

  if (vpnResult?.isVpnOrProxy) {
    reasons.push('vpn_or_proxy');
    if (policy.blockVpn) {
      addedRisk += 85;
      hardReject = true;
    } else {
      addedRisk += 45;
    }
  }

  if (collisions.deviceMatches.length > 0) {
    reasons.push('duplicate_device');
    if (policy.blockDuplicateDevice) {
      addedRisk += 85;
      hardReject = true;
    } else {
      addedRisk += 45;
    }
  }

  if (collisions.browserMatches.length > 0) {
    reasons.push('duplicate_browser_token');
    if (policy.blockDuplicateBrowser) {
      addedRisk += 90;
      hardReject = true;
    } else {
      addedRisk += 45;
    }
  }

  if (collisions.ipMatches.length > 0) {
    reasons.push('duplicate_ip');
    if (policy.blockDuplicateIp) {
      addedRisk += 80;
      hardReject = true;
    } else {
      addedRisk += 45;
    }
  }

  if (collisions.subnetMatches.length >= 2) {
    reasons.push('subnet_cluster');
    addedRisk += 40;
  }

  if (webdriverDetected) {
    reasons.push('automation_detected');
    addedRisk += 50;
  }

  if (oauthEmailVerified === false) {
    reasons.push('unverified_discord_email');
    addedRisk += 60;
  }

  let verdict = 'pass';
  if (hardReject || addedRisk >= policy.rejectRiskThreshold) verdict = 'reject';
  else if (addedRisk >= policy.flagRiskThreshold || reasons.length > 0) verdict = 'flag';

  return {
    verdict,
    addedRisk: Math.min(100, addedRisk),
    reasons,
  };
}

export function normalizeMessageHash(content) {
  const cleaned = String(content || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(cleaned).digest('hex').slice(0, 24);
}

export function isValidActivityMessage(message, joinRecord, policy, now = Date.now()) {
  if (!message || message.author?.bot) return false;
  if (!joinRecord || joinRecord.status !== 'pending') return false;
  const content = String(message.content || '').trim();
  if (!content || content.startsWith('/') || content.startsWith('!')) return false;
  if (content.length < policy.minMessageLength) return false;
  if (joinRecord.last_message_at && (now - Number(joinRecord.last_message_at)) < policy.messageCooldownSec * 1000) {
    return false;
  }
  const msgHash = normalizeMessageHash(content);
  if (joinRecord.last_message_hash && joinRecord.last_message_hash === msgHash) {
    return false;
  }
  return true;
}

export function checkMaturity(joinRecord, policy, now = Date.now()) {
  if (!joinRecord || joinRecord.status !== 'pending') {
    return {
      ready: false,
      missing: { stayRemainingMs: 0, messagesRemaining: 0, needsVerify: false },
    };
  }
  const stayRequiredMs = policy.minStayHours * 3_600_000;
  const stayedMs = Math.max(0, now - Number(joinRecord.joined_at));
  const stayRemainingMs = Math.max(0, stayRequiredMs - stayedMs);
  const messagesRemaining = Math.max(0, policy.minMessages - Number(joinRecord.message_count || 0));
  const needsVerify = Boolean(policy.requireVerify && !joinRecord.verified_at);
  return {
    ready: stayRemainingMs === 0 && messagesRemaining === 0 && !needsVerify,
    missing: { stayRemainingMs, messagesRemaining, needsVerify },
  };
}

export function generateDiscordCaptcha() {
  const a = randomInt(10, 30);
  const b = randomInt(2, 19);
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += CAPTCHA_ALPHABET[randomInt(0, CAPTCHA_ALPHABET.length)];
  }
  const answer = `${a + b}${code}`;
  const promptText = `บวกเลข ${a} + ${b} แล้วตามด้วยรหัส ${code} (เช่น 15ABCD) / Solve ${a} + ${b} followed by ${code}`;
  const nonce = randomBytes(12).toString('hex');
  return { answer, promptText, nonce };
}
