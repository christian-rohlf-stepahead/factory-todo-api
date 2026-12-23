// Simultaneous group and todo requests against a real Postgres server
// (started for the test run; skipped when Postgres is not installed), and the
// one-time repair migrate() does on data damaged by the previous version.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { migrate } from '../src/migrate.js';
import { startRealPostgres } from './helpers/realPg.js';

let pgServer;
before(async () => {
  pgServer = await startRealPostgres();
});
after(async () => {
  await pgServer?.stop();
});

async function startApi(t) {
  if (!pgServer) {
    t.skip('Postgres is not installed here');
    return null;
  }
  const pool = await pgServer.newDatabase();
  await migrate(pool);
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer({ client: pool });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  });
  const call = (method, reqPath, body) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          socketPath,
          path: reqPath,
          method,
          agent: false,
          headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  return { pool, call };
}

test('AC1/AC2: of 20 simultaneous creates of one new group name, exactly one is created and 19 are refused with 400, in every round', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  // Several rounds: one lucky round proved nothing in the last exam.
  for (let round = 0; round < 5; round += 1) {
    const name = `Garden ${round}`;
    const answers = await Promise.all(Array.from({ length: 20 }, () => api.call('POST', '/groups', { name })));
    const statuses = answers.map((a) => a.status).sort();
    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 400).length, 19);
    for (const refused of answers.filter((a) => a.status === 400)) {
      assert.match(refused.body.error, /already exists/);
    }
    const { body: groups } = await api.call('GET', '/groups');
    assert.equal(groups.filter((g) => g.name === name).length, 1);
  }
});

test('AC3: two simultaneous renames of different groups to one name leave the name once, and one rename is refused with 400, in every round', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  for (let round = 0; round < 6; round += 1) {
    const a = (await api.call('POST', '/groups', { name: `Alpha ${round}` })).body;
    const b = (await api.call('POST', '/groups', { name: `Beta ${round}` })).body;
    const answers = await Promise.all([
      api.call('PATCH', `/groups/${a.id}`, { name: `Shared ${round}` }),
      api.call('PATCH', `/groups/${b.id}`, { name: `Shared ${round}` }),
    ]);
    assert.deepEqual(answers.map((x) => x.status).sort(), [200, 400]);
    const { body: groups } = await api.call('GET', '/groups');
    assert.equal(groups.filter((g) => g.name === `Shared ${round}`).length, 1);
  }
});

test('AC4: making 5 groups default at once leaves exactly one default, and every request answers 200', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  for (let round = 0; round < 5; round += 1) {
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push((await api.call('POST', '/groups', { name: `R${round}-${i}` })).body.id);
    const answers = await Promise.all(ids.map((id) => api.call('PATCH', `/groups/${id}`, { isDefault: true })));
    assert.ok(answers.every((x) => x.status === 200));
    const { body: groups } = await api.call('GET', '/groups');
    assert.equal(groups.filter((g) => g.isDefault).length, 1);
  }
});

test('AC5/AC6: a move into a group sent with the deletion of that group never leaves the todo in a missing group, and exactly one of the two is refused', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  const todo = (await api.call('POST', '/tasks', { title: 'Repot the fern' })).body;
  for (let i = 0; i < 20; i += 1) {
    const group = (await api.call('POST', '/groups', { name: `Doomed ${i}` })).body;
    const [move, del] = await Promise.all([
      api.call('PATCH', `/tasks/${todo.id}`, { groupId: group.id }),
      api.call('DELETE', `/groups/${group.id}`),
    ]);
    const refused = [move.status === 400, del.status === 409];
    assert.equal(refused.filter(Boolean).length, 1, `move ${move.status}, delete ${del.status}`);
    assert.ok([200, 400].includes(move.status) && [204, 409].includes(del.status), `move ${move.status}, delete ${del.status}`);
    const { body: groups } = await api.call('GET', '/groups');
    const { body: tasks } = await api.call('GET', '/tasks');
    const ids = new Set(groups.map((g) => g.id));
    assert.ok(tasks.every((task) => ids.has(task.groupId)));
  }
});

