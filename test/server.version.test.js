import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import pg from 'pg';
import { createServer } from '../src/server.js';
import { createFakeClient } from './helpers/fakePgClient.js';

// Drives the server over a Unix domain socket, as the existing server tests
// do: this sandbox's network namespace drops TCP loopback connections, but
// http.Server.listen() accepts a path, so this exercises the same
// request-handling code a TCP client would.

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));

async function startJsonTestServer() {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const dbPath = path.join(dir, 'tasks.json');
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer({ dbPath });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { server, socketPath, dbPath, dir };
}

async function startPgTestServer(client) {
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const socketPath = path.join(dir, 'server.sock');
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

// Atomically swaps package.json's content for the duration of one test, and
// restores the original bytes in `t.after`, so AC2 can prove the handler
// reads the file dynamically rather than returning a value baked in at
// coding time: restoring is atomic (write a sibling temp file, then rename
// over the real path) so a concurrently-running test file that also reads
// package.json (test/server.csv.test.js's AC8) never observes a half-written
// file; it only ever observes one complete JSON document or the other.
async function withPackageJson(t, mutate) {
  const originalText = await readFile(packageJsonPath, 'utf8');
  const original = JSON.parse(originalText);
  const mutated = mutate(original);
  const tmpPath = `${packageJsonPath}.ac2-tmp-${process.pid}`;

  async function writeContent(text) {
    await writeFile(tmpPath, text);
    await rename(tmpPath, packageJsonPath);
  }

  await writeContent(JSON.stringify(mutated, null, 2));
  t.after(() => writeContent(originalText));

  return mutated;
}

test('AC1/AC2/AC4: GET /version returns 200 with application/json and exactly {name, version} read from package.json, while POST/PATCH/DELETE /version still 404', async (t) => {
  const sentinel = await withPackageJson(t, (pkg) => ({
    ...pkg,
    name: `${pkg.name}-sentinel`,
    version: '0.0.0-sentinel',
  }));

  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const res = await request(ctx.socketPath, { path: '/version' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['name', 'version']);
  assert.equal(body.name, sentinel.name);
  assert.equal(body.version, sentinel.version);

  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const other = await request(ctx.socketPath, { method, path: '/version' });
    assert.equal(other.status, 404, `expected ${method} /version to 404`);
    assert.equal(other.json().error, `Not found: ${method} /version`);
  }
});

test('AC2: GET /version tracks a change to package.json rather than returning a value fixed at coding time', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const before = (await request(ctx.socketPath, { path: '/version' })).json();

  const sentinel = await withPackageJson(t, (pkg) => ({
    ...pkg,
    name: `${pkg.name}-changed`,
    version: '9.9.9-changed',
  }));

  const after = (await request(ctx.socketPath, { path: '/version' })).json();

  assert.notEqual(after.name, before.name);
  assert.notEqual(after.version, before.version);
  assert.equal(after.name, sentinel.name);
  assert.equal(after.version, sentinel.version);
});

test('AC3: GET /version opens no Postgres connection of its own and queries no store', async (t) => {
  // Two distinct guarantees, trapped two distinct ways:
  //
  // "queries no store" — make the client createServer() was given throw on
  // any query made once startup (ensureSchema + store.load()) has finished,
  // so a handler that reaches into the injected store fails loudly instead
  // of the trap merely recording that it was never called.
  //
  // "opens no database connection" — `pg` (the only Postgres client library
  // this repository depends on; see src/index.js's `import pg from 'pg'`)
  // is a CommonJS package, so its default export is the one shared
  // `module.exports` object every importer in this process sees. Replacing
  // its `Pool`/`Client` constructors with ones that throw, for the duration
  // of this test, means ANY code in the running process — not just the
  // store this test wired in — that opens its own Postgres connection the
  // way this codebase already does (`new pg.Pool(...)` / `new pg.Client(...)`)
  // is caught, not only a call through the test's injected client.
  const OriginalPool = pg.Pool;
  const OriginalClient = pg.Client;
  pg.Pool = class {
    constructor() {
      throw new Error('GET /version must not open its own Postgres connection (new pg.Pool)');
    }
  };
  pg.Client = class {
    constructor() {
      throw new Error('GET /version must not open its own Postgres connection (new pg.Client)');
    }
  };
  t.after(() => {
    pg.Pool = OriginalPool;
    pg.Client = OriginalClient;
  });

  const client = createFakeClient();
  let queriesAfterStartup = 0;
  let armed = false;
  const trapClient = {
    async query(text, params) {
      // Startup (ensureSchema + store.load()) legitimately queries through
      // this client; only a query made while *handling* GET /version should
      // make the test fail, so the trap arms once that setup is done.
      if (armed) {
        queriesAfterStartup += 1;
        throw new Error('GET /version must not query the store, but a query was made');
      }
      return client.query(text, params);
    },
  };
  const ctx = await startPgTestServer(trapClient);
  t.after(() => stop(ctx));
  armed = true;

  const res = await request(ctx.socketPath, { path: '/version' });

  assert.equal(queriesAfterStartup, 0, 'expected no query against the injected store while handling GET /version');
  assert.equal(
    res.status,
    200,
    'a query made during handling, or a new Postgres connection opened to answer it, would throw and surface as a non-200 response',
  );
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['name', 'version']);
});

test('AC5: /tasks and /tasks.csv keep their current behaviour once /version exists', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const created = (
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } })
  ).json();
  assert.equal(created.title, 'Buy milk');
  assert.equal(created.completed, false);

  const invalid = await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: {} });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json().error, 'A non-empty "title" is required.');

  const listed = await request(ctx.socketPath, { path: '/tasks' });
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.json().map((t2) => t2.id),
    [created.id],
  );

  const patched = await request(ctx.socketPath, {
    method: 'PATCH',
    path: `/tasks/${created.id}`,
    body: { completed: true },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json().completed, true);

  const csv = await request(ctx.socketPath, { path: '/tasks.csv' });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8');
  assert.match(csv.text, /^id,title,completed,due,priority,tags,note\r?\n/);

  const deleted = await request(ctx.socketPath, { method: 'DELETE', path: `/tasks/${created.id}` });
  assert.equal(deleted.status, 204);

  const missing = await request(ctx.socketPath, { method: 'PATCH', path: `/tasks/${created.id}`, body: { completed: true } });
  assert.equal(missing.status, 404);
});

test('AC5: /groups and its sub-routes keep their current behaviour once /version exists', async (t) => {
  const ctx = await startJsonTestServer();
  t.after(() => stop(ctx));

  const initial = await request(ctx.socketPath, { path: '/groups' });
  assert.equal(initial.status, 200);
  assert.equal(initial.json().length, 1, 'expected the seeded default "General" group');
  assert.equal(initial.json()[0].name, 'General');
  assert.equal(initial.json()[0].isDefault, true);

  const createdRes = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
  assert.equal(createdRes.status, 201);
  const created = createdRes.json();
  assert.equal(created.name, 'Work');
  assert.equal(created.isDefault, false);

  const badCreate = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: {} });
  assert.equal(badCreate.status, 400);

  const patched = await request(ctx.socketPath, {
    method: 'PATCH',
    path: `/groups/${created.id}`,
    body: { name: 'Work renamed' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json().name, 'Work renamed');

  const deleted = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${created.id}` });
  assert.equal(deleted.status, 204);

  const afterDelete = await request(ctx.socketPath, { path: '/groups' });
  assert.equal(afterDelete.json().length, 1);
});
