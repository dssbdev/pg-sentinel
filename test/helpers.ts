import { PGlite } from "@electric-sql/pglite";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import type { Db } from "../src/db.js";
import { connect } from "../src/db.js";

const root = resolve(import.meta.dirname, "..");
// The CLI is spawned from other directories, so tsx is passed by absolute URL rather than by name.
const tsx = import.meta.resolve("tsx");

/** Runs the CLI from source in a child process and resolves with its exit code and output. */
export function cli(args: string[], cwd = root): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, ["--import", tsx, join(root, "src", "cli.ts"), ...args], { cwd, env: { ...process.env, DATABASE_URL: "" } }, (err, stdout, stderr) => {
      done({ code: err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0, stdout, stderr });
    });
  });
}

const dsn = process.env.PG_SENTINEL_TEST_DSN;
const schemas: string[] = [];
let shared: Promise<Db> | undefined;
let counter = 0;

/** One database per test file: in-process PGlite by default, a real Postgres when PG_SENTINEL_TEST_DSN is set. */
export function testDb(): Promise<Db> {
  shared ??= dsn ? connect(dsn, { timeoutMs: 10_000 }) : pglite();
  return shared;
}

async function pglite(): Promise<Db> {
  const pg = new PGlite();
  await pg.waitReady;
  return {
    query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await pg.query<T>(sql, params)).rows,
    close: () => pg.close(),
  };
}

/** A fresh schema per test, so tables never collide between tests or between parallel files on a real database. */
export async function freshSchema(): Promise<string> {
  const db = await testDb();
  const name = `pgs_test_${process.pid.toString(36)}_${++counter}`;
  await db.query(`drop schema if exists ${name} cascade`);
  await db.query(`create schema ${name}`);
  schemas.push(name);
  return name;
}

/** Drops every schema this file created and closes the connection. Register it with after(). */
export async function closeDb(): Promise<void> {
  if (!shared) return;
  const db = await shared;
  for (const s of schemas) await db.query(`drop schema if exists ${s} cascade`);
  await db.close();
  shared = undefined;
}

/** The shared Db with a no-op close, for handing to run(), which closes whatever it is given. */
export async function borrowDb(): Promise<Db> {
  const db = await testDb();
  return { query: db.query, close: async () => undefined };
}
