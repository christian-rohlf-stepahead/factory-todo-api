# Todo API

An HTTP JSON API for a simple todo list. Tasks are persisted to Postgres, so
the list survives an API restart. There is no authentication; this is a local
proof-of-concept.

## Requirements

- Node.js 22 or later
- A Postgres database, when running against Postgres (see below)

## Running locally

```sh
npm start
```

By default — with no `DATABASE_URL` set — the API listens on
`http://localhost:3000` and stores tasks in `./data/tasks.json` (created
automatically on first write), for local development without a database.

Configure these with environment variables:

- `PORT` — port to listen on (default `3000`)
- `DATABASE_URL` — a Postgres connection string (e.g.
  `postgres://user:pass@localhost:5432/todo`). When set, the API connects to
  Postgres, runs its migration (creating the schema and, on a fresh database,
  seeding three example todos) on startup, and stores tasks there instead of
  the JSON file.
- `TODO_DB_PATH` — path to the JSON file used for storage when `DATABASE_URL`
  is not set (default `./data/tasks.json`)

```sh
PORT=4000 DATABASE_URL=postgres://user:pass@localhost:5432/todo npm start
```

## pgAdmin

In every environment the deploy chart deploys to, it also runs
[pgAdmin](https://www.pgadmin.org/) at its own ingress host, alongside
`api`, `web` and the web terminal, for browsing the Postgres database
behind todo-api. It is not part of running this repository locally.

Log in with the hardcoded pgAdmin username `admin@example.com` and password
`ChangeMe123`. **This is a temporary, local/dev-only credential**, to be
replaced once the product needs real authentication for pgAdmin — it is
separate from the Postgres credentials below.

On first login, the todo Postgres server is already listed in pgAdmin's
tree, with its host, port and database name filled in. Connecting to it
prompts for the Postgres password, which pgAdmin does not store: enter
`todo` (the hardcoded `postgres.password` in `deploy/chart/values.yaml`),
alongside the already-filled-in `todo` username.

## Running the tests

```sh
npm test
```

## API

All request and response bodies are JSON. A task has the shape:

```json
{ "id": "...", "title": "...", "completed": false, "due": null, "priority": "normal", "tags": [], "note": "", "groupId": "...", "groupName": "General" }
```

`due` is an optional due date as an ISO `YYYY-MM-DD` string, or `null` if none
is set.

`priority` is one of `"low"`, `"normal"`, or `"high"`, defaulting to
`"normal"`.

`tags` is an array of lowercase-letter strings (`a`-`z` only, e.g. `"home"`),
defaulting to `[]`. Duplicate tags given for the same task are silently
reduced to their distinct set.

`note` is an optional free-text string of at most 500 characters, defaulting
to `""`. It is stored exactly as given, without trimming.

`groupId` is the id of the group (see below) the task belongs to. Every task
belongs to exactly one group; omitting it (or sending `null`) on creation
assigns the task to the current default group. `groupName` is that group's
current name, denormalized onto the task so a client never has to resolve it
with a separate `GET /groups` call; it is kept in sync whenever the group is
renamed.

### `POST /tasks`

Create a task.

Request body: `{ "title": "Buy milk", "due": "2026-11-01", "priority": "high", "tags": ["home"], "note": "Ask Sam about the delivery window.", "groupId": "..." }`
(`due`, `priority`, `tags`, `note`, and `groupId` are all optional; omit
`due` to leave the task with no due date, omit `priority` to default it to
`"normal"`, omit `tags` to default it to `[]`, omit `note` to default it to
`""`, and omit `groupId` — or send it as `null` — to assign the task to the
current default group)

Response: `201 Created` with the new task, including its generated `id`, or
`400 Bad Request` if `due` is present and isn't a valid `YYYY-MM-DD` date, if
`priority` is present and isn't `"low"`, `"normal"`, or `"high"`, if `tags`
is present and isn't an array of lowercase-letter strings, if `note` is
present and is longer than 500 characters, or if `groupId` is present and
doesn't match an existing group.

### `GET /tasks`

List all tasks.

Query parameters:

- `overdue` — when `true`, only return tasks that are not completed and have
  a due date strictly before today (UTC). Tasks with no due date, a due date
  of today or later, or that are completed, are excluded. Any other value, or
  omitting the parameter, returns all tasks.
- `tag` — only return tasks whose `tags` include this value. Omitting the
  parameter returns tasks regardless of tag.
- `group` — a group id; only return tasks whose `groupId` matches it.
  Omitting the parameter returns tasks regardless of group.
- `sort` — when `priority`, order results by priority: `high` tasks first,
  then `normal`, then `low`. Within a priority tier, tasks are ordered by
  `due` date ascending (soonest first); undated tasks come after all dated
  tasks in that tier. When `due`, order results by `due` date ascending
  (soonest first), with undated tasks after all dated tasks. Omitting the
  parameter keeps insertion order. Any other value returns `400 Bad Request`
  naming the accepted values (`priority`, `due`).

`overdue`, `tag`, and `group` narrow the list (AND) before `sort` orders what
remains.

Response: `200 OK` with an array of tasks, `400 Bad Request` if `sort` is
present and isn't `"priority"` or `"due"`.

### `GET /tasks.csv`

Export all tasks as CSV, in the same order as `GET /tasks` with no query
parameters (query parameters are ignored on this endpoint).

Response: `200 OK` with `Content-Type: text/csv; charset=utf-8`. The first
line is the header row `id,title,completed,due,priority,tags,note`, followed
by one row per task. `tags` is rendered as the task's tags joined with `;`.
A `title` or `note` containing a comma, a double quote, or a line break is
quoted and escaped per CSV rules (RFC 4180).

### `GET /tasks/summary`

Count all tasks, across all groups. Query parameters are ignored on this
endpoint: `group`, `tag`, `overdue` or `sort` give the same counts as none.

Response: `200 OK` with an object holding exactly four whole numbers:

```json
{ "total": 5, "open": 3, "done": 2, "overdue": 1 }
```

- `total` — the number of tasks `GET /tasks` returns with no query
  parameters.
- `open` — the tasks not completed (`completed: false`).
- `done` — the tasks completed (`completed: true`); `open` + `done` always
  equals `total`.
- `overdue` — the tasks not completed with a due date strictly before today
  (UTC), the same rule as `GET /tasks?overdue=true`. A task due today, a task
  with no due date and a completed task are not counted. An overdue task is
  also counted in `open`.

With no tasks, every count is `0`. Only `GET` is served here: `PATCH` and
`DELETE /tasks/summary` are handled as `/tasks/:id` with the id `summary`
and answer `404 Not Found` (`Task not found: summary`).

### `PATCH /tasks/:id`

Update a task's `completed` status, `due` date, `priority`, `tags`, `note`,
`groupId`, or any combination of the six.

Request body: `{ "completed": true }` and/or `{ "due": "2026-11-01" }`
and/or `{ "priority": "high" }` and/or `{ "tags": ["home"] }` and/or
`{ "note": "Ask Sam about the delivery window." }` and/or
`{ "groupId": "..." }` (send `due: null` to clear a due date; sending `tags`
replaces the task's whole tag list, it does not merge with the existing one;
send `note: ""` to clear the note; `groupId` moves the task to another
existing group; at least one of `completed`, `due`, `priority`, `tags`,
`note`, or `groupId` must be present)

Response: `200 OK` with the updated task, `400 Bad Request` if `due` is
present, non-null, and not a valid `YYYY-MM-DD` date, if `priority` is
present and isn't `"low"`, `"normal"`, or `"high"`, if `tags` is present and
isn't an array of lowercase-letter strings, if `note` is present and is
longer than 500 characters, if `groupId` is present and doesn't match an
existing group, or `404 Not Found` if `:id` doesn't exist.

### `DELETE /tasks/:id`

Delete a task.

Response: `204 No Content`, or `404 Not Found` if `:id` doesn't exist.

## Groups

A group is a named bucket a task belongs to, with the shape:

```json
{ "id": "...", "name": "General", "isDefault": true }
```

`name` must be non-empty after trimming and at most 100 characters, and
unique (case-sensitive exact match) across groups. Exactly one group is
always marked `isDefault: true`; a fresh database's migration creates one
named `General` and assigns every seed todo to it.

### `POST /groups`

Create a group.

Request body: `{ "name": "Work" }`

Response: `201 Created` with the new group (`isDefault` is always `false` for
a newly created group — only `PATCH /groups/:id` can make a group default),
or `400 Bad Request` if `name` is missing, blank, or already used by another
group.

### `GET /groups`

List every group.

Response: `200 OK` with an array of groups.

### `PATCH /groups/:id`

Rename a group and/or make it the default. There is no way to make a group
*not* default by patching it directly — a group stops being default only
because another group is made default instead.

Request body: `{ "name": "Office" }` and/or `{ "isDefault": true }`

Response: `200 OK` with the updated group, `400 Bad Request` if `name` is
present and is blank or already used by another group, or `404 Not Found` if
`:id` doesn't exist.

### `DELETE /groups/:id`

Delete a group.

Response: `204 No Content`, `404 Not Found` if `:id` doesn't exist, or
`409 Conflict` naming the reason if the group still has tasks assigned to
it, or if it is the current default group (a group can't be deleted out from
under tasks that still point to it, and there must always be a default).

`GET /tasks.csv` (above) is unaffected by groups: it ignores the `group`
query parameter along with every other one, and its header row and columns
are unchanged — it does not include `groupId` or `groupName`.

### Errors

Errors are returned as `{ "error": "..." }` with a `4xx` status code, e.g. a
`404` for an unknown task or group ID, a `400` for a missing/invalid request
body, or a `409` for a refused group deletion.
