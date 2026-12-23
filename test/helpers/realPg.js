// Starts a throwaway Postgres server for tests that need real concurrency
// (locks, transactions, constraints), which the in-memory fake client cannot
// show. It listens only on a Unix socket in a temp directory (this sandbox
// drops TCP loopback). Returns null when no Postgres binaries are installed,
// so callers can skip instead of fail.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';

function findBinDir() {
  try {
    const found = execFileSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' }).trim();
    if (found) return path.dirname(found);
  } catch {
    // not on PATH
  }
  const root = '/usr/lib/postgresql';
  if (!existsSync(root)) return null;
  const versions = readdirSync(root).sort((a, b) => Number(b) - Number(a));
  for (const v of versions) {
    const dir = path.join(root, v, 'bin');
    if (existsSync(path.join(dir, 'initdb'))) return dir;
  }
  return null;
}

export async function startRealPostgres() {
  const bin = findBinDir();
  if (!bin || process.getuid?.() === 0) return null;
  const dir = await mkdtemp(path.join(tmpdir(), 'todo-api-pg-'));
  const data = path.join(dir, 'data');
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-sync'], { stdio: 'ignore' });
  execFileSync(
    path.join(bin, 'pg_ctl'),
    ['-D', data, '-w', '-l', path.join(dir, 'log'), '-o', `-k ${dir} -c listen_addresses= -c fsync=off`, 'start'],
    { stdio: 'ignore' },
  );
  let counter = 0;
  return {
    // A fresh, empty database per call, so tests do not see each other's data.
    async newDatabase() {
      counter += 1;
      const name = `t${counter}`;
      const admin = new pg.Client({ host: dir, user: 'postgres', database: 'postgres' });
      await admin.connect();
      await admin.query(`CREATE DATABASE ${name}`);
      await admin.end();
      const pool = new pg.Pool({ host: dir, user: 'postgres', database: name, max: 10 });
      pool.on('error', () => {});
      return pool;
    },
    async stop() {
      execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
      await rm(dir, { recursive: true, force: true });
    },
  };
}
