// A minimal in-memory stand-in for a `pg`-style database client (an object
// with an async `query(text, params)` method returning `{ rows }`), so
// Postgres-backed code can be exercised in tests without a real Postgres
// server. It understands only the small, generic subset of SQL this
// product's `tasks` and `groups` tables need: CREATE TABLE, ALTER TABLE ...
// ADD COLUMN IF NOT EXISTS ... (backfills existing rows missing the column,
// like Postgres does), INSERT (with optional ON CONFLICT ... DO NOTHING and
// RETURNING), SELECT (optionally filtered by a WHERE clause of `col = $n`,
// `col IS NULL` or `col IS NOT NULL` conditions joined with AND, and/or
// LIMIT), UPDATE ... SET ... WHERE (affecting every matching row, not just
// one), and DELETE FROM ... WHERE.
//
// Each table tracks which columns exist, seeded with the columns that table
// has always had, plus any a test adds via ALTER TABLE — same as Postgres,
// SELECT/UPDATE on an undeclared column throws. This lets a test tell a real
// migration apart from an app-layer stand-in: a column only a store module
// knows about, that migrate() never declared, doesn't exist here either.

const BASELINE_COLUMNS = {
  tasks: ['seq', 'id', 'title', 'completed', 'due', 'priority', 'tags'],
  groups: ['seq', 'id', 'name', 'is_default'],
};

function resolveParam(placeholder, params) {
  const match = placeholder.match(/^\$(\d+)$/);
  if (!match) return undefined;
  return params[Number(match[1]) - 1];
}

function splitList(text) {
  return text.split(',').map((part) => part.trim()).filter(Boolean);
}

// Extracts the WHERE clause text, stopping before ORDER BY/LIMIT if present.
function parseWhereClause(sql) {
  const match = sql.match(/\bWHERE\s+(.+?)(?:\s+ORDER BY\b|\s+LIMIT\b|\s+FOR\s+(?:SHARE|UPDATE)\b|$)/is);
  return match ? match[1].trim() : null;
}

function buildPredicate(whereText, params) {
  if (!whereText) return () => true;
  const conditions = whereText.split(/\s+AND\s+/i).map((cond) => cond.trim());
  const checks = conditions.map((cond) => {
    let m;
    if ((m = cond.match(/^(\w+)\s*=\s*\$(\d+)$/))) {
      const col = m[1];
      const value = params[Number(m[2]) - 1];
      return (row) => row[col] === value;
    }
    if ((m = cond.match(/^(\w+)\s+IS\s+NOT\s+NULL$/i))) {
      const col = m[1];
      return (row) => row[col] !== null && row[col] !== undefined;
    }
    if ((m = cond.match(/^(\w+)\s+IS\s+NULL$/i))) {
      const col = m[1];
      return (row) => row[col] === null || row[col] === undefined;
    }
    throw new Error(`Unsupported WHERE condition in fake client: ${cond}`);
  });
  return (row) => checks.every((check) => check(row));
}

