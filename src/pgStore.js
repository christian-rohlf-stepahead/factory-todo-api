import { randomUUID } from 'node:crypto';
import {
  TaskNotFoundError,
  GroupNotFoundError,
  InvalidGroupNameError,
  GroupNotEmptyError,
  GroupIsDefaultError,
  InvalidGroupIdError,
  MAX_GROUP_NAME_LENGTH,
} from './store.js';

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

function compareDue(a, b) {
  if (a.due === null && b.due === null) return 0;
  if (a.due === null) return 1;
  if (b.due === null) return -1;
  return a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
}

function dedupeTags(tags) {
  return [...new Set(tags)];
}

function toTask(row) {
  const task = {
    id: row.id,
    title: row.title,
    completed: row.completed,
    due: row.due ?? null,
    priority: row.priority,
    tags: row.tags ?? [],
  };
  if ('note' in row) task.note = row.note ?? '';
  if ('group_id' in row) task.groupId = row.group_id ?? null;
  if ('group_name' in row) task.groupName = row.group_name ?? null;
  if ('color' in row) task.color = row.color ?? null;
  return task;
}

function toGroup(row) {
  return { id: row.id, name: row.name, isDefault: row.is_default };
}

const BASE_COLUMNS = 'id, title, completed, due, priority, tags';

// Every change to the groups table (create, rename, make default, delete)
// takes this transaction-scoped advisory lock first, so simultaneous group
// changes are applied one after another: a name check always sees the names
// committed before it, and making one group default always sees (and clears)
// the default set just before it, so exactly one stays default.
const GROUP_WRITE_LOCK = 72_693_095;

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';

// Postgres-backed TaskStore. Mirrors the JSON-backed TaskStore in ./store.js
// (load/list/create/update/setCompleted/delete, plus the group-management
// methods), but every operation reads and writes through the injected
// database `client` instead of an in-memory array, so state lives in the
// database and is shared across instances.
export class TaskStore {
  constructor(client) {
    this.client = client;
    this.hasNote = false;
    this.hasGroupId = false;
    this.hasColor = false;
  }

  // Runs `fn` inside one transaction on one connection. With a pg.Pool that
  // means checking a client out for the whole transaction; any other client
  // (a single connection, or a test double) is used as is.
  async #transaction(fn) {
    const pooled = typeof this.client.connect === 'function' && 'totalCount' in this.client;
    const conn = pooled ? await this.client.connect() : this.client;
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

