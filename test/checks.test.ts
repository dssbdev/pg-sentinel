import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { runCheck } from "../src/checks.js";
import type { Check } from "../src/config.js";
import { closeDb, freshSchema, testDb } from "./helpers.js";

after(closeDb);

const prev = (value: number) => ({ at: "2026-01-01T00:00:00.000Z", value });

describe("row_count_delta", () => {
  it("records a baseline on the first run, then flags a drop past the threshold", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.orders (id int)`);
    await db.query(`insert into ${s}.orders select generate_series(1, 100)`);
    const check: Check = { type: "row_count_delta", name: "orders rows", severity: "fail", table: `${s}.orders`, maxDeltaPct: 20, estimate: false };

    const first = await runCheck(db, check);
    assert.equal(first.status, "pass");
    assert.equal(first.value, 100);
    assert.equal(first.previous, null);
    assert.match(first.observed, /baseline recorded/);

    await db.query(`delete from ${s}.orders where id > 60`);
    const dropped = await runCheck(db, check, prev(100));
    assert.equal(dropped.status, "fail");
    assert.equal(dropped.value, 60);
    assert.equal(dropped.previous, 100);
    assert.equal(dropped.observed, "60 rows · -40 rows (-40.0%) vs 100 last run");
    assert.equal(dropped.threshold, "±20%");

    const steady = await runCheck(db, check, prev(65));
    assert.equal(steady.status, "pass");
  });

  it("supports an absolute row threshold and the warn severity", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.t (id int)`);
    await db.query(`insert into ${s}.t select generate_series(1, 10)`);
    const check: Check = { type: "row_count_delta", name: "t", severity: "warn", table: `${s}.t`, maxDelta: 5, estimate: false };
    const result = await runCheck(db, check, prev(20));
    assert.equal(result.status, "warn");
    assert.equal(result.threshold, "±5 rows");
    assert.equal((await runCheck(db, check, prev(14))).status, "pass");
  });

  it("treats growth from an empty baseline as a breach", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.t (id int)`);
    await db.query(`insert into ${s}.t values (1), (2), (3)`);
    const result = await runCheck(db, { type: "row_count_delta", name: "t", severity: "fail", table: `${s}.t`, maxDeltaPct: 100, estimate: false }, prev(0));
    assert.equal(result.status, "fail");
    assert.equal(result.observed, "3 rows · +3 rows (from 0) vs 0 last run");
  });

  it("estimate: falls back to count(*) before analyze, then reads planner statistics", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.big (id int)`);
    await db.query(`insert into ${s}.big select generate_series(1, 50)`);
    const check: Check = { type: "row_count_delta", name: "big", severity: "fail", table: `${s}.big`, maxDeltaPct: 10, estimate: true };
    assert.equal((await runCheck(db, check)).value, 50);
    await db.query(`analyze ${s}.big`);
    await db.query(`insert into ${s}.big select generate_series(51, 60)`);
    assert.equal((await runCheck(db, check)).value, 50, "statistics are stale until the next analyze, which is the point of estimate mode");
  });

  it("turns a missing table into an error result instead of crashing", async () => {
    const db = await testDb();
    const s = await freshSchema();
    const result = await runCheck(db, { type: "row_count_delta", name: "nope", severity: "fail", table: `${s}.nope`, maxDeltaPct: 10, estimate: false });
    assert.equal(result.status, "error");
    assert.equal(result.value, null);
    assert.match(result.observed, /does not exist/);
  });
});

describe("duplicates", () => {
  async function seedUsers(): Promise<{ db: Awaited<ReturnType<typeof testDb>>; table: string }> {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.users (id int, email text)`);
    await db.query(`insert into ${s}.users values (1, 'a@x.io'), (2, 'a@x.io'), (3, 'a@x.io'), (4, 'b@x.io'), (5, 'b@x.io'), (6, 'c@x.io'), (7, null), (8, null)`);
    return { db, table: `${s}.users` };
  }

  it("counts duplicate groups and extra rows, with a sample of the worst offenders", async () => {
    const { db, table } = await seedUsers();
    const result = await runCheck(db, { type: "duplicates", name: "emails", severity: "fail", table, columns: ["email"], max: 0 });
    assert.equal(result.status, "fail");
    assert.equal(result.value, 2);
    assert.equal(result.observed, "2 duplicate groups (3 extra rows)");
    assert.equal(result.threshold, "max 0 groups");
    assert.deepEqual(result.details, ['email = "a@x.io" × 3 rows', 'email = "b@x.io" × 2 rows']);
  });

  it("ignores NULLs and honours where and max", async () => {
    const { db, table } = await seedUsers();
    const result = await runCheck(db, { type: "duplicates", name: "emails", severity: "fail", table, columns: ["email"], where: "email <> 'a@x.io'", max: 1 });
    assert.equal(result.status, "pass");
    assert.equal(result.value, 1);
    assert.equal(result.threshold, "max 1 group");
  });

  it("handles multi-column keys and reports a clean pass", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.t (a int, b int)`);
    await db.query(`insert into ${s}.t values (1, 1), (1, 1), (1, 2)`);
    const result = await runCheck(db, { type: "duplicates", name: "ab", severity: "fail", table: `${s}.t`, columns: ["a", "b"], max: 0 });
    assert.equal(result.value, 1);
    assert.deepEqual(result.details, ["a = 1, b = 1 × 2 rows"]);
    await db.query(`delete from ${s}.t where b = 1`);
    const clean = await runCheck(db, { type: "duplicates", name: "ab", severity: "fail", table: `${s}.t`, columns: ["a", "b"], max: 0 });
    assert.equal(clean.status, "pass");
    assert.equal(clean.observed, "no duplicates");
    assert.deepEqual(clean.details, []);
  });
});

