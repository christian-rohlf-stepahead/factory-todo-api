import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class TaskNotFoundError extends Error {
  constructor(id) {
    super(`Task not found: ${id}`);
    this.name = 'TaskNotFoundError';
    this.id = id;
  }
}

export class GroupNotFoundError extends Error {
  constructor(id) {
    super(`Group not found: ${id}`);
    this.name = 'GroupNotFoundError';
    this.id = id;
  }
}

export class InvalidGroupNameError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidGroupNameError';
  }
}

export class GroupNotEmptyError extends Error {
  constructor(id) {
    super(`Group ${id} still has todos assigned to it; move them out before deleting it.`);
    this.name = 'GroupNotEmptyError';
    this.id = id;
  }
}

export class GroupIsDefaultError extends Error {
  constructor(id) {
    super(`Group ${id} is the current default group and cannot be deleted; make another group default first.`);
    this.name = 'GroupIsDefaultError';
    this.id = id;
  }
}

export class InvalidGroupIdError extends Error {
  constructor(groupId) {
    super(`"groupId" does not match an existing group: ${groupId}`);
    this.name = 'InvalidGroupIdError';
    this.groupId = groupId;
  }
}

export const MAX_GROUP_NAME_LENGTH = 100;

const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDueDate(value) {
  if (typeof value !== 'string' || !DUE_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export const PRIORITIES = ['low', 'normal', 'high'];

export function isValidPriority(value) {
  return PRIORITIES.includes(value);
}

export const SORT_VALUES = ['priority', 'due'];

export function isValidSort(value) {
  return SORT_VALUES.includes(value);
}

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

function compareDue(a, b) {
  if (a.due === null && b.due === null) return 0;
  if (a.due === null) return 1;
  if (b.due === null) return -1;
  return a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
}

const TAG_RE = /^[a-z]+$/;

export function isValidTag(value) {
  return typeof value === 'string' && TAG_RE.test(value);
}

export function isValidTags(value) {
  return Array.isArray(value) && value.every(isValidTag);
}

export function isValidNote(value) {
  return typeof value === 'string' && value.length <= 500;
}

export const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

// A todo's colour is one of COLORS, or null for no colour.
export function isValidColor(value) {
  return value === null || COLORS.includes(value);
}

function dedupeTags(tags) {
  return [...new Set(tags)];
}

function groupsPathFor(dbPath) {
  return path.join(path.dirname(dbPath), 'groups.json');
}

export class TaskStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.groupsPath = groupsPathFor(dbPath);
    this.tasks = [];
    this.groups = [];
  }

  async load() {
    try {
      const raw = await readFile(this.dbPath, 'utf8');
      this.tasks = JSON.parse(raw).map((task) => ({
        due: null,
        priority: 'normal',
        tags: [],
        note: '',
        color: null,
        ...task,
      }));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.tasks = [];
    }

    try {
      const raw = await readFile(this.groupsPath, 'utf8');
      this.groups = JSON.parse(raw);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.groups = [];
    }

    if (this.groups.length === 0) {
      this.groups = [{ id: randomUUID(), name: 'General', isDefault: true }];
      await this.#saveGroups();
    }

    const defaultGroup = this.#defaultGroup();
    let tasksChanged = false;
    for (const task of this.tasks) {
      if (!task.groupId) {
        task.groupId = defaultGroup.id;
        task.groupName = defaultGroup.name;
        tasksChanged = true;
      }
    }
    if (tasksChanged) await this.#save();
  }

  async #save() {
    await mkdir(path.dirname(this.dbPath), { recursive: true });
    await writeFile(this.dbPath, JSON.stringify(this.tasks, null, 2));
  }

  async #saveGroups() {
    await mkdir(path.dirname(this.groupsPath), { recursive: true });
    await writeFile(this.groupsPath, JSON.stringify(this.groups, null, 2));
  }

  #defaultGroup() {
    return this.groups.find((g) => g.isDefault);
  }

  #findGroup(id) {
    const group = this.groups.find((g) => g.id === id);
    if (!group) throw new GroupNotFoundError(id);
    return group;
  }

  #resolveGroup(groupId) {
    if (groupId === undefined || groupId === null) return this.#defaultGroup();
    const found = this.groups.find((g) => g.id === groupId);
    if (!found) throw new InvalidGroupIdError(groupId);
    return found;
  }

  #validateGroupName(name, { excludeId } = {}) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new InvalidGroupNameError('A non-empty "name" is required.');
    if (trimmed.length > MAX_GROUP_NAME_LENGTH) {
      throw new InvalidGroupNameError(`"name" must be at most ${MAX_GROUP_NAME_LENGTH} characters.`);
    }
    if (this.groups.some((g) => g.name === trimmed && g.id !== excludeId)) {
      throw new InvalidGroupNameError(`A group named "${trimmed}" already exists.`);
    }
    return trimmed;
  }

  listGroups() {
    return this.groups.map((g) => ({ ...g }));
  }

  async createGroup(name) {
    const trimmed = this.#validateGroupName(name);
    const group = { id: randomUUID(), name: trimmed, isDefault: false };
    this.groups.push(group);
    await this.#saveGroups();
    return { ...group };
  }

  async updateGroup(id, { name, isDefault } = {}) {
    const group = this.#findGroup(id);
    if (name !== undefined) {
      group.name = this.#validateGroupName(name, { excludeId: id });
      for (const task of this.tasks) {
        if (task.groupId === id) task.groupName = group.name;
      }
      await this.#save();
    }
    if (isDefault === true) {
      for (const g of this.groups) g.isDefault = g.id === id;
    }
    await this.#saveGroups();
    return { ...group };
  }

  async deleteGroup(id) {
    const group = this.#findGroup(id);
    if (this.tasks.some((t) => t.groupId === id)) throw new GroupNotEmptyError(id);
    if (group.isDefault) throw new GroupIsDefaultError(id);
    this.groups = this.groups.filter((g) => g.id !== id);
    await this.#saveGroups();
  }

  list({ overdue, tag, sort, group } = {}) {
    const today = new Date().toISOString().slice(0, 10);
    let tasks = this.tasks;
    if (overdue) {
      tasks = tasks.filter((task) => !task.completed && task.due !== null && task.due < today);
    }
    if (tag !== undefined) {
      tasks = tasks.filter((task) => task.tags.includes(tag));
    }
    if (group !== undefined) {
      tasks = tasks.filter((task) => task.groupId === group);
    }
    tasks = tasks.map((task) => ({ ...task }));
    if (sort === 'priority') {
      tasks.sort((a, b) => {
        const priorityDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (priorityDiff !== 0) return priorityDiff;
        return compareDue(a, b);
      });
    } else if (sort === 'due') {
      tasks.sort(compareDue);
    }
    return tasks;
  }

  async create(title, due = null, priority = 'normal', tags = [], note = '', groupId = undefined, color = null) {
    const group = this.#resolveGroup(groupId);
    const task = {
      id: randomUUID(),
      title,
      completed: false,
      due,
      priority,
      tags: dedupeTags(tags),
      note,
      groupId: group.id,
      groupName: group.name,
      color,
    };
    this.tasks.push(task);
    await this.#save();
    return { ...task };
  }

  #find(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  async setCompleted(id, completed) {
    return this.update(id, { completed });
  }

  async update(id, { completed, due, priority, tags, note, groupId, color } = {}) {
    const task = this.#find(id);
    let resolvedGroup;
    if (groupId !== undefined) {
      resolvedGroup = this.groups.find((g) => g.id === groupId);
      if (!resolvedGroup) throw new InvalidGroupIdError(groupId);
    }
    if (completed !== undefined) task.completed = completed;
    if (due !== undefined) task.due = due;
    if (priority !== undefined) task.priority = priority;
    if (tags !== undefined) task.tags = dedupeTags(tags);
    if (note !== undefined) task.note = note;
    if (color !== undefined) task.color = color;
    if (resolvedGroup) {
      task.groupId = resolvedGroup.id;
      task.groupName = resolvedGroup.name;
    }
    await this.#save();
    return { ...task };
  }

  async delete(id) {
    this.#find(id);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    await this.#save();
  }
}
