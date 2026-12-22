import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { createFakeClient } from './helpers/fakePgClient.js';

// Drives the server over a Unix domain socket, as the existing server tests
// do: this sandbox's network namespace drops TCP loopback connections, but
// http.Server.listen() accepts a path, so this exercises the same
// request-handling code a TCP client would.

async function startJsonTestServer() {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const dbPath = path.join(dir, 'tasks.json');
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer({ dbPath });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { server, socketPath, dir };
}

async function startPgTestServer() {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const socketPath = path.join(dir, 'server.sock');
  const client = createFakeClient();
  const server = await createServer({ client });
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
          resolve({ status: res.statusCode, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// AC1-AC6 are exercised against both backends, as the other endpoints already
// are, so a regression in either the JSON-file store or the Postgres store is
// caught here rather than only in one.
const BACKENDS = [
  { label: 'the JSON file store', start: startJsonTestServer },
  { label: 'Postgres', start: startPgTestServer },
];

for (const backend of BACKENDS) {
  test(`AC1: GET /tasks/summary responds 200 OK with JSON { total, open, done, overdue } covering the full, unfiltered todo list (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, { path: '/tasks/summary' });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['done', 'open', 'overdue', 'total']);
    assert.deepEqual(body, { total: 0, open: 0, done: 0, overdue: 0 });
  });

  test(`AC2: GET /tasks/summary's total counts every todo regardless of group, tag, or completion status (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Mow lawn', tags: ['home'] } });
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Write report', tags: ['work'], groupId: work.id },
    });
    const completed = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Done already' } })
    ).json();
    await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${completed.id}`,
      body: { completed: true },
    });

    const res = await request(ctx.socketPath, { path: '/tasks/summary' });

    assert.equal(res.status, 200);
    assert.equal(res.json().total, 3);
  });

  test(`AC3: GET /tasks/summary's done counts completed todos, and open is total minus done (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const a = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'A' } })
    ).json();
    const b = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'B' } })
    ).json();
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'C' } });

    await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${a.id}`, body: { completed: true } });
    await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${b.id}`, body: { completed: true } });

    const res = await request(ctx.socketPath, { path: '/tasks/summary' });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.equal(body.total, 3);
    assert.equal(body.done, 2);
    assert.equal(body.open, 1);
  });

  test(`AC4: GET /tasks/summary's overdue applies the same rule as GET /tasks?overdue=true: not completed, due set, and due strictly before today (UTC) (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Overdue', due: '2020-01-01' } });
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Due today', due: new Date().toISOString().slice(0, 10) },
    });
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Due in the future', due: '2099-01-01' } });
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'No due date' } });
    const completedOverdue = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Completed overdue', due: '2020-01-01' },
      })
    ).json();
    await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${completedOverdue.id}`,
      body: { completed: true },
    });

    const overdueList = (await request(ctx.socketPath, { path: '/tasks?overdue=true' })).json();
    const res = await request(ctx.socketPath, { path: '/tasks/summary' });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.equal(body.overdue, overdueList.length);
    assert.equal(body.overdue, 1);
    assert.equal(body.total, 5);
  });

  test(`AC5: GET /tasks/summary ignores any query parameters sent and always summarizes every todo (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Overdue home', due: '2020-01-01', tags: ['home'] },
    });
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Future work', due: '2099-01-01', tags: ['work'], groupId: work.id },
    });
    const completed = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Done' } })
    ).json();
    await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${completed.id}`,
      body: { completed: true },
    });

    const unfiltered = (await request(ctx.socketPath, { path: '/tasks/summary' })).json();
    const filtered = (
      await request(ctx.socketPath, {
        path: `/tasks/summary?tag=home&group=${work.id}&sort=priority&overdue=true&anything=else`,
      })
    ).json();

    assert.deepEqual(filtered, unfiltered);
    assert.equal(filtered.total, 3);
  });

  test(`AC6: GET /tasks/summary returns the same correct counts whether todo-api is running against its JSON-file store or its Postgres-backed store (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Overdue', due: '2020-01-01' } });
    const completed = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Done' } })
    ).json();
    await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${completed.id}`,
      body: { completed: true },
    });
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Future', due: '2099-01-01' } });
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'No due date' } });

    const res = await request(ctx.socketPath, { path: '/tasks/summary' });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body, { total: 4, open: 3, done: 1, overdue: 1 });
  });
}

test('AC7: README documents GET /tasks/summary, its response shape, and that it ignores query parameters, alongside the existing endpoints', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const start = readme.indexOf('### `GET /tasks/summary`');
  assert.ok(start !== -1, 'README must document GET /tasks/summary in its own section');

  const nextSection = readme.indexOf('\n### `', start + 1);
  const section = nextSection === -1 ? readme.slice(start) : readme.slice(start, nextSection);

  assert.match(section, /total/);
  assert.match(section, /open/);
  assert.match(section, /done/);
  assert.match(section, /overdue/);
  assert.match(section, /200/);
  assert.match(section, /ignor/i);
});