test('AC7: a move into a group sent with a rename of that group always leaves the todo with the new name', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  const todo = (await api.call('POST', '/tasks', { title: 'Sort the receipts' })).body;
  for (let i = 0; i < 20; i += 1) {
    const group = (await api.call('POST', '/groups', { name: `Old ${i}` })).body;
    await Promise.all([
      api.call('PATCH', `/tasks/${todo.id}`, { groupId: group.id }),
      api.call('PATCH', `/groups/${group.id}`, { name: `New ${i}` }),
    ]);
    const { body: tasks } = await api.call('GET', '/tasks');
    const moved = tasks.find((task) => task.id === todo.id);
    assert.equal(moved.groupId, group.id);
    assert.equal(moved.groupName, `New ${i}`);
  }
});

test('a todo edit sent with a rename of its group does not bring back the old name', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  const group = (await api.call('POST', '/groups', { name: 'Before' })).body;
  const todo = (await api.call('POST', '/tasks', { title: 'Call the plumber', groupId: group.id })).body;
  for (let i = 0; i < 20; i += 1) {
    await Promise.all([
      api.call('PATCH', `/tasks/${todo.id}`, { completed: i % 2 === 0 }),
      api.call('PATCH', `/groups/${group.id}`, { name: `After ${i}` }),
    ]);
    const { body: tasks } = await api.call('GET', '/tasks');
    assert.equal(tasks.find((task) => task.id === todo.id).groupName, `After ${i}`);
  }
});

test('AC8: a used name, deleting a group with todos and deleting the default group are still refused with 400, 409 and 409', async (t) => {
  const api = await startApi(t);
  if (!api) return;
  const group = (await api.call('POST', '/groups', { name: 'Taken' })).body;
  assert.equal((await api.call('POST', '/groups', { name: ' Taken ' })).status, 400);
  await api.call('POST', '/tasks', { title: 'Feed the cat', groupId: group.id });
  assert.equal((await api.call('DELETE', `/groups/${group.id}`)).status, 409);
  const { body: groups } = await api.call('GET', '/groups');
  const def = groups.find((g) => g.isDefault);
  assert.equal((await api.call('DELETE', `/groups/${def.id}`)).status, 409);
  assert.equal((await api.call('POST', '/tasks', { title: 'x', groupId: 'no-such-group' })).status, 400);
});

// --- one-time repair of data the previous version could leave behind ---

// The schema as the previous version left it: no unique name, no single
// default, no foreign key.
async function oldSchema(pool) {
  await pool.query(`CREATE TABLE groups (seq SERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, is_default BOOLEAN NOT NULL DEFAULT false)`);
  await pool.query(`CREATE TABLE tasks (seq SERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL, title TEXT NOT NULL, completed BOOLEAN NOT NULL DEFAULT false, due TEXT, priority TEXT NOT NULL DEFAULT 'normal', tags TEXT[] NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '', group_id TEXT, group_name TEXT)`);
}

async function snapshot(pool) {
  const groups = (await pool.query('SELECT id, name, is_default FROM groups ORDER BY seq')).rows;
  const tasks = (await pool.query('SELECT id, title, completed, due, priority, tags, note, group_id, group_name FROM tasks ORDER BY seq')).rows;
  return { groups, tasks };
}

async function damagedDb(t) {
  if (!pgServer) {
    t.skip('Postgres is not installed here');
    return null;
  }
  const pool = await pgServer.newDatabase();
  t.after(() => pool.end());
  await oldSchema(pool);
  const g = (id, name, def = false) => pool.query('INSERT INTO groups (id, name, is_default) VALUES ($1, $2, $3)', [id, name, def]);
  await g('g-home', 'Home', true);
  await g('g-work1', 'Work');
  await g('g-work2', 'Work', true);
  await g('g-work3', 'Work');
  await g('g-taken', 'Work (3)');
  const task = (id, groupId, groupName, extra = {}) =>
    pool.query(
      'INSERT INTO tasks (id, title, completed, due, priority, tags, note, group_id, group_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [id, `Todo ${id}`, extra.completed ?? false, extra.due ?? null, extra.priority ?? 'normal', extra.tags ?? [], extra.note ?? '', groupId, groupName],
    );
  await task('t1', 'g-work1', 'Work', { completed: true, due: '2026-01-05', priority: 'high', tags: ['a', 'b'], note: 'keep me' });
  await task('t2', 'g-work2', 'Work');
  await task('t3', 'g-work3', 'Work');
  await task('t4', 'g-gone', 'Gone');
  await task('t5', 'g-home', 'Hoem');
  return pool;
}