export function createFakeClient() {
  const tables = Object.fromEntries(
    Object.entries(BASELINE_COLUMNS).map(([name, columns]) => [name, { rows: [], columns: new Set(columns) }]),
  );

  function getTable(name, sql) {
    const table = tables[name];
    if (!table) throw new Error(`Unknown table in fake client: ${name} (from: ${sql})`);
    return table;
  }

  return {
    async query(text, params = []) {
      const sql = text.trim();

      if (/^CREATE TABLE/i.test(sql)) {
        return { rows: [] };
      }

      // Transactions, locks, indexes and constraints change nothing in a
      // single-threaded in-memory table; the real-Postgres tests cover them.
      if (/^(BEGIN|COMMIT|ROLLBACK|LOCK\b|DO\b|CREATE UNIQUE INDEX|SELECT pg_advisory_xact_lock)/i.test(sql)) {
        return { rows: [] };
      }

      if (/^ALTER TABLE/i.test(sql)) {
        const tableName = sql.match(/^ALTER TABLE\s+(\w+)/i)?.[1];
        const table = getTable(tableName, sql);
        const match = sql.match(
          /ADD COLUMN\s+(?:IF NOT EXISTS\s+)?(\w+)\s+\w+(?:\([^)]*\))?(?:\s+NOT NULL)?(?:\s+DEFAULT\s+'([^']*)')?/i,
        );
        if (!match) throw new Error(`Unsupported ALTER TABLE in fake client: ${sql}`);
        const [, column, defaultValue] = match;
        table.columns.add(column);
        for (const row of table.rows) {
          if (!(column in row)) row[column] = defaultValue ?? null;
        }
        return { rows: [] };
      }

      if (/^INSERT INTO/i.test(sql)) {
        const tableName = sql.match(/^INSERT INTO\s+(\w+)/i)?.[1];
        const table = getTable(tableName, sql);
        const match = sql.match(/\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i);
        if (!match) throw new Error(`Unsupported INSERT in fake client: ${sql}`);
        const columns = match[1].split(',').map((c) => c.trim());
        const placeholders = match[2].split(',').map((p) => p.trim());
        const row = {};
        columns.forEach((col, i) => {
          row[col] = resolveParam(placeholders[i], params);
        });

        if (/ON CONFLICT/i.test(sql) && table.rows.some((r) => r.id === row.id)) {
          return { rows: [] };
        }

        table.rows.push(row);
        return { rows: /RETURNING/i.test(sql) ? [{ ...row }] : [] };
      }

      if (/^SELECT/i.test(sql)) {
        const tableName = sql.match(/FROM\s+(\w+)/i)?.[1];
        const table = getTable(tableName, sql);
        const columnsMatch = sql.match(/^SELECT\s+(.+?)\s+FROM\s+\w+/i);
        const requested = columnsMatch ? splitList(columnsMatch[1]) : ['*'];
        if (!requested.includes('*')) {
          for (const col of requested) {
            if (!table.columns.has(col)) throw new Error(`column "${col}" does not exist`);
          }
        }
        const predicate = buildPredicate(parseWhereClause(sql), params);
        let rows = table.rows.filter(predicate);
        const limitMatch = sql.match(/\bLIMIT\s+(\d+)/i);
        if (limitMatch) rows = rows.slice(0, Number(limitMatch[1]));
        return {
          rows: rows.map((r) =>
            requested.includes('*') ? { ...r } : Object.fromEntries(requested.map((col) => [col, r[col] ?? null])),
          ),
        };
      }

      if (/^UPDATE/i.test(sql)) {
        const tableName = sql.match(/^UPDATE\s+(\w+)/i)?.[1];
        const table = getTable(tableName, sql);
        const setMatch = sql.match(/\bSET\s+(.+?)(?:\s+WHERE\b|$)/is);
        if (!setMatch) throw new Error(`Unsupported UPDATE (no SET) in fake client: ${sql}`);
        const predicate = buildPredicate(parseWhereClause(sql), params);
        const matched = table.rows.filter(predicate);
        for (const row of matched) {
          for (const assignment of setMatch[1].split(',')) {
            const [col, placeholder] = assignment.split('=').map((s) => s.trim());
            if (!table.columns.has(col)) throw new Error(`column "${col}" does not exist`);
            row[col] = resolveParam(placeholder, params);
          }
        }
        return { rows: /RETURNING/i.test(sql) ? matched.map((r) => ({ ...r })) : [], rowCount: matched.length };
      }

      if (/^DELETE FROM/i.test(sql)) {
        const tableName = sql.match(/^DELETE FROM\s+(\w+)/i)?.[1];
        const table = getTable(tableName, sql);
        const predicate = buildPredicate(parseWhereClause(sql), params);
        const before = table.rows.length;
        table.rows = table.rows.filter((r) => !predicate(r));
        return { rows: [], rowCount: before - table.rows.length };
      }

      throw new Error(`Unsupported query in fake client: ${sql}`);
    },
  };
}
