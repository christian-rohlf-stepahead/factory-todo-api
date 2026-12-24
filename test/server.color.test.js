// A todo's optional colour: one of six fixed names, or null (the default).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { startRealPostgres } from './helpers/realPg.js';

// Unix domain sockets: this sandbox drops TCP loopback connections.
async function listen(options) {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-color-'));
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer(options(dir));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    async stop() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function request(socketPath, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method,
        headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const NAMED = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

function assertNamesAllColours(error) {
  for (const name of NAMED) assert.match(error, new RegExp(`"${name}"`));
}

async function colourBehaviour(t, api) {
  const s = api.socketPath;

  const plain = await request(s, 'POST', '/tasks', { title: 'Pack lunch' });
  assert.equal(plain.status, 201);
  assert.equal(plain.json().color, null);

  const blue = await request(s, 'POST', '/tasks', { title: 'Call the plumber', color: 'blue' });
  assert.equal(blue.status, 201);
  assert.equal(blue.json().color, 'blue');
  const listed = (await request(s, 'GET', '/tasks')).json();
  assert.equal(listed.find((x) => x.id === blue.json().id).color, 'blue');

  const green = await request(s, 'PATCH', `/tasks/${plain.json().id}`, { color: 'green' });
  assert.equal(green.status, 200);
  assert.equal(green.json().color, 'green');
  assert.equal(green.json().title, 'Pack lunch');

  const cleared = await request(s, 'PATCH', `/tasks/${plain.json().id}`, { color: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json().color, null);

  const before = (await request(s, 'GET', '/tasks')).json().length;
  const pink = await request(s, 'POST', '/tasks', { title: 'Buy flowers', color: 'pink' });
  assert.equal(pink.status, 400);
  assertNamesAllColours(pink.json().error);
  assert.equal((await request(s, 'GET', '/tasks')).json().length, before);

  const hex = await request(s, 'PATCH', `/tasks/${blue.json().id}`, { color: '#ff0000' });
  assert.equal(hex.status, 400);
  assertNamesAllColours(hex.json().error);
  const after = (await request(s, 'GET', '/tasks')).json();
  assert.equal(after.find((x) => x.id === blue.json().id).color, 'blue');

  for (const task of after) assert.ok(task.color === null || NAMED.includes(task.color));

  for (const bad of ['', 'Blue', 3, true, ['red'], { name: 'red' }]) {
    const res = await request(s, 'PATCH', `/tasks/${blue.json().id}`, { color: bad });
    assert.equal(res.status, 400, `color ${JSON.stringify(bad)} must be refused`);
  }

  const csv = await request(s, 'GET', '/tasks.csv');
  assert.equal(csv.text.split('\n')[0], 'id,title,completed,due,priority,tags,note');
}

test('colour: JSON-file store creates, sets, clears and refuses colours', async (t) => {
  const api = await listen((dir) => ({ dbPath: path.join(dir, 'tasks.json') }));
  t.after(() => api.stop());
  await colourBehaviour(t, api);
});

let pgServer;
before(async () => {
  pgServer = await startRealPostgres();
});
after(async () => {
  await pgServer?.stop();
});

test('colour: Postgres store creates, sets, clears and refuses colours', async (t) => {
  if (!pgServer) return t.skip('Postgres is not installed here');
  const pool = await pgServer.newDatabase();
  const api = await listen(() => ({ client: pool }));
  t.after(async () => {
    await api.stop();
    await pool.end();
  });
  await colourBehaviour(t, api);
});

test('colour: upgrading a database from the previous version leaves every todo and group as it was, without colour', async (t) => {
  if (!pgServer) return t.skip('Postgres is not installed here');
  const pool = await pgServer.newDatabase();
  // The schema exactly as the previous version left it.
  await pool.query(`CREATE TABLE groups (seq SERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, is_default BOOLEAN NOT NULL DEFAULT false)`);
  await pool.query(`CREATE TABLE tasks (seq SERIAL PRIMARY KEY, id TEXT UNIQUE NOT NULL, title TEXT NOT NULL, completed BOOLEAN NOT NULL DEFAULT false, due TEXT, priority TEXT NOT NULL DEFAULT 'normal', tags TEXT[] NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '', group_id TEXT REFERENCES groups (id), group_name TEXT)`);
  await pool.query(`INSERT INTO groups (id, name, is_default) VALUES ('g1', 'Home', false), ('g2', 'Work', true)`);
  await pool.query(`INSERT INTO tasks (id, title, completed, due, priority, tags, note, group_id, group_name) VALUES
    ('t1', 'Fix the gate', true, '2026-01-02', 'high', '{home,diy}', 'Hinges', 'g1', 'Home'),
    ('t2', 'Write report', false, NULL, 'low', '{}', '', 'g2', 'Work')`);

  const api = await listen(() => ({ client: pool }));
  t.after(async () => {
    await api.stop();
    await pool.end();
  });

  const tasks = (await request(api.socketPath, 'GET', '/tasks')).json();
  assert.deepEqual(tasks, [
    { id: 't1', title: 'Fix the gate', completed: true, due: '2026-01-02', priority: 'high', tags: ['home', 'diy'], note: 'Hinges', groupId: 'g1', groupName: 'Home', color: null },
    { id: 't2', title: 'Write report', completed: false, due: null, priority: 'low', tags: [], note: '', groupId: 'g2', groupName: 'Work', color: null },
  ]);
  const groups = (await request(api.socketPath, 'GET', '/groups')).json();
  assert.deepEqual(groups, [
    { id: 'g1', name: 'Home', isDefault: false },
    { id: 'g2', name: 'Work', isDefault: true },
  ]);
});
