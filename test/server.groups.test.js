import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { migrate } from '../src/migrate.js';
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

async function getDefaultGroup(socketPath) {
  const groups = (await request(socketPath, { path: '/groups' })).json();
  const found = groups.find((g) => g.isDefault === true);
  assert.ok(found, 'expected a default group to already exist on a fresh server');
  return found;
}

// AC1-AC14 are exercised against both backends, as the other task fields
// (note/tags/priority) already are, so a regression in either the JSON-file
// store or the Postgres store is caught here rather than only in one.
const BACKENDS = [
  { label: 'the JSON file store', start: startJsonTestServer },
  { label: 'Postgres', start: startPgTestServer },
];

for (const backend of BACKENDS) {
  test(`AC1: POST /groups creates a group given a non-empty name, returning 201 with id, name and isDefault: false (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    const body = res.json();

    assert.equal(res.status, 201);
    assert.ok(body.id);
    assert.equal(body.name, 'Work');
    assert.equal(body.isDefault, false);
  });

  test(`AC1: POST /groups trims surrounding whitespace from "name" (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: '  Work  ' } });
    const body = res.json();

    assert.equal(res.status, 201);
    assert.equal(body.name, 'Work');
  });

  test(`AC2: POST /groups returns 400 when "name" is missing (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: {} });

    assert.equal(res.status, 400);
    assert.ok(res.json().error);
  });

  test(`AC2: POST /groups returns 400 when "name" is blank or whitespace-only (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    for (const name of ['', '   ']) {
      const res = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name } });
      assert.equal(res.status, 400, `expected 400 for name: ${JSON.stringify(name)}`);
      assert.ok(res.json().error);
    }
  });

  test(`AC2: POST /groups returns 400 when "name" is already used by another group, and creates no group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    const res = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });

    assert.equal(res.status, 400);
    assert.ok(res.json().error);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.equal(groups.filter((g) => g.name === 'Work').length, 1);
  });

  test(`AC3: GET /groups returns every group as { id, name, isDefault }, with exactly one isDefault true (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Home' } });

    const res = await request(ctx.socketPath, { path: '/groups' });
    const body = res.json();

    assert.equal(res.status, 200);
    for (const group of body) {
      assert.deepEqual(Object.keys(group).sort(), ['id', 'isDefault', 'name']);
    }
    assert.ok(body.some((g) => g.name === 'Work' && g.isDefault === false));
    assert.ok(body.some((g) => g.name === 'Home' && g.isDefault === false));
    assert.equal(body.filter((g) => g.isDefault === true).length, 1);
  });

  test(`AC4: PATCH /groups/:id renames a group given a non-empty, unused name, returning 200 with the updated group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/groups/${created.id}`,
      body: { name: 'Office' },
    });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.equal(body.id, created.id);
    assert.equal(body.name, 'Office');
    assert.equal(body.isDefault, false);
  });

  test(`AC4: PATCH /groups/:id renaming a group to the name it already has is not treated as a duplicate (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/groups/${created.id}`,
      body: { name: 'Work' },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json().name, 'Work');
  });

  test(`AC5: PATCH /groups/:id with { isDefault: true } makes that group default and clears the previous default (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const previousDefault = await getDefaultGroup(ctx.socketPath);
    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/groups/${work.id}`,
      body: { isDefault: true },
    });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.equal(body.id, work.id);
    assert.equal(body.isDefault, true);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.equal(groups.filter((g) => g.isDefault === true).length, 1);
    const stillPrevious = groups.find((g) => g.id === previousDefault.id);
    assert.equal(stillPrevious.isDefault, false);
  });

  test(`AC6: PATCH /groups/:id returns 404 for an unknown :id (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: '/groups/does-not-exist',
      body: { name: 'Anything' },
    });

    assert.equal(res.status, 404);
    assert.ok(res.json().error);
  });

  test(`AC6: PATCH /groups/:id returns 400 for a blank "name" and makes no change (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/groups/${created.id}`,
      body: { name: '   ' },
    });

    assert.equal(res.status, 400);
    assert.ok(res.json().error);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.equal(groups.find((g) => g.id === created.id)?.name, 'Work');
  });

  test(`AC6: PATCH /groups/:id returns 400 for a "name" already used by another group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    const home = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Home' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/groups/${home.id}`,
      body: { name: 'Work' },
    });

    assert.equal(res.status, 400);
    assert.ok(res.json().error);
  });

  test(`AC7: DELETE /groups/:id deletes an empty, non-default group, returning 204 (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${created.id}` });
    assert.equal(res.status, 204);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.ok(!groups.some((g) => g.id === created.id));
  });

  test(`AC8: DELETE /groups/:id returns 409 naming the reason when the group still has todos assigned (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Write report', groupId: work.id } });

    const res = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${work.id}` });

    assert.equal(res.status, 409);
    assert.match(res.json().error, /todo|task|empty/i);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.ok(groups.some((g) => g.id === work.id), 'expected the group to still exist after a refused delete');
  });

  test(`AC8: DELETE /groups/:id returns 409 naming the reason when it is the current default group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const defaultGroup = await getDefaultGroup(ctx.socketPath);

    const res = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${defaultGroup.id}` });

    assert.equal(res.status, 409);
    assert.match(res.json().error, /default/i);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    assert.ok(groups.some((g) => g.id === defaultGroup.id), 'expected the default group to still exist after a refused delete');
  });

  test(`AC5: /groups keeps rejecting a duplicate name and 409ing on a non-empty or default group once /version exists (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    const duplicate = await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } });
    assert.equal(duplicate.status, 400);

    const nonEmpty = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Errands' } })
    ).json();
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk', groupId: nonEmpty.id } });
    const nonEmptyDelete = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${nonEmpty.id}` });
    assert.equal(nonEmptyDelete.status, 409);

    const defaultGroup = await getDefaultGroup(ctx.socketPath);
    const defaultDelete = await request(ctx.socketPath, { method: 'DELETE', path: `/groups/${defaultGroup.id}` });
    assert.equal(defaultDelete.status, 409);
  });

  test(`AC9: POST /tasks without "groupId" assigns the new task to the current default group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const defaultGroup = await getDefaultGroup(ctx.socketPath);

    const res = await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } });
    const body = res.json();

    assert.equal(res.status, 201);
    assert.equal(body.groupId, defaultGroup.id);
    assert.equal(body.groupName, defaultGroup.name);
  });

  test(`AC9: POST /tasks with "groupId": null assigns the new task to the current default group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const defaultGroup = await getDefaultGroup(ctx.socketPath);

    const res = await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Buy milk', groupId: null },
    });
    const body = res.json();

    assert.equal(res.status, 201);
    assert.equal(body.groupId, defaultGroup.id);
  });

  test(`AC9: POST /tasks with an explicit "groupId" assigns the new task to that group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Write report', groupId: work.id },
    });
    const body = res.json();

    assert.equal(res.status, 201);
    assert.equal(body.groupId, work.id);
    assert.equal(body.groupName, 'Work');
  });

  test(`AC10: POST /tasks returns 400 when "groupId" does not match an existing group, and creates no task (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const res = await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Buy milk', groupId: 'does-not-exist' },
    });

    assert.equal(res.status, 400);
    assert.ok(res.json().error);

    const list = (await request(ctx.socketPath, { path: '/tasks' })).json();
    assert.deepEqual(list, []);
  });

  test(`AC11: PATCH /tasks/:id accepts "groupId" to move a task to another existing group, returning 200 with the new group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${created.id}`,
      body: { groupId: work.id },
    });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.equal(body.groupId, work.id);
    assert.equal(body.groupName, 'Work');
  });

  test(`AC11: PATCH /tasks/:id returns 400 for an unknown "groupId" and makes no change (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } })
    ).json();

    const res = await request(ctx.socketPath, {
      method: 'PATCH',
      path: `/tasks/${created.id}`,
      body: { completed: true, groupId: 'does-not-exist' },
    });

    assert.equal(res.status, 400);
    assert.match(res.json().error, /group/i);

    const list = (await request(ctx.socketPath, { path: '/tasks' })).json();
    assert.equal(list[0].groupId, created.groupId, 'expected the task to keep its original group');
    assert.equal(list[0].completed, false, 'expected the whole patch to be rejected, not applied partially');
  });

  test(`AC12: GET /tasks?group=<id> narrows the list to that group's tasks (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const workTask = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Write report', groupId: work.id },
      })
    ).json();
    await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } });

    const res = await request(ctx.socketPath, { path: `/tasks?group=${work.id}` });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body.map((t) => t.id), [workTask.id]);
  });

  test(`AC12: GET /tasks?group=<id>&tag=<tag> combines the group and tag filters with AND (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const workUrgent = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Write report', groupId: work.id, tags: ['urgent'] },
      })
    ).json();
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Plan offsite', groupId: work.id, tags: ['later'] },
    });
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Buy milk', tags: ['urgent'] },
    });

    const res = await request(ctx.socketPath, { path: `/tasks?group=${work.id}&tag=urgent` });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body.map((t) => t.id), [workUrgent.id]);
  });

  test(`AC12: GET /tasks?group=<id>&overdue=true combines the group and overdue filters with AND (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const overdueWork = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Overdue work', groupId: work.id, due: '2020-01-01' },
      })
    ).json();
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Future work', groupId: work.id, due: '2099-01-01' },
    });
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'Overdue elsewhere', due: '2020-01-01' },
    });

    const res = await request(ctx.socketPath, { path: `/tasks?group=${work.id}&overdue=true` });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body.map((t) => t.id), [overdueWork.id]);
  });

  test(`AC12: GET /tasks?group=<id>&sort=priority filters by group first, then sorts by priority (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const workLow = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Low work', groupId: work.id, priority: 'low' },
      })
    ).json();
    const workHigh = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'High work', groupId: work.id, priority: 'high' },
      })
    ).json();
    await request(ctx.socketPath, {
      method: 'POST',
      path: '/tasks',
      body: { title: 'High elsewhere', priority: 'high' },
    });

    const res = await request(ctx.socketPath, { path: `/tasks?group=${work.id}&sort=priority` });
    const body = res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body.map((t) => t.id), [workHigh.id, workLow.id]);
  });

  test(`AC13: every task returned by POST, PATCH and GET /tasks carries a non-null groupId referencing an existing group (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const created = (
      await request(ctx.socketPath, { method: 'POST', path: '/tasks', body: { title: 'Buy milk' } })
    ).json();
    assert.ok(created.groupId);

    const patched = (
      await request(ctx.socketPath, {
        method: 'PATCH',
        path: `/tasks/${created.id}`,
        body: { completed: true },
      })
    ).json();
    assert.ok(patched.groupId);

    const listed = (await request(ctx.socketPath, { path: '/tasks' })).json();
    assert.ok(listed[0].groupId);

    const groups = (await request(ctx.socketPath, { path: '/groups' })).json();
    const groupIds = new Set(groups.map((g) => g.id));
    assert.ok(groupIds.has(created.groupId));
    assert.ok(groupIds.has(patched.groupId));
    assert.ok(groupIds.has(listed[0].groupId));
  });

  test(`AC14: every task returned by POST, PATCH and GET /tasks carries a groupName matching that group's current name (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const created = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Write report', groupId: work.id },
      })
    ).json();
    assert.equal(created.groupName, 'Work');

    const patched = (
      await request(ctx.socketPath, {
        method: 'PATCH',
        path: `/tasks/${created.id}`,
        body: { completed: true },
      })
    ).json();
    assert.equal(patched.groupName, 'Work');

    const listed = (await request(ctx.socketPath, { path: '/tasks' })).json();
    assert.equal(listed[0].groupName, 'Work');
  });

  test(`AC14: a task's groupName stays in sync after its group is renamed (${backend.label})`, async (t) => {
    const ctx = await backend.start();
    t.after(() => stop(ctx));

    const work = (
      await request(ctx.socketPath, { method: 'POST', path: '/groups', body: { name: 'Work' } })
    ).json();
    const created = (
      await request(ctx.socketPath, {
        method: 'POST',
        path: '/tasks',
        body: { title: 'Write report', groupId: work.id },
      })
    ).json();

    await request(ctx.socketPath, { method: 'PATCH', path: `/groups/${work.id}`, body: { name: 'Office' } });

    const listed = (await request(ctx.socketPath, { path: '/tasks' })).json();
    const found = listed.find((t) => t.id === created.id);
    assert.equal(found.groupId, work.id);
    assert.equal(found.groupName, 'Office');
  });
}

test('AC15: a fresh Postgres deployment\'s migration creates one group named "General", marked default, and assigns every seed todo to it', async (t) => {
  const client = createFakeClient();
  await migrate(client);

  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-test-'));
  const socketPath = path.join(dir, 'server.sock');
  const server = await createServer({ client });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => stop({ server, dir }));

  const groups = (await request(socketPath, { path: '/groups' })).json();
  const general = groups.find((g) => g.name === 'General');
  assert.ok(general, 'expected migrate() to create a group named "General"');
  assert.equal(general.isDefault, true, 'expected the "General" group to be marked default');
  assert.equal(groups.filter((g) => g.isDefault === true).length, 1);

  const tasks = (await request(socketPath, { path: '/tasks' })).json();
  assert.equal(tasks.length, 3);
  for (const task of tasks) {
    assert.equal(task.groupId, general.id, 'expected every seed todo to be assigned to the "General" group');
    assert.equal(task.groupName, 'General');
  }
});
