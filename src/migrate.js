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

  const defaultGroup = await ensureDefaultGroup(client);
  await client.query('UPDATE tasks SET group_id = $1, group_name = $2 WHERE group_id IS NULL', [
    defaultGroup.id,
    defaultGroup.name,
  ]);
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
