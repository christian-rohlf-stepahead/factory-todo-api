import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { createFakeClient } from './helpers/fakePgClient.js';

// Drives the server over a Unix domain socket, as the other server tests do:
// this sandbox's network namespace drops TCP loopback connections, but
// http.Server.listen() accepts a path, so this exercises the same
// request-handling code a TCP client would. Every behaviour is checked
// against both storage backends: the local JSON file and Postgres (through
// the in-memory fake client, with the schema but no seed todos).

const BACKENDS = {
  json: async (dir) => createServer({ dbPath: path.join(dir, 'tasks.json') }),
  postgres: async () => createServer({ client: createFakeClient() }),
};

async function startTestServer(backend) {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const socketPath = path.join(dir, 'server.sock');
  const server = await BACKENDS[backend](dir);
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { server, socketPath, dir };
}

async function stop({ server, dir }) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
  await rm(dir, { recursive: true, force: true });
}

function request(socketPath, { method = 'GET', path: reqPath, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function isoDateOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function createTask(ctx, body) {
  const res = await request(ctx.socketPath, { method: 'POST', path: '/tasks', body });
  assert.equal(res.status, 201);
  return res.json();
}

async function completeTask(ctx, id) {
  const res = await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${id}`, body: { completed: true } });
  assert.equal(res.status, 200);
}

// The spec's example: A open and due yesterday (overdue), B open and due
// today, C open with no due date, D done and due in the past, E done with no
// due date → { total: 5, open: 3, done: 2, overdue: 1 }. B and E are put in a
// second group, so the list spans more than one group.
async function seedExample(ctx) {
  const group = (await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Allotment' } })).json();
  await createTask(ctx, { title: 'Repaint the garden bench', due: isoDateOffset(-1), tags: ['home'] });
  await createTask(ctx, { title: 'Order seed potatoes', due: isoDateOffset(0), groupId: group.id });
  await createTask(ctx, { title: 'Sort the button tin', tags: ['home'] });
  const d = await createTask(ctx, { title: 'Return the borrowed ladder', due: isoDateOffset(-20) });
  await completeTask(ctx, d.id);
  const e = await createTask(ctx, { title: 'Oil the squeaky gate', groupId: group.id });
  await completeTask(ctx, e.id);
  return { group };
}

async function summary(ctx, query = '') {
  const res = await request(ctx.socketPath, { path: `/tasks/summary${query}` });
  assert.equal(res.status, 200, `GET /tasks/summary${query} should answer 200, got ${res.status}: ${res.text}`);
  return res.json();
}

for (const backend of Object.keys(BACKENDS)) {
  test(`AC1: GET /tasks/summary answers 200 JSON with exactly total, open, done and overdue as whole numbers ≥ 0 (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const res = await request(ctx.socketPath, { path: '/tasks/summary' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'] ?? '', /^application\/json/);
    const body = res.json();
    assert.equal(typeof body, 'object');
    assert.ok(body !== null && !Array.isArray(body), 'the summary must be a JSON object');
    assert.deepEqual(Object.keys(body).sort(), ['done', 'open', 'overdue', 'total']);
    for (const key of ['total', 'open', 'done', 'overdue']) {
      assert.ok(Number.isInteger(body[key]) && body[key] >= 0, `${key} must be a whole number ≥ 0, got ${body[key]}`);
    }
  });

  test(`AC2: with no todos, GET /tasks/summary answers all zeros (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));

    assert.deepEqual(await summary(ctx), { total: 0, open: 0, done: 0, overdue: 0 });
  });

  test(`AC3: total equals the number of todos GET /tasks returns with no query parameters, across all groups (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const all = (await request(ctx.socketPath, { path: '/tasks' })).json();
    assert.equal(new Set(all.map((task) => task.groupId)).size, 2, 'fixture spans two groups');
    const body = await summary(ctx);
    assert.equal(body.total, all.length);
    assert.equal(body.total, 5);
  });

  test(`AC4: open counts todos not completed, done counts completed ones, and open + done = total (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const all = (await request(ctx.socketPath, { path: '/tasks' })).json();
    const body = await summary(ctx);
    assert.equal(body.open, all.filter((task) => task.completed === false).length);
    assert.equal(body.done, all.filter((task) => task.completed === true).length);
    assert.equal(body.open, 3);
    assert.equal(body.done, 2);
    assert.equal(body.open + body.done, body.total);
  });

  test(`AC5: overdue equals what GET /tasks?overdue=true returns, excluding due today, undated and done todos (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const overdueList = (await request(ctx.socketPath, { path: '/tasks?overdue=true' })).json();
    const body = await summary(ctx);
    assert.equal(body.overdue, overdueList.length);
    assert.equal(body.overdue, 1, 'only the open todo due yesterday is overdue');
    assert.deepEqual(overdueList.map((task) => task.title), ['Repaint the garden bench']);
  });

  test(`AC5: a todo due today, one with no due date and a done todo due in the past each count 0 overdue (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await createTask(ctx, { title: 'Descale the kettle', due: isoDateOffset(0) });
    await createTask(ctx, { title: 'Find the spare key' });
    const done = await createTask(ctx, { title: 'Post the birthday card', due: isoDateOffset(-3) });
    await completeTask(ctx, done.id);

    const overdueList = (await request(ctx.socketPath, { path: '/tasks?overdue=true' })).json();
    assert.equal(overdueList.length, 0);
    assert.deepEqual(await summary(ctx), { total: 3, open: 2, done: 1, overdue: 0 });
  });

  test(`AC6: an overdue todo is counted in both open and overdue (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await createTask(ctx, { title: 'Book the chimney sweep', due: isoDateOffset(-2) });

    assert.deepEqual(await summary(ctx), { total: 1, open: 1, done: 0, overdue: 1 });
  });

  test(`AC7: GET /tasks/summary ignores query parameters such as group, tag and overdue (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    const { group } = await seedExample(ctx);

    const expected = { total: 5, open: 3, done: 2, overdue: 1 };
    assert.deepEqual(await summary(ctx), expected);
    assert.deepEqual(await summary(ctx, `?group=${group.id}`), expected);
    assert.deepEqual(await summary(ctx, '?tag=home'), expected);
    assert.deepEqual(await summary(ctx, '?overdue=true'), expected);
    assert.deepEqual(await summary(ctx, '?sort=bogus'), expected);
  });

  test(`AC9: GET /tasks still lists every todo and still applies its filters (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    const { group } = await seedExample(ctx);

    const all = await request(ctx.socketPath, { path: '/tasks' });
    assert.equal(all.status, 200);
    assert.deepEqual(all.json().map((task) => task.title), [
      'Repaint the garden bench',
      'Order seed potatoes',
      'Sort the button tin',
      'Return the borrowed ladder',
      'Oil the squeaky gate',
    ]);
    const byGroup = (await request(ctx.socketPath, { path: `/tasks?group=${group.id}` })).json();
    assert.deepEqual(byGroup.map((task) => task.title), ['Order seed potatoes', 'Oil the squeaky gate']);
    const byTag = (await request(ctx.socketPath, { path: '/tasks?tag=home' })).json();
    assert.deepEqual(byTag.map((task) => task.title), ['Repaint the garden bench', 'Sort the button tin']);
    const badSort = await request(ctx.socketPath, { path: '/tasks?sort=bogus' });
    assert.equal(badSort.status, 400);
  });

  test(`AC9: GET /tasks.csv still exports every todo with its header row (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const res = await request(ctx.socketPath, { path: '/tasks.csv' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/csv; charset=utf-8');
    const lines = res.text.trimEnd().split('\n');
    assert.equal(lines[0], 'id,title,completed,due,priority,tags,note');
    assert.equal(lines.length, 6);
  });

  test(`AC9: PATCH and DELETE /tasks/:id still update and remove a todo (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    const task = await createTask(ctx, { title: 'Fix the wobbly shelf' });

    const patched = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${task.id}`,
      body: { completed: true, priority: 'high' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json().completed, true);
    assert.equal(patched.json().priority, 'high');

    const deleted = await request(ctx.socketPath, { method: 'DELETE', path: `/tasks/${task.id}` });
    assert.equal(deleted.status, 204);
    assert.deepEqual((await request(ctx.socketPath, { path: '/tasks' })).json(), []);
  });

  test(`AC9: PATCH /tasks/summary and DELETE /tasks/summary still answer 404 Task not found (${backend})`, async (t) => {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);

    const patched = await request(ctx.socketPath, {
      method: 'PATCH',
      path: '/tasks/summary',
      body: { completed: true },
    });
    assert.equal(patched.status, 404);
    assert.deepEqual(patched.json(), { error: 'Task not found: summary' });

    const deleted = await request(ctx.socketPath, { method: 'DELETE', path: '/tasks/summary' });
    assert.equal(deleted.status, 404);
    assert.deepEqual(deleted.json(), { error: 'Task not found: summary' });

    assert.equal((await request(ctx.socketPath, { path: '/tasks' })).json().length, 5, 'no todo was changed or removed');
  });
}

test('AC8: GET /tasks/summary gives the same counts for the same todos on Postgres and on the JSON file', async (t) => {
  const counts = {};
  for (const backend of Object.keys(BACKENDS)) {
    const ctx = await startTestServer(backend);
    t.after(() => stop(ctx));
    await seedExample(ctx);
    await createTask(ctx, { title: 'Wash the picnic blanket', due: isoDateOffset(-5) });
    await createTask(ctx, { title: 'Label the freezer boxes', due: isoDateOffset(4) });
    counts[backend] = await summary(ctx);
  }
  assert.deepEqual(counts.postgres, counts.json);
  assert.deepEqual(counts.json, { total: 7, open: 5, done: 2, overdue: 2 });
});

test('AC10: README documents GET /tasks/summary: its response shape, each count and that query parameters are ignored', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const start = readme.indexOf('### `GET /tasks/summary`');
  assert.ok(start !== -1, 'README must document GET /tasks/summary in its own section');
  const nextSection = readme.indexOf('\n### `', start + 1);
  const section = nextSection === -1 ? readme.slice(start) : readme.slice(start, nextSection);

  for (const key of ['total', 'open', 'done', 'overdue']) {
    assert.match(section, new RegExp(`"${key}"\\s*:`), `response shape must show "${key}"`);
    assert.match(section, new RegExp(`\`${key}\``), `the section must explain what \`${key}\` counts`);
  }
  assert.match(section, /200/);
  assert.match(section, /complet/i);
  assert.match(section, /strictly before today/i);
  assert.match(section, /UTC/);
  assert.match(section, /query parameters are ignored/i);
});
