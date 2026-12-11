import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
const files = [...(await readdir('src')).map(name => `src/${name}`), 'scripts/check.js'];
for (const file of files.filter(name => name.endsWith('.js'))) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('Syntax checks passed.');
