import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Config } from "../src/config.js";
import { run } from "../src/index.js";
import { borrowDb, closeDb, freshSchema, testDb } from "./helpers.js";

after(closeDb);

type Call = { url: string; body: Record<string, unknown> };

function fakeFetch(calls: Call[], status = 200): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response("", { status });
  }) as typeof fetch;
}

describe("run", () => {
  let dir = "";
  let s = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pgs-run-"));
    const db = await testDb();
    s = await freshSchema();
    await db.query(`create table ${s}.users (id int primary key, email text)`);
    await db.query(`create table ${s}.orders (id int primary key, user_id int)`);
    await db.query(`insert into ${s}.users values (1, 'a@x.io'), (2, 'b@x.io')`);
    await db.query(`insert into ${s}.orders values (1, 1), (2, 2), (3, 1)`);
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const config = (overrides: Partial<Config> = {}): Config => ({
    dsn: "postgres://user:secret@db.example.com:5432/app",
    timeoutMs: 5_000,
    state: { kind: "json", path: join(dir, "state.json") },
    checks: [
      { type: "row_count_delta", name: "orders rows", severity: "fail", table: `${s}.orders`, maxDeltaPct: 25, estimate: false },
      { type: "duplicates", name: "user emails", severity: "fail", table: `${s}.users`, columns: ["email"], max: 0 },
      { type: "orphans", name: "order owners", severity: "fail", table: `${s}.orders`, column: "user_id", refTable: `${s}.users`, refColumn: "id", max: 0 },
    ],
    ...overrides,
  });
  const webhook = { url: "https://hooks.example/abc", preset: "google-chat", on: "failure" } as const;

  it("first run records baselines, passes, saves state and keeps credentials out of the report", async () => {
    const calls: Call[] = [];
    const result = await run(config({ webhook }), { connect: borrowDb, fetch: fakeFetch(calls) });
    assert.equal(result.status, "pass");
    assert.equal(result.exitCode, 0);
    assert.equal(result.database, "db.example.com/app");
    assert.ok(!result.markdown.includes("secret"));
    assert.match(result.markdown, /orders rows \| 3 rows · baseline recorded/);
    assert.equal(calls.length, 0, "no webhook on a clean run with on: failure");
    assert.equal(result.webhook, undefined);
    const state = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { checks: Record<string, { value: number }> };
    assert.deepEqual(Object.fromEntries(Object.entries(state.checks).map(([k, v]) => [k, v.value])), { "orders rows": 3, "user emails": 0, "order owners": 0 });
  });

  it("second run compares against the saved state, fails, and posts the webhook", async () => {
    const db = await testDb();
    await db.query(`delete from ${s}.orders where id > 1`);
    await db.query(`insert into ${s}.orders values (4, 99)`);
    const calls: Call[] = [];
    const result = await run(config({ webhook }), { connect: borrowDb, fetch: fakeFetch(calls) });
    assert.equal(result.status, "fail");
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.counts, { pass: 1, warn: 0, fail: 2, error: 0 });
    assert.match(result.markdown, /❌ fail \| orders rows \| 2 rows · -1 rows \(-33\.3%\) vs 3 last run \| ±25%/);
    assert.match(result.markdown, /❌ fail \| order owners \| 1 row points to a missing/);
    assert.deepEqual(result.webhook, { sent: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, webhook.url);
    assert.match(String(calls[0]!.body.text), /^\*pg-sentinel: FAIL\* · 2 failed, 1 passed of 3 checks/);
  });

  it("dry run evaluates everything but saves no state and sends nothing", async () => {
    const before = await readFile(join(dir, "state.json"), "utf8");
    const calls: Call[] = [];
    const result = await run(config({ webhook: { ...webhook, on: "always" } }), { connect: borrowDb, fetch: fakeFetch(calls), dryRun: true });
    assert.equal(result.status, "fail");
    assert.equal(calls.length, 0);
    assert.equal(await readFile(join(dir, "state.json"), "utf8"), before);
  });

  it("a webhook that fails to deliver is reported without changing the exit code", async () => {
    const calls: Call[] = [];
    const result = await run(config({ webhook }), { connect: borrowDb, fetch: fakeFetch(calls, 500) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.webhook?.sent, false);
    assert.match(String(result.webhook?.error), /500/);
  });

  it("on: always posts even when everything passes, and warnings keep exit code 0", async () => {
    const calls: Call[] = [];
    const checks: Config["checks"] = [
      { type: "duplicates", name: "user emails", severity: "fail", table: `${s}.users`, columns: ["email"], max: 0 },
      { type: "orphans", name: "order owners", severity: "warn", table: `${s}.orders`, column: "user_id", refTable: `${s}.users`, refColumn: "id", max: 0 },
    ];
    const result = await run(config({ checks, webhook: { ...webhook, preset: "slack", on: "always" } }), { connect: borrowDb, fetch: fakeFetch(calls) });
    assert.equal(result.status, "warn");
    assert.equal(result.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.ok(Array.isArray(calls[0]!.body.blocks));
  });

  it("a check that errors gives exit code 2 while the other checks still run", async () => {
    const checks: Config["checks"] = [
      { type: "row_count_delta", name: "missing", severity: "fail", table: `${s}.nope`, maxDeltaPct: 10, estimate: false },
      { type: "duplicates", name: "user emails", severity: "fail", table: `${s}.users`, columns: ["email"], max: 0 },
    ];
    const result = await run(config({ checks }), { connect: borrowDb });
    assert.equal(result.status, "error");
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.checks.map((c) => c.status), ["error", "pass"]);
    assert.match(result.markdown, /💥 error \| missing \| error: .*does not exist/);
  });

  it("keeps state in a sentinel table when configured", async () => {
    const state = { kind: "table", table: `${s}.sentinel_state` } as const;
    const dry = await run(config({ state, checks: [{ type: "row_count_delta", name: "users rows", severity: "fail", table: `${s}.users`, maxDeltaPct: 10, estimate: false }] }), { connect: borrowDb, dryRun: true });
    assert.match(dry.markdown, /baseline recorded/);
    assert.deepEqual(await (await testDb()).query(`select to_regclass('${s}.sentinel_state') is not null as present`), [{ present: false }], "a dry run does not create the state table");
    const first = await run(config({ state, checks: [{ type: "row_count_delta", name: "users rows", severity: "fail", table: `${s}.users`, maxDeltaPct: 10, estimate: false }] }), { connect: borrowDb });
    assert.match(first.markdown, /baseline recorded/);
    const second = await run(config({ state, checks: [{ type: "row_count_delta", name: "users rows", severity: "fail", table: `${s}.users`, maxDeltaPct: 10, estimate: false }] }), { connect: borrowDb });
    assert.match(second.markdown, /2 rows · \+0 rows \(\+0\.0%\) vs 2 last run/);
    const db = await testDb();
    const rows = await db.query<{ check_name: string }>(`select check_name from ${s}.sentinel_state`);
    assert.deepEqual(rows, [{ check_name: "users rows" }]);
  });
});
