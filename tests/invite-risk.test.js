import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DEFAULT_INVITE_POLICY } from '../src/invite-config.js';
import {
  checkMaturity,
  evaluateJoinRisk,
  evaluateVerificationSignals,
  extractSubnet,
  generateDiscordCaptcha,
  hashSignal,
  isValidActivityMessage,
  signVerifyToken,
  snowflakeTimestamp,
  usernameSimilarity,
  verifyPowSolution,
  verifySignedToken,
} from '../src/invite-risk.js';

const NOW = 1_760_000_000_000;
const DAY_MS = 86_400_000;

test('snowflakeTimestamp extracts creation timestamp and hashSignal is deterministic', () => {
  const ts = snowflakeTimestamp('111111111111111111');
  assert.ok(ts > 1420070400000);
  const h1 = hashSignal('secret', 'ip', '1.2.3.4');
  const h2 = hashSignal('secret', 'ip', '1.2.3.4');
  const h3 = hashSignal('other', 'ip', '1.2.3.4');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test('extractSubnet handles IPv4, IPv4-mapped IPv6, and IPv6', () => {
  assert.equal(extractSubnet('203.0.113.45'), '203.0.113.0/24');
  assert.equal(extractSubnet('::ffff:203.0.113.99'), '203.0.113.0/24');
  assert.equal(extractSubnet('2001:db8:abcd:0012::1'), '2001:0db8:abcd::/48');
});

test('signed tokens reject tampering and expiration, and PoW verifies SHA-256 prefix', () => {
  const secret = 'test-secret-value-32-chars-minimum';
  const token = signVerifyToken(secret, { cid: 'c1', exp: NOW + 60_000 });
  assert.equal(verifySignedToken(secret, token, NOW).cid, 'c1');
  assert.equal(verifySignedToken(secret, token, NOW + 120_000), null);
  assert.equal(verifySignedToken(secret, `${token}x`, NOW), null);

  let sol = 0;
  while (!createHash('sha256').update(`n1:${sol}`).digest('hex').startsWith('000')) sol++;
  assert.equal(verifyPowSolution('n1', String(sol), 3), true);
  assert.equal(verifyPowSolution('n1', 'bad', 3), false);
});

test('evaluateJoinRisk rejects bots, self-invites, blacklisted inviters, and brand-new accounts', () => {
  const policy = { ...DEFAULT_INVITE_POLICY };
  const botRes = evaluateJoinRisk({
    member: { id: '2', username: 'bot', bot: true, createdTimestamp: NOW - 365 * DAY_MS },
    inviter: { id: '1', username: 'inviter' },
    policy,
    now: NOW,
  });
  assert.equal(botRes.status, 'rejected');
  assert.deepEqual(botRes.reasons, ['bot_account']);

  const selfRes = evaluateJoinRisk({
    member: { id: '1', username: 'inviter', bot: false, avatar: 'abc', createdTimestamp: NOW - 365 * DAY_MS },
    inviter: { id: '1', username: 'inviter' },
    policy,
    now: NOW,
  });
  assert.equal(selfRes.status, 'rejected');
  assert.deepEqual(selfRes.reasons, ['self_invite']);

  const blRes = evaluateJoinRisk({
    member: { id: '2', username: 'gooduser', bot: false, avatar: 'abc', createdTimestamp: NOW - 365 * DAY_MS },
    inviter: { id: '1', username: 'inviter' },
    policy,
    isInviterBlacklisted: true,
    now: NOW,
  });
  assert.equal(blRes.status, 'rejected');
  assert.deepEqual(blRes.reasons, ['inviter_blacklisted']);

  const newAcc = evaluateJoinRisk({
    member: { id: '2', username: 'fresh', bot: false, avatar: 'abc', createdTimestamp: NOW - 5 * DAY_MS },
    inviter: { id: '1', username: 'inviter' },
    policy,
    now: NOW,
  });
  assert.equal(newAcc.status, 'rejected');
  assert.deepEqual(newAcc.reasons, ['account_too_new']);
});

test('evaluateJoinRisk detects clone username, default avatar, and batch-created alt clusters', () => {
  const policy = { ...DEFAULT_INVITE_POLICY };
  assert.ok(usernameSimilarity('somchai_main', 'somchai_main2') >= 0.78);

  const res = evaluateJoinRisk({
    member: { id: '3', username: 'somchai_main2', bot: false, avatar: null, createdTimestamp: NOW - 40 * DAY_MS },
    inviter: { id: '1', username: 'somchai_main' },
    policy,
    recentInviterJoins: [
      { user_id: '2', account_created_at: NOW - 40 * DAY_MS - 1800_000, joined_at: NOW - 120_000 },
    ],
    now: NOW,
  });
  assert.equal(res.status, 'rejected');
  assert.ok(res.reasons.includes('username_matches_inviter'));
  assert.ok(res.reasons.includes('creation_time_cluster'));
  assert.ok(res.reasons.includes('default_avatar'));
});

test('evaluateVerificationSignals rejects inviter match, VPN, and duplicate IP/device/browser', () => {
  const policy = { ...DEFAULT_INVITE_POLICY };

  const inviterMatch = evaluateVerificationSignals({
    inviterId: 'inv1',
    collisions: { ipMatches: ['inv1'], deviceMatches: [], browserMatches: [], subnetMatches: [] },
    policy,
  });
  assert.equal(inviterMatch.verdict, 'reject');
  assert.ok(inviterMatch.reasons.includes('inviter_alt_match'));

  const vpnHit = evaluateVerificationSignals({
    inviterId: 'inv1',
    collisions: { ipMatches: [], deviceMatches: [], browserMatches: [], subnetMatches: [] },
    vpnResult: { checked: true, isVpnOrProxy: true },
    policy,
  });
  assert.equal(vpnHit.verdict, 'reject');
  assert.ok(vpnHit.reasons.includes('vpn_or_proxy'));

  const dupDevice = evaluateVerificationSignals({
    inviterId: 'inv1',
    collisions: { ipMatches: [], deviceMatches: ['otherUser'], browserMatches: [], subnetMatches: [] },
    policy,
  });
  assert.equal(dupDevice.verdict, 'reject');
  assert.ok(dupDevice.reasons.includes('duplicate_device'));
});

test('activity message deduplication, cooldown, maturity check, and captcha generation', () => {
  const policy = { ...DEFAULT_INVITE_POLICY };
  const join = {
    status: 'pending',
    joined_at: NOW - 25 * 3_600_000,
    message_count: 2,
    last_message_at: NOW - 20_000,
    last_message_hash: null,
    verified_at: null,
  };

  assert.equal(isValidActivityMessage({ author: { bot: false }, content: 'hi' }, join, policy, NOW), false);
  assert.equal(isValidActivityMessage({ author: { bot: false }, content: '/invites' }, join, policy, NOW), false);
  assert.equal(isValidActivityMessage({ author: { bot: false }, content: 'สวัสดีครับทุกคน' }, join, policy, NOW), true);

  assert.equal(checkMaturity(join, policy, NOW).ready, false);
  const matureJoin = { ...join, message_count: 3, verified_at: NOW - 1000 };
  assert.equal(checkMaturity(matureJoin, policy, NOW).ready, true);

  const captcha = generateDiscordCaptcha();
  assert.ok(!captcha.promptText.includes(captcha.answer));
  assert.match(captcha.answer, /^\d{2}[A-Z2-9]{4}$/);
});
