import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { connect } from "../src/db.js";
import { cli } from "./helpers.js";

// The production driver path: node-postgres talking the real wire protocol to PGlite over a local socket. Still no Docker.
describe("connect (node-postgres over a PGlite socket)", () => {
  let pglite: PGlite;
  let server: PGLiteSocketServer;
  let dsn = "";
  let dir = "";

  before(async () => {
    pglite = new PGlite();
    await pglite.waitReady;
    server = new PGLiteSocketServer({ db: pglite, host: "127.0.0.1", port: 0 });
    await server.start();
    const port = (server as unknown as { port: number }).port;
    assert.equal(typeof port, "number");
    dsn = `postgres://sentinel:secret@127.0.0.1:${port}/postgres`;
    dir = await mkdtemp(join(tmpdir(), "pgs-socket-"));
  });

  after(async () => {
    await server.stop();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("runs each query in its own transaction with a local statement_timeout, and survives a failed query", async () => {
    const db = await connect(dsn, { timeoutMs: 5_000 });
    try {
      const [row] = await db.query<{ timeout: string; n: unknown }>("select current_setting('statement_timeout') as timeout, count(*) as n from (values (1), (2)) v");
      assert.match(String(row?.timeout), /^(5s|5000ms)$/);
      assert.equal(typeof row?.n, "string", "node-postgres hands bigint back as a string; toNum() copes with it");
      await assert.rejects(db.query("select * from missing_table"), /does not exist/);
      const [again] = await db.query<{ ok: number }>("select 1 as ok");
      assert.equal(again?.ok, 1, "the connection is still usable after a rollback");
    } finally {
      await db.close();
    }
  });

  it("a connection that drops mid-run rejects the queries instead of crashing the process", async () => {
    const other = new PGlite();
    await other.waitReady;
    const flaky = new PGLiteSocketServer({ db: other, host: "127.0.0.1", port: 0 });
    await flaky.start();
    const db = await connect(`postgres://sentinel:secret@127.0.0.1:${(flaky as unknown as { port: number }).port}/postgres`, { timeoutMs: 5_000 });
    try {
      assert.deepEqual(await db.query("select 1 as ok"), [{ ok: 1 }]);
      await flaky.stop();
      await new Promise((r) => setTimeout(r, 200));
      await assert.rejects(db.query("select 1 as ok"));
    } finally {
      await db.close().catch(() => undefined);
      await other.close();
    }
  });

  it("the CLI does a full run: baselines, then failures with a Markdown report, a report file, JSON output and table state", async () => {
    await pglite.exec("create table users (id int primary key, email text); create table orders (id int primary key, user_id int); insert into users values (1, 'a@x.io'), (2, 'b@x.io'); insert into orders values (1, 1), (2, 2), (3, 1);");
    const config = join(dir, "sentinel.yml");
    await writeFile(config, [
      `dsn: ${dsn}`,
      "state:",
      "  table: public.pg_sentinel_state",
      "checks:",
      "  - type: row_count_delta",
      "    table: orders",
      "    max_delta_pct: 25",
      "  - type: duplicates",
      "    table: users",
      "    columns: [email]",
      "  - type: orphans",
      "    table: orders",
      "    column: user_id",
      "    references: users(id)",
      "  - type: null_rate",
      "    table: users",
      "    column: email",
      "    max_pct: 10",
      "  - type: sql",
      "    name: answer",
      "    query: select 42",
      "    max: 100",
      "",
    ].join("\n"));

    const first = await cli([config]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^pg-sentinel: 5 passed of 5 checks · 127\.0\.0\.1\/postgres · \d+ ms\n$/);

    await pglite.exec("delete from orders where id > 1; insert into orders values (4, 99); insert into users values (3, 'a@x.io');");
    const second = await cli([config, "--report", join(dir, "report.md")]);
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stdout, /^# pg-sentinel report\n\n\*\*FAIL\*\* · 3 failed, 2 passed of 5 checks · `127\.0\.0\.1\/postgres`/);
    assert.match(second.stdout, /❌ fail \| orders rows \| 2 rows · -1 rows \(-33\.3%\) vs 3 last run \| ±25%/);
    assert.match(second.stdout, /❌ fail \| users duplicates on email \| 1 duplicate group \(1 extra row\) \| max 0 groups/);
    assert.match(second.stdout, /❌ fail \| orders\.user_id orphans \| 1 row points to a missing users\.id \| max 0/);
    assert.match(second.stdout, /✅ pass \| answer \| 42 · 42 last run \| max 100/);
    assert.ok(second.stdout.includes('- email = "a@x.io" × 2 rows'), second.stdout);
    assert.ok(second.stdout.includes("- sample user_id values: 99"), second.stdout);
    assert.equal(await readFile(join(dir, "report.md"), "utf8"), second.stdout);
    assert.ok(!second.stdout.includes("secret"), "credentials never reach the report");

    const third = await cli([config, "--json", "--dry-run"]);
    assert.equal(third.code, 1, third.stderr);
    const json = JSON.parse(third.stdout) as { status: string; database: string; checks: { status: string }[] };
    assert.equal(json.status, "fail");
    assert.equal(json.database, "127.0.0.1/postgres");
    assert.deepEqual(json.checks.map((c) => c.status), ["pass", "fail", "fail", "pass", "pass"], "the row count is now compared with the second run's baseline");
    assert.ok(!third.stdout.includes("secret"));

    const state = await pglite.query<{ check_name: string; value: number }>("select check_name, value from public.pg_sentinel_state");
    const rows = state.rows.sort((a, b) => (a.check_name < b.check_name ? -1 : 1));
    assert.deepEqual(rows, [
      { check_name: "answer", value: 42 },
      { check_name: "orders rows", value: 2 },
      { check_name: "orders.user_id orphans", value: 1 },
      { check_name: "users duplicates on email", value: 1 },
      { check_name: "users.email null rate", value: 0 },
    ]);
  });
});
