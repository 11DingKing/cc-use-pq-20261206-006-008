import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function check(path) {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, item.name);
    if (item.isDirectory()) check(file);
    else if (item.isFile() && item.name.endsWith('.js')) {
      if (spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' }).status !== 0) {
        throw new Error('syntax check failed for ' + file);
      }
    }
  }
}

for (const path of ['src', 'tests', 'samples', 'scripts']) check(path);
console.log('JavaScript source syntax verified');
