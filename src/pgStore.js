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
  return task;
}

function toGroup(row) {
  return { id: row.id, name: row.name, isDefault: row.is_default };
}

const BASE_COLUMNS = 'id, title, completed, due, priority, tags';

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
  }

  #columns() {
    let columns = BASE_COLUMNS;
    if (this.hasNote) columns += ', note';
    if (this.hasGroupId) columns += ', group_id, group_name';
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

  async #findGroupForTask(groupId) {
    const { rows } = await this.client.query('SELECT id, name FROM groups WHERE id = $1', [groupId]);
    if (rows.length === 0) throw new InvalidGroupIdError(groupId);
    return rows[0];
  }

  async #resolveGroupForTask(groupId) {
    if (groupId === undefined || groupId === null) {
      const { rows } = await this.client.query('SELECT id, name FROM groups WHERE is_default = $1', [true]);
      return rows[0];
    }
    return this.#findGroupForTask(groupId);
  }

  async create(title, due = null, priority = 'normal', tags = [], note = '', groupId = undefined) {
    const task = { id: randomUUID(), title, completed: false, due, priority, tags: dedupeTags(tags) };

    const columns = ['id', 'title', 'completed', 'due', 'priority', 'tags'];
    const values = [task.id, task.title, task.completed, task.due, task.priority, task.tags];

    if (this.hasNote) {
      task.note = note;
      columns.push('note');
      values.push(note);
    }
    if (this.hasGroupId) {
      const group = await this.#resolveGroupForTask(groupId);
      task.groupId = group.id;
      task.groupName = group.name;
      columns.push('group_id', 'group_name');
      values.push(group.id, group.name);
    }

    const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
    await this.client.query(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${placeholders})`, values);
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

  async update(id, { completed, due, priority, tags, note, groupId } = {}) {
    const task = await this.#find(id);

    let resolvedGroup;
    if (groupId !== undefined && this.hasGroupId) {
      resolvedGroup = await this.#findGroupForTask(groupId);
    }

    if (completed !== undefined) task.completed = completed;
    if (due !== undefined) task.due = due;
    if (priority !== undefined) task.priority = priority;
    if (tags !== undefined) task.tags = dedupeTags(tags);
    if (note !== undefined && this.hasNote) task.note = note;
    if (resolvedGroup) {
      task.groupId = resolvedGroup.id;
      task.groupName = resolvedGroup.name;
    }

    const columns = ['title', 'completed', 'due', 'priority', 'tags'];
    const values = [task.id, task.title, task.completed, task.due, task.priority, task.tags];
    if (this.hasNote) {
      columns.push('note');
      values.push(task.note);
    }
    if (this.hasGroupId) {
      columns.push('group_id', 'group_name');
      values.push(task.groupId, task.groupName);
    }

    const setClause = columns.map((col, i) => `${col} = $${i + 2}`).join(', ');
    await this.client.query(`UPDATE tasks SET ${setClause} WHERE id = $1`, values);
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

  async #validateGroupName(name, { excludeId } = {}) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new InvalidGroupNameError('A non-empty "name" is required.');
    if (trimmed.length > MAX_GROUP_NAME_LENGTH) {
      throw new InvalidGroupNameError(`"name" must be at most ${MAX_GROUP_NAME_LENGTH} characters.`);
    }
    const { rows } = await this.client.query('SELECT id FROM groups WHERE name = $1', [trimmed]);
    if (rows.some((r) => r.id !== excludeId)) {
      throw new InvalidGroupNameError(`A group named "${trimmed}" already exists.`);
    }
    return trimmed;
  }

  async createGroup(name) {
    const trimmed = await this.#validateGroupName(name);
    const id = randomUUID();
    await this.client.query('INSERT INTO groups (id, name, is_default) VALUES ($1, $2, $3)', [id, trimmed, false]);
    return { id, name: trimmed, isDefault: false };
  }

  async #findGroupRow(id) {
    const { rows } = await this.client.query('SELECT id, name, is_default FROM groups WHERE id = $1', [id]);
    if (rows.length === 0) throw new GroupNotFoundError(id);
    return rows[0];
  }

  async updateGroup(id, { name, isDefault } = {}) {
    const group = await this.#findGroupRow(id);
    let newName = group.name;
    if (name !== undefined) {
      newName = await this.#validateGroupName(name, { excludeId: id });
      await this.client.query('UPDATE groups SET name = $2 WHERE id = $1', [id, newName]);
      await this.client.query('UPDATE tasks SET group_name = $2 WHERE group_id = $1', [id, newName]);
    }
    let newIsDefault = group.is_default;
    if (isDefault === true) {
      await this.client.query('UPDATE groups SET is_default = $1', [false]);
      await this.client.query('UPDATE groups SET is_default = $2 WHERE id = $1', [id, true]);
      newIsDefault = true;
    }
    return { id, name: newName, isDefault: newIsDefault };
  }

  async deleteGroup(id) {
    const group = await this.#findGroupRow(id);
    const { rows: assignedTasks } = await this.client.query('SELECT id FROM tasks WHERE group_id = $1 LIMIT 1', [id]);
    if (assignedTasks.length > 0) throw new GroupNotEmptyError(id);
    if (group.is_default) throw new GroupIsDefaultError(id);
    await this.client.query('DELETE FROM groups WHERE id = $1', [id]);
  }
}
