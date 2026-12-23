import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';

// Driven over a Unix domain socket, like server.test.js.

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-summary-'));
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer({ dbPath: path.join(dir, 'tasks.json') });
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
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const create = async (ctx, body) => (await request(ctx.socketPath, { method: 'POST', path: '/tasks', body })).body;
const summary = async (ctx, p = '/tasks/summary') => request(ctx.socketPath, { path: p });
const todayUtc = () => new Date().toISOString().slice(0, 10);

test('GET /tasks/summary answers all zeros with no todos', async (t) => {
  const ctx = await start();
  t.after(() => stop(ctx));
  const res = await summary(ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { total: 0, open: 0, done: 0, overdue: 0 });
});

test('GET /tasks/summary counts total, open, done and overdue like the overdue filter', async (t) => {
  const ctx = await start();
  t.after(() => stop(ctx));
  await create(ctx, { title: 'Water plants', due: '2020-01-01', tags: ['home'] });
  await create(ctx, { title: 'Plan trip', due: '2099-01-01' });
  await create(ctx, { title: 'Read book' });
  await create(ctx, { title: 'Due today', due: todayUtc() });
  const doneLate = await create(ctx, { title: 'Old chore', due: '2020-01-01' });
  await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${doneLate.id}`, body: { completed: true } });

  const res = await summary(ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { total: 5, open: 4, done: 1, overdue: 1 });
  assert.deepEqual(Object.keys(res.body).sort(), ['done', 'open', 'overdue', 'total']);

  const overdueList = (await request(ctx.socketPath, { path: '/tasks?overdue=true' })).body;
  assert.equal(res.body.overdue, overdueList.length);
});

test('GET /tasks/summary ignores query parameters', async (t) => {
  const ctx = await start();
  t.after(() => stop(ctx));
  await create(ctx, { title: 'Tagged', tags: ['home'] });
  await create(ctx, { title: 'Untagged' });
  const plain = await summary(ctx);
  const tagged = await summary(ctx, '/tasks/summary?tag=home&overdue=true');
  assert.deepEqual(tagged.body, plain.body);
  assert.equal(tagged.body.total, 2);
});

test('GET /tasks/summary follows completing, reopening and deleting', async (t) => {
  const ctx = await start();
  t.after(() => stop(ctx));
  const late = await create(ctx, { title: 'Late one', due: '2020-01-01' });
  assert.deepEqual((await summary(ctx)).body, { total: 1, open: 1, done: 0, overdue: 1 });
  await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${late.id}`, body: { completed: true } });
  assert.deepEqual((await summary(ctx)).body, { total: 1, open: 0, done: 1, overdue: 0 });
  await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${late.id}`, body: { completed: false } });
  assert.deepEqual((await summary(ctx)).body, { total: 1, open: 1, done: 0, overdue: 1 });
  await request(ctx.socketPath, { method: 'DELETE', path: `/tasks/${late.id}` });
  assert.deepEqual((await summary(ctx)).body, { total: 0, open: 0, done: 0, overdue: 0 });
});

test('PATCH and DELETE /tasks/summary still answer 404 like an unknown id', async (t) => {
  const ctx = await start();
  t.after(() => stop(ctx));
  const patch = await request(ctx.socketPath, { method: 'PATCH', path: '/tasks/summary', body: { completed: true } });
  assert.equal(patch.status, 404);
  const del = await request(ctx.socketPath, { method: 'DELETE', path: '/tasks/summary' });
  assert.equal(del.status, 404);
});