describe("orphans", () => {
  it("finds child rows whose parent is missing and passes once they are gone", async () => {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.users (id int primary key)`);
    await db.query(`create table ${s}.orders (id int, user_id int)`);
    await db.query(`insert into ${s}.users values (1), (2)`);
    await db.query(`insert into ${s}.orders values (1, 1), (2, 2), (3, 9), (4, 9), (5, null)`);
    const check: Check = { type: "orphans", name: "owners", severity: "fail", table: `${s}.orders`, column: "user_id", refTable: `${s}.users`, refColumn: "id", max: 0 };
    const result = await runCheck(db, check);
    assert.equal(result.status, "fail");
    assert.equal(result.value, 2);
    assert.equal(result.observed, `2 rows point to a missing ${s}.users.id`);
    assert.deepEqual(result.details, ["sample user_id values: 9"]);
    await db.query(`delete from ${s}.orders where user_id = 9`);
    const clean = await runCheck(db, check);
    assert.equal(clean.status, "pass");
    assert.equal(clean.observed, "no orphans");
  });
});

describe("null_rate", () => {
  async function seedPhones(): Promise<{ db: Awaited<ReturnType<typeof testDb>>; table: string }> {
    const db = await testDb();
    const s = await freshSchema();
    await db.query(`create table ${s}.users (id int, phone text)`);
    await db.query(`insert into ${s}.users select g, case when g <= 3 then null else 'p' end from generate_series(1, 10) g`);
    return { db, table: `${s}.users` };
  }

  it("measures the null percentage against an absolute ceiling", async () => {
    const { db, table } = await seedPhones();
    const result = await runCheck(db, { type: "null_rate", name: "phones", severity: "fail", table, column: "phone", maxPct: 25 });
    assert.equal(result.status, "fail");
    assert.equal(result.value, 30);
    assert.equal(result.observed, "30.0% null (3 of 10) · baseline recorded");
    assert.equal(result.threshold, "max 25.0%");
    assert.equal((await runCheck(db, { type: "null_rate", name: "phones", severity: "fail", table, column: "phone", maxPct: 30 })).status, "pass");
  });

  it("flags a jump since the last run", async () => {
    const { db, table } = await seedPhones();
    const check: Check = { type: "null_rate", name: "phones", severity: "fail", table, column: "phone", maxIncreasePct: 5 };
    const jumped = await runCheck(db, check, prev(10));
    assert.equal(jumped.status, "fail");
    assert.equal(jumped.observed, "30.0% null (3 of 10) · +20.0 pts vs 10.0% last run");
    assert.equal(jumped.threshold, "max +5 pts per run");
    assert.equal((await runCheck(db, check, prev(28))).status, "pass");
  });

  it("applies where and reports 0% on an empty selection", async () => {
    const { db, table } = await seedPhones();
    const result = await runCheck(db, { type: "null_rate", name: "phones", severity: "fail", table, column: "phone", where: "id > 100", maxPct: 0 });
    assert.equal(result.status, "pass");
    assert.equal(result.value, 0);
    assert.equal(result.observed, "0.0% null (0 of 0) · baseline recorded");
  });
});

describe("sql", () => {
  it("keeps a number inside min and max", async () => {
    const db = await testDb();
    const over = await runCheck(db, { type: "sql", name: "answer", severity: "fail", query: "select 42", min: 0, max: 10 });
    assert.equal(over.status, "fail");
    assert.equal(over.value, 42);
    assert.equal(over.threshold, "min 0, max 10");
    assert.equal((await runCheck(db, { type: "sql", name: "answer", severity: "fail", query: "select 42", max: 50 })).status, "pass");
    assert.equal((await runCheck(db, { type: "sql", name: "answer", severity: "fail", query: "select 42", min: 43 })).status, "fail");
  });

  it("shows the previous value and reads numeric strings", async () => {
    const db = await testDb();
    const result = await runCheck(db, { type: "sql", name: "sum", severity: "fail", query: "select sum(x) from (values (1.5), (2)) v(x)", max: 10 }, prev(40));
    assert.equal(result.value, 3.5);
    assert.equal(result.observed, "3.5 · 40 last run");
  });

  it("errors when the query returns no rows or a non-number", async () => {
    const db = await testDb();
    const empty = await runCheck(db, { type: "sql", name: "empty", severity: "fail", query: "select 1 where false", max: 1 });
    assert.equal(empty.status, "error");
    assert.match(empty.observed, /no rows/);
    const text = await runCheck(db, { type: "sql", name: "text", severity: "fail", query: "select 'abc'", max: 1 });
    assert.equal(text.status, "error");
    assert.match(text.observed, /not a number/);
  });
});