test('AC10/AC11/AC12/AC13/AC14/AC15: the upgrade repairs duplicate names, extra defaults, todos in deleted groups and stale names, and changes nothing else', async (t) => {
  const pool = await damagedDb(t);
  if (!pool) return;
  const before = await snapshot(pool);
  await migrate(pool);
  const afterRepair = await snapshot(pool);

  assert.deepEqual(
    afterRepair.groups.map((g) => [g.id, g.name, g.is_default]),
    [
      ['g-home', 'Home', true],
      ['g-work1', 'Work', false],
      ['g-work2', 'Work (2)', false],
      ['g-work3', 'Work (4)', false],
      ['g-taken', 'Work (3)', false],
    ],
  );

  const byId = Object.fromEntries(afterRepair.tasks.map((x) => [x.id, x]));
  assert.equal(byId.t1.group_id, 'g-work1');
  assert.equal(byId.t2.group_id, 'g-work2');
  assert.equal(byId.t2.group_name, 'Work (2)');
  assert.equal(byId.t3.group_id, 'g-work3');
  assert.equal(byId.t4.group_id, 'g-home');
  assert.equal(byId.t4.group_name, 'Home');
  assert.equal(byId.t5.group_name, 'Home');

  for (const old of before.tasks) {
    const now = byId[old.id];
    for (const field of ['title', 'completed', 'due', 'priority', 'tags', 'note']) {
      assert.deepEqual(now[field], old[field], `${old.id}.${field}`);
    }
  }
});

test('AC10: three groups sharing one name become "Name", "Name (2)" and "Name (3)" in order of creation', async (t) => {
  if (!pgServer) return t.skip('Postgres is not installed here');
  const pool = await pgServer.newDatabase();
  t.after(() => pool.end());
  await oldSchema(pool);
  for (const id of ['c1', 'c2', 'c3']) {
    await pool.query('INSERT INTO groups (id, name, is_default) VALUES ($1, $2, $3)', [id, 'Errands', id === 'c3']);
  }
  await migrate(pool);
  const { groups } = await snapshot(pool);
  assert.deepEqual(groups.map((g) => [g.id, g.name]), [['c1', 'Errands'], ['c2', 'Errands (2)'], ['c3', 'Errands (3)']]);
  assert.deepEqual(groups.filter((g) => g.is_default).map((g) => g.id), ['c3']);
});

test('AC16/AC17: on data that keeps the group rules, the upgrade, and a second start, change nothing', async (t) => {
  if (!pgServer) return t.skip('Postgres is not installed here');
  const pool = await pgServer.newDatabase();
  t.after(() => pool.end());
  await oldSchema(pool);
  await pool.query(`INSERT INTO groups (id, name, is_default) VALUES ('a', 'Home', true), ('b', 'Work', false)`);
  await pool.query(`INSERT INTO tasks (id, title, group_id, group_name) VALUES ('x', 'Wash the car', 'a', 'Home'), ('y', 'File the report', 'b', 'Work')`);
  const before = await snapshot(pool);
  await migrate(pool);
  const once = await snapshot(pool);
  const seeds = once.tasks.filter((x) => !['x', 'y'].includes(x.id));
  assert.deepEqual(once.groups, before.groups);
  assert.deepEqual(once.tasks.filter((x) => ['x', 'y'].includes(x.id)), before.tasks);
  assert.ok(seeds.every((x) => x.group_id === 'a'));
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), once);
});

test('after the upgrade the database itself refuses duplicate names, a second default and todos in missing groups', async (t) => {
  const pool = await damagedDb(t);
  if (!pool) return;
  await migrate(pool);
  await assert.rejects(pool.query(`INSERT INTO groups (id, name) VALUES ('dup', 'Home')`), { code: '23505' });
  await assert.rejects(pool.query(`UPDATE groups SET is_default = true WHERE id = 'g-work1'`), { code: '23505' });
  await assert.rejects(pool.query(`UPDATE tasks SET group_id = 'nope' WHERE id = 't1'`), { code: '23503' });
});
