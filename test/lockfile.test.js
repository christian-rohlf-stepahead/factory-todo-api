import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Exam 1 of I-25 failed while the test command installed packages. Pin that
// the lockfile pins every dependency, with a resolved URL and integrity, so
// the install never has to resolve versions anew.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));

test('package-lock.json pins every dependency of package.json', () => {
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `${name} is missing from package-lock.json`);
    assert.ok(entry.resolved && entry.integrity, `${name} has no resolved URL or integrity`);
  }
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
});
