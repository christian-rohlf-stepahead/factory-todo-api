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
  let queryCount = 0;
  const countingClient = {
    async query(text, params) {
      queryCount += 1;
      return client.query(text, params);
    },
  };
  const server = await createServer({ client: countingClient });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  // Startup (ensureSchema) issues its own queries; only queries made while
  // handling a request matter for AC3, so the count resets once listening.
  queryCount = 0;
  return { server, socketPath, dir, getQueryCount: () => queryCount };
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
          resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('AC1/AC2: GET /version returns 200, application/json, and exactly {name, version} from package.json', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  const res = await request(ctx.socketPath, { path: '/version' });

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['name', 'version']);
  assert.equal(body.name, pkg.name);
  assert.equal(body.version, pkg.version);
});

test('AC2: GET /version reads name and version from package.json rather than a hardcoded value', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.notEqual(pkg.name, '', 'precondition: package.json must declare a non-empty name');
  assert.notEqual(pkg.version, '', 'precondition: package.json must declare a non-empty version');

  const body = (await request(ctx.socketPath, { path: '/version' })).json();

  assert.equal(body.name, pkg.name);
  assert.equal(body.version, pkg.version);
});

test('AC3: handling GET /version issues no query against an injected Postgres client', async (t) => {
  const ctx = await startPgTestServer();
  t.after(() => stop(ctx));

  const res = await request(ctx.socketPath, { path: '/version' });

  assert.equal(res.status, 200);
  assert.equal(ctx.getQueryCount(), 0, 'expected handling GET /version to open no database connection or query');
});

test('AC4: POST /version returns 404 Not Found, as every other unmatched route does', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const res = await request(ctx.socketPath, { method: 'POST', path: '/version' });

  assert.equal(res.status, 404);
  assert.equal(res.json().error, 'Not found: POST /version');
});

test('AC4: PATCH /version returns 404 Not Found, as every other unmatched route does', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const res = await request(ctx.socketPath, { method: 'PATCH', path: '/version' });

  assert.equal(res.status, 404);
  assert.equal(res.json().error, 'Not found: PATCH /version');
});

test('AC4: DELETE /version returns 404 Not Found, as every other unmatched route does', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const res = await request(ctx.socketPath, { method: 'DELETE', path: '/version' });

  assert.equal(res.status, 404);
  assert.equal(res.json().error, 'Not found: DELETE /version');
});