  async #groupWrite(fn) {
    return this.#transaction(async (conn) => {
      await conn.query('SELECT pg_advisory_xact_lock($1)', [GROUP_WRITE_LOCK]);
      return fn(conn);
    });
  }

  // Probes whether migrate() has added the `note`/`group_id` columns yet, so
  // the store can keep working against a database (or test double) where it
  // hasn't: production always runs migrate() before serving traffic, so this
  // only matters for code exercising the store in isolation.
  async load() {
    try {
      await this.client.query('SELECT note FROM tasks LIMIT 1');
      this.hasNote = true;
    } catch {
      this.hasNote = false;
    }
    try {
      await this.client.query('SELECT group_id FROM tasks LIMIT 1');
      this.hasGroupId = true;
    } catch {
      this.hasGroupId = false;
    }
    try {
      await this.client.query('SELECT color FROM tasks LIMIT 1');
      this.hasColor = true;
    } catch {
      this.hasColor = false;
    }
  }

  #columns() {
    let columns = BASE_COLUMNS;
    if (this.hasNote) columns += ', note';
    if (this.hasGroupId) columns += ', group_id, group_name';
    if (this.hasColor) columns += ', color';
    return columns;
  }

  async list({ overdue, tag, sort, group } = {}) {
    const { rows } = await this.client.query(
      `SELECT ${this.#columns()} FROM tasks ORDER BY seq ASC`,
    );
    let tasks = rows.map(toTask);

    const today = new Date().toISOString().slice(0, 10);
    if (overdue) {
      tasks = tasks.filter((task) => !task.completed && task.due !== null && task.due < today);
    }
    if (tag !== undefined) {
      tasks = tasks.filter((task) => task.tags.includes(tag));
    }
    if (group !== undefined) {
      tasks = tasks.filter((task) => task.groupId === group);
    }
    if (sort === 'priority') {
      tasks = [...tasks].sort((a, b) => {
        const priorityDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (priorityDiff !== 0) return priorityDiff;
        return compareDue(a, b);
      });
    } else if (sort === 'due') {
      tasks = [...tasks].sort(compareDue);
    }
    return tasks;
  }

  // Reads the group a todo is about to be put in and holds a share lock on
  // its row until the caller's transaction ends: a simultaneous rename or
  // delete of that group waits for the todo to be written (and then renames
  // it too, or refuses to delete a group that has a todo), and a todo write
  // that comes second sees the group's new name, or that it is gone.
  async #findGroupForTask(conn, groupId) {
    const { rows } = await conn.query('SELECT id, name FROM groups WHERE id = $1 FOR SHARE', [groupId]);
    if (rows.length === 0) throw new InvalidGroupIdError(groupId);
    return rows[0];
  }

  async #resolveGroupForTask(conn, groupId) {
    if (groupId === undefined || groupId === null) {
      const { rows } = await conn.query('SELECT id, name FROM groups WHERE is_default = $1 FOR SHARE', [true]);
      return rows[0];
    }
    return this.#findGroupForTask(conn, groupId);
  }

  async create(title, due = null, priority = 'normal', tags = [], note = '', groupId = undefined, color = null) {
    const task = { id: randomUUID(), title, completed: false, due, priority, tags: dedupeTags(tags) };

    const columns = ['id', 'title', 'completed', 'due', 'priority', 'tags'];
    const values = [task.id, task.title, task.completed, task.due, task.priority, task.tags];

    if (this.hasNote) {
      task.note = note;
      columns.push('note');
      values.push(note);
    }
    if (this.hasColor) {
      task.color = color;
      columns.push('color');
      values.push(color);
    }
    const insert = async (conn) => {
      if (this.hasGroupId) {
        const group = await this.#resolveGroupForTask(conn, groupId);
        task.groupId = group.id;
        task.groupName = group.name;
        columns.push('group_id', 'group_name');
        values.push(group.id, group.name);
      }
      const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
      await conn.query(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${placeholders})`, values);
    };

    if (this.hasGroupId) {
      await this.#transaction(insert).catch((err) => {
        if (err.code === FOREIGN_KEY_VIOLATION) throw new InvalidGroupIdError(groupId);
        throw err;
      });
    } else {
      await insert(this.client);
    }
    return { ...task };
  }

  async #find(id) {
    const { rows } = await this.client.query(
      `SELECT ${this.#columns()} FROM tasks WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) throw new TaskNotFoundError(id);
    return toTask(rows[0]);
  }

  async setCompleted(id, completed) {
    return this.update(id, { completed });
  }

  async update(id, { completed, due, priority, tags, note, groupId, color } = {}) {
    const task = await this.#find(id);
    const moving = groupId !== undefined && this.hasGroupId;

    if (completed !== undefined) task.completed = completed;
    if (due !== undefined) task.due = due;
    if (priority !== undefined) task.priority = priority;
    if (tags !== undefined) task.tags = dedupeTags(tags);
    if (note !== undefined && this.hasNote) task.note = note;
    if (color !== undefined && this.hasColor) task.color = color;

    const columns = ['title', 'completed', 'due', 'priority', 'tags'];
    const values = [task.id, task.title, task.completed, task.due, task.priority, task.tags];
    if (this.hasNote) {
      columns.push('note');
      values.push(task.note);
    }
    if (this.hasColor) {
      columns.push('color');
      values.push(task.color);
    }

    // The group columns are only written when the todo moves, and then from
    // the group row locked in the same transaction: writing back the name
    // read above could undo a rename that landed in between.
    const write = async (conn) => {
      if (moving) {
        const group = await this.#findGroupForTask(conn, groupId);
        task.groupId = group.id;
        task.groupName = group.name;
        columns.push('group_id', 'group_name');
        values.push(group.id, group.name);
      }
      const setClause = columns.map((col, i) => `${col} = $${i + 2}`).join(', ');
      await conn.query(`UPDATE tasks SET ${setClause} WHERE id = $1`, values);
    };

    if (moving) {
      await this.#transaction(write).catch((err) => {
        if (err.code === FOREIGN_KEY_VIOLATION) throw new InvalidGroupIdError(groupId);
        throw err;
      });
    } else {
      await write(this.client);
    }
    return { ...task };
  }

  async delete(id) {
    await this.#find(id);
    await this.client.query('DELETE FROM tasks WHERE id = $1', [id]);
  }

  async listGroups() {
    const { rows } = await this.client.query('SELECT id, name, is_default FROM groups ORDER BY seq ASC');
    return rows.map(toGroup);
  }

  async #validateGroupName(conn, name, { excludeId } = {}) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new InvalidGroupNameError('A non-empty "name" is required.');
    if (trimmed.length > MAX_GROUP_NAME_LENGTH) {
      throw new InvalidGroupNameError(`"name" must be at most ${MAX_GROUP_NAME_LENGTH} characters.`);
    }
    const { rows } = await conn.query('SELECT id FROM groups WHERE name = $1', [trimmed]);
    if (rows.some((r) => r.id !== excludeId)) throw duplicateName(trimmed);
    return trimmed;
  }

  async createGroup(name) {
    return this.#groupWrite(async (conn) => {
      const trimmed = await this.#validateGroupName(conn, name);
      const id = randomUUID();
      await conn
        .query('INSERT INTO groups (id, name, is_default) VALUES ($1, $2, $3)', [id, trimmed, false])
        .catch(rethrowDuplicateName(trimmed));
      return { id, name: trimmed, isDefault: false };
    });
  }

  async #findGroupRow(conn, id) {
    const { rows } = await conn.query('SELECT id, name, is_default FROM groups WHERE id = $1 FOR UPDATE', [id]);
    if (rows.length === 0) throw new GroupNotFoundError(id);
    return rows[0];
  }

  async updateGroup(id, { name, isDefault } = {}) {
    return this.#groupWrite(async (conn) => {
      const group = await this.#findGroupRow(conn, id);
      let newName = group.name;
      if (name !== undefined) {
        newName = await this.#validateGroupName(conn, name, { excludeId: id });
        await conn.query('UPDATE groups SET name = $2 WHERE id = $1', [id, newName]).catch(rethrowDuplicateName(newName));
        await conn.query('UPDATE tasks SET group_name = $2 WHERE group_id = $1', [id, newName]);
      }
      let newIsDefault = group.is_default;
      if (isDefault === true) {
        await conn.query('UPDATE groups SET is_default = $1 WHERE is_default = $2', [false, true]);
        await conn.query('UPDATE groups SET is_default = $2 WHERE id = $1', [id, true]);
        newIsDefault = true;
      }
      return { id, name: newName, isDefault: newIsDefault };
    });
  }

  async deleteGroup(id) {
    return this.#groupWrite(async (conn) => {
      const group = await this.#findGroupRow(conn, id);
      const { rows: assignedTasks } = await conn.query('SELECT id FROM tasks WHERE group_id = $1 LIMIT 1', [id]);
      if (assignedTasks.length > 0) throw new GroupNotEmptyError(id);
      if (group.is_default) throw new GroupIsDefaultError(id);
      await conn.query('DELETE FROM groups WHERE id = $1', [id]).catch((err) => {
        if (err.code === FOREIGN_KEY_VIOLATION) throw new GroupNotEmptyError(id);
        throw err;
      });
    });
  }
}

function duplicateName(name) {
  return new InvalidGroupNameError(`A group named "${name}" already exists.`);
}

// The unique index on groups.name is the last line of defence behind the
// check above; its violation gets the same "already exists" reason.
function rethrowDuplicateName(name) {
  return (err) => {
    if (err.code === UNIQUE_VIOLATION) throw duplicateName(name);
    throw err;
  };
}
