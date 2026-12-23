// One-time repair, at upgrade, of group data written by the version before
// the database enforced the group rules (unique names, exactly one default,
// no todo in a missing group, todos carry their group's current name).
//
// migrate.js runs it inside the same locked transaction that then adds the
// unique indexes and the foreign key holding those rules (it has to come
// first, or they could not be added). On data that keeps the rules, which is
// every start after the first, it changes nothing.
//
// Order: repairGroups(), then make sure exactly one default exists
// (migrate.js's ensureDefaultGroup), then repairTasks(defaultGroup).

// One-time repair of groups damaged before the database enforced the group
// rules (a no-op on data that keeps them):
// - groups sharing a name: the earliest-created keeps it, each later one is
//   renamed by adding " (2)", " (3)", ... in order of creation (skipping a
//   suffix another group already uses);
// - more than one default: the earliest-created of them stays default.
export async function repairGroups(conn) {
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
export async function repairTasks(conn, defaultGroup) {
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
