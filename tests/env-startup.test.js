import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const configUrl = new URL('../src/config.js', import.meta.url).href;
const hostValues = {
  DISCORD_TOKEN: 'test-token-not-used',
  GUILD_ID: '123456789012345678',
  ADMIN_USER_IDS: '223456789012345678',
};
const probe = `import { loadConfig } from ${JSON.stringify(configUrl)};
const config = loadConfig();
console.log(JSON.stringify({ guildId: config.guildId, shopName: config.shopName,
  tokenLoaded: Boolean(config.token), adminUserIds: config.adminUserIds }));`;

function run(t, command, { env = {}, file } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ticket-env-startup-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (file !== undefined) writeFileSync(path.join(cwd, '.env'), file, 'utf8');
  const parts = pkg.scripts[command].split(' ');
  assert.equal(parts.shift(), 'node');
  parts.pop(); // Probe configuration with the actual start/setup runtime flags; never log in.
  const systemEnv = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  return spawnSync(process.execPath, [...parts, '--input-type=module', '--eval', probe], {
    cwd, env: { ...systemEnv, ...env }, encoding: 'utf8', timeout: 10000,
  });
}

for (const command of ['start', 'setup']) {
  test(`${command} loads host variables without requiring a local .env file`, t => {
    const result = run(t, command, { env: { ...hostValues, SHOP_NAME: 'Hosted Shop' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      guildId: hostValues.GUILD_ID, shopName: 'Hosted Shop',
      tokenLoaded: true, adminUserIds: [hostValues.ADMIN_USER_IDS],
    });
  });

  test(`${command} still loads a local .env and lets host values take precedence`, t => {
    const file = Object.entries({ ...hostValues, SHOP_NAME: 'Local Shop' })
      .map(([key, value]) => `${key}=${value}`).join('\n');
    const local = run(t, command, { file });
    assert.equal(local.status, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).shopName, 'Local Shop');
    const hosted = run(t, command, { file, env: { SHOP_NAME: 'Host Override' } });
    assert.equal(hosted.status, 0, hosted.stderr);
    assert.equal(JSON.parse(hosted.stdout).shopName, 'Host Override');
  });

  test(`${command} reports missing host configuration instead of stopping at a missing file`, t => {
    const result = run(t, command, { env: { ADMIN_USER_IDS: hostValues.ADMIN_USER_IDS } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Set GUILD_ID in .env or the host environment variables/);
    assert.doesNotMatch(result.stderr, /node: .env: not found/);
  });
}

