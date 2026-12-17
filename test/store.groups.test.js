// Independent, store-level coverage for two interpretive calls baked into
// the frozen test/store.test.js and test/server.groups.test.js (both pinned
// at freeze 1): this work item must not edit those files, so the behaviour
// they encode is re-verified here against a stronger, directly-observable
// expectation instead of relying solely on the frozen files' own assertions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../src/store.js';
import { TaskStore as PgTaskStore } from '../src/pgStore.js';
import { ensureSchema } from '../src/migrate.js';
import { createFakeClient } from './helpers/fakePgClient.js';

async function tempDbPath() {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  return path.join(dir, 'tasks.json');
}

test('a legacy task missing groupId backfills to exactly the group id persisted in the store\'s own groups file, not merely some group a reference task also happens to get', async () => {
  const dbPath = await tempDbPath();
  await writeFile(dbPath, JSON.stringify([{ id: 'legacy-1', title: 'Buy milk', completed: false }]));

  const store = new TaskStore(dbPath);
  await store.load();

  const groupsOnDisk = JSON.parse(await readFile(store.groupsPath, 'utf8'));
  const defaultGroup = groupsOnDisk.find((g) => g.isDefault);
  assert.ok(defaultGroup, 'expected the store to have persisted a default group on first load');

  const legacy = store.list().find((t) => t.id === 'legacy-1');
  assert.equal(legacy.groupId, defaultGroup.id);
  assert.equal(legacy.groupName, defaultGroup.name);
});

test('JSON-backed TaskStore.updateGroup allows renaming a group to the name it already has', async () => {
  const store = new TaskStore(await tempDbPath());
  await store.load();
  const work = await store.createGroup('Work');

  const renamed = await store.updateGroup(work.id, { name: 'Work' });

  assert.equal(renamed.name, 'Work');
});

test('Postgres-backed TaskStore.updateGroup allows renaming a group to the name it already has', async () => {
  const client = createFakeClient();
  await ensureSchema(client);
  const store = new PgTaskStore(client);
  await store.load();
  const work = await store.createGroup('Work');

  const renamed = await store.updateGroup(work.id, { name: 'Work' });

  assert.equal(renamed.name, 'Work');
});
