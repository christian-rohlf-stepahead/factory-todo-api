import { randomUUID } from 'node:crypto';

// Fixed ids for the three seed todos, so re-running the migration against an
// already-seeded database is a no-op (ON CONFLICT (id) DO NOTHING) instead of
// duplicating them.
const SEED_IDS = {
  overdueHigh: '00000000-0000-4000-8000-000000000001',
  completedLow: '00000000-0000-4000-8000-000000000002',
  futurePlain: '00000000-0000-4000-8000-000000000003',
};

function isoDateOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function seedTasks() {
  return [
    {
      id: SEED_IDS.overdueHigh,
      title: 'Renew the parking permit',
      completed: false,
      due: isoDateOffset(-7),
      priority: 'high',
      tags: ['errands'],
      note: '',
    },
    {
      id: SEED_IDS.completedLow,
      title: 'Water the office plants',
      completed: true,
      due: null,
      priority: 'low',
      tags: [],
      note: '',
    },
    {
      id: SEED_IDS.futurePlain,
      title: 'Plan the team offsite',
      completed: false,
      due: isoDateOffset(30),
      priority: 'normal',
      tags: [],
      note: '',
    },
  ];
}

// Ensures exactly one group is marked default, creating a "General" group if
// none exists yet (a fresh database) or promoting an existing group if one
// exists but none is marked default. Safe to run on every startup: it is a
// no-op once a default group already exists. Returns that group's
// { id, name }.
async function ensureDefaultGroup(client) {
  const { rows: existingDefault } = await client.query(
    'SELECT id, name FROM groups WHERE is_default = $1',
    [true],
  );
  if (existingDefault.length > 0) return existingDefault[0];

  const { rows: anyGroup } = await client.query('SELECT id, name FROM groups LIMIT 1');
  if (anyGroup.length > 0) {
    await client.query('UPDATE groups SET is_default = $2 WHERE id = $1', [anyGroup[0].id, true]);
    return anyGroup[0];
  }

  const id = randomUUID();
  const name = 'General';
  await client.query('INSERT INTO groups (id, name, is_default) VALUES ($1, $2, $3)', [id, name, true]);
  return { id, name };
}

// Creates the `tasks` and `groups` schema if they don't exist yet, including
// every column added since the table's first version, and ensures a default
// group exists. Safe to run on every startup, and safe for store.js to run
// defensively before trusting a column is there: table creation, column
// addition and the default group are each no-ops when already applied.
export async function ensureSchema(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS groups (
      seq SERIAL PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT false
    )
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      seq SERIAL PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      completed BOOLEAN NOT NULL DEFAULT false,
      due TEXT,
      priority TEXT NOT NULL DEFAULT 'normal',
      tags TEXT[] NOT NULL DEFAULT '{}'
    )
  `);

  await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT ''`);
  await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS group_id TEXT`);
  await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS group_name TEXT`);

  await inTransaction(client, async (conn) => {
    // Keeps a second starting instance, and the previous version still
    // serving during a rolling upgrade, from changing groups or todos while
    // they are repaired and the constraints below are put in place.
    await conn.query('LOCK TABLE groups, tasks IN SHARE ROW EXCLUSIVE MODE');

    await repairGroups(conn);
    const defaultGroup = await ensureDefaultGroup(conn);
    await repairTasks(conn, defaultGroup);

    // The database itself now holds the group rules, behind the API's own
    // checks: unique names, at most one default, and no todo in a group that
    // does not exist.
    await conn.query('CREATE UNIQUE INDEX IF NOT EXISTS groups_name_key ON groups (name)');
    await conn.query('CREATE UNIQUE INDEX IF NOT EXISTS groups_single_default ON groups (is_default) WHERE is_default');
    await conn.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tasks_group_id_fkey') THEN
          ALTER TABLE tasks ADD CONSTRAINT tasks_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups (id);
        END IF;
      END
      $$
    `);
  });
}

// Runs `fn` in one transaction on one connection (checked out of a pg.Pool
// when given one).
async function inTransaction(client, fn) {
  const pooled = typeof client.connect === 'function' && 'totalCount' in client;
  const conn = pooled ? await client.connect() : client;
  try {
    await conn.query('BEGIN');
    const result = await fn(conn);
    await conn.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await conn.query('ROLLBACK');
    } catch {
      // The original error is the one worth reporting.
    }
    throw err;
  } finally {
    if (pooled) conn.release();
  }
}

// One-time repair of groups damaged before the database enforced the group
// rules (a no-op on data that keeps them):
// - groups sharing a name: the earliest-created keeps it, each later one is
//   renamed by adding " (2)", " (3)", ... in order of creation (skipping a
//   suffix another group already uses);
// - more than one default: the earliest-created of them stays default.
async function repairGroups(conn) {
  const { rows } = await conn.query('SELECT seq, id, name, is_default FROM groups ORDER BY seq ASC');
  const groups = [...rows].sort((a, b) => a.seq - b.seq);

  const taken = new Set(groups.map((g) => g.name));
  const kept = new Set();
  for (const group of groups) {
    if (!kept.has(group.name)) {
      kept.add(group.name);
      continue;
    }
    let n = 2;
    while (taken.has(`${group.name} (${n})`)) n += 1;
    const newName = `${group.name} (${n})`;
    taken.add(newName);
    await conn.query('UPDATE groups SET name = $2 WHERE id = $1', [group.id, newName]);
    group.name = newName;
  }

  const defaults = groups.filter((g) => g.is_default);
  for (const extra of defaults.slice(1)) {
    await conn.query('UPDATE groups SET is_default = $2 WHERE id = $1', [extra.id, false]);
  }
}

// One-time repair of todos: a todo with no group, or in a group that no
// longer exists, goes to the default group; a todo showing an outdated group
// name shows its group's current name. Nothing else is touched.
async function repairTasks(conn, defaultGroup) {
  const { rows: groups } = await conn.query('SELECT id, name FROM groups');
  const nameById = new Map(groups.map((g) => [g.id, g.name]));
  const { rows: tasks } = await conn.query('SELECT id, group_id, group_name FROM tasks');
  for (const task of tasks) {
    if (task.group_id === null || task.group_id === undefined || !nameById.has(task.group_id)) {
      await conn.query('UPDATE tasks SET group_id = $2, group_name = $3 WHERE id = $1', [
        task.id,
        defaultGroup.id,
        defaultGroup.name,
      ]);
    } else if (task.group_name !== nameById.get(task.group_id)) {
      await conn.query('UPDATE tasks SET group_name = $2 WHERE id = $1', [task.id, nameById.get(task.group_id)]);
    }
  }
}

// Ensures the schema, then seeds the three example todos every fresh
// deployment starts with, assigned to the default group. Safe to run on
// every startup: the seed inserts are a no-op when already applied.
export async function migrate(client) {
  await ensureSchema(client);

  const { rows } = await client.query('SELECT id, name FROM groups WHERE is_default = $1', [true]);
  const defaultGroup = rows[0];

  for (const seed of seedTasks()) {
    await client.query(
      'INSERT INTO tasks (id, title, completed, due, priority, tags, note, group_id, group_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
      [
        seed.id,
        seed.title,
        seed.completed,
        seed.due,
        seed.priority,
        seed.tags,
        seed.note,
        defaultGroup.id,
        defaultGroup.name,
      ],
    );
  }
}
