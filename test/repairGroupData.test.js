// The one-time upgrade repair on its own, against the in-memory fake client
// (so it also runs where Postgres is not installed); the real-Postgres
// version of these checks is in test/concurrency.pg.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairGroups, repairTasks } from '../src/migrations/repairGroupData.js';
import { createFakeClient } from './helpers/fakePgClient.js';

async function damaged() {
  const client = createFakeClient();
  await client.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS group_id TEXT');
  await client.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS group_name TEXT');
  let seq = 0;
  const group = (id, name, def) =>
    client.query('INSERT INTO groups (seq, id, name, is_default) VALUES ($1, $2, $3, $4)', [++seq, id, name, def]);
  await group('a', 'Home', false);
  await group('b', 'Home', true);
  await group('c', 'Home', true);
  await group('d', 'Work', false);
  const task = (id, groupId, groupName) =>
    client.query('INSERT INTO tasks (id, title, completed, group_id, group_name) VALUES ($1, $2, $3, $4, $5)', [id, `Todo ${id}`, false, groupId, groupName]);
  await task('t1', 'c', 'Home');
  await task('t2', 'gone', 'Gone');
  await task('t3', 'd', 'Wrok');
  return client;
}

test('AC10/AC12: later groups sharing a name get " (2)", " (3)" in creation order; only the earliest default stays default', async () => {
  const client = await damaged();
  await repairGroups(client);
  const { rows } = await client.query('SELECT id, name, is_default FROM groups');
  assert.deepEqual(rows, [
    { id: 'a', name: 'Home', is_default: false },
    { id: 'b', name: 'Home (2)', is_default: true },
    { id: 'c', name: 'Home (3)', is_default: false },
    { id: 'd', name: 'Work', is_default: false },
  ]);
});

test('AC11/AC13/AC14: todos keep their group, those in a missing group go to the default, and names are brought up to date', async () => {
  const client = await damaged();
  await repairGroups(client);
  await repairTasks(client, { id: 'b', name: 'Home (2)' });
  const { rows } = await client.query('SELECT id, title, group_id, group_name FROM tasks');
  assert.deepEqual(rows, [
    { id: 't1', title: 'Todo t1', group_id: 'c', group_name: 'Home (3)' },
    { id: 't2', title: 'Todo t2', group_id: 'b', group_name: 'Home (2)' },
    { id: 't3', title: 'Todo t3', group_id: 'd', group_name: 'Work' },
  ]);
});

test('AC17: running the repair again changes nothing', async () => {
  const client = await damaged();
  await repairGroups(client);
  await repairTasks(client, { id: 'b', name: 'Home (2)' });
  const before = [(await client.query('SELECT * FROM groups')).rows, (await client.query('SELECT * FROM tasks')).rows];
  await repairGroups(client);
  await repairTasks(client, { id: 'b', name: 'Home (2)' });
  assert.deepEqual([(await client.query('SELECT * FROM groups')).rows, (await client.query('SELECT * FROM tasks')).rows], before);
});
