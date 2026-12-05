import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { ParseOptions } from "../src/config.js";
import { errorMessage, parseConfig } from "../src/config.js";

const base: ParseOptions = { baseDir: "/cfg", env: { DATABASE_URL: "postgres://u:p@h/db" } };
const parse = (yaml: string, opts: Partial<ParseOptions> = {}) => parseConfig(yaml, { ...base, ...opts });
const fails = (yaml: string, message: RegExp, opts: Partial<ParseOptions> = {}) => assert.throws(() => parse(yaml, opts), { name: "ConfigError", message });

const FULL = `
dsn: $DATABASE_URL
timeout_ms: 5000
state:
  json: state/last.json
report: out/report.md
webhook:
  url: https://hooks.example/abc
checks:
  - type: row_count_delta
    table: public.orders
    max_delta_pct: 20
  - type: duplicates
    table: users
    columns: email
  - type: orphans
    table: orders
    column: user_id
    references: users(id)
  - type: null_rate
    table: users
    column: phone
    max_pct: 30
    max_increase_pct: 5
    severity: warn
  - type: sql
    name: unshipped
    query: select count(*) from orders where shipped_at is null
    max: 0
`;

describe("parseConfig", () => {
  it("parses every check type and fills in the defaults", () => {
    const config = parse(FULL);
    assert.equal(config.dsn, "postgres://u:p@h/db");
    assert.equal(config.timeoutMs, 5000);
    assert.deepEqual(config.state, { kind: "json", path: resolve("/cfg", "state/last.json") });
    assert.equal(config.report, resolve("/cfg", "out/report.md"));
    assert.deepEqual(config.webhook, { url: "https://hooks.example/abc", preset: "json", on: "failure" });
    assert.deepEqual(config.checks.map((c) => c.name), ["public.orders rows", "users duplicates on email", "orders.user_id orphans", "users.phone null rate", "unshipped"]);
    assert.deepEqual(config.checks.map((c) => c.severity), ["fail", "fail", "fail", "warn", "fail"]);
    assert.deepEqual(config.checks[1], { type: "duplicates", name: "users duplicates on email", severity: "fail", table: "users", columns: ["email"], where: undefined, max: 0 });
    assert.deepEqual(config.checks[2], { type: "orphans", name: "orders.user_id orphans", severity: "fail", table: "orders", column: "user_id", refTable: "users", refColumn: "id", max: 0 });
  });

  it("defaults state to a json file next to the config and the timeout to 30 s", () => {
    const config = parse("checks:\n  - type: sql\n    name: x\n    query: select 1\n    max: 1\n");
    assert.deepEqual(config.state, { kind: "json", path: resolve("/cfg", ".pg-sentinel-state.json") });
    assert.equal(config.timeoutMs, 30_000);
    assert.equal(config.report, undefined);
    assert.equal(config.webhook, undefined);
  });

  it("accepts a state table and rejects both at once", () => {
    const yaml = (state: string) => `state:\n${state}checks:\n  - type: sql\n    name: x\n    query: select 1\n    max: 1\n`;
    assert.deepEqual(parse(yaml("  table: ops.sentinel\n")).state, { kind: "table", table: "ops.sentinel" });
    fails(yaml("  table: a\n  json: b\n"), /either json or table/);
    fails(yaml("  other: a\n"), /unknown key "other"/);
  });

  it("resolves the dsn from the flag, then the file, then DATABASE_URL", () => {
    const check = "checks:\n  - type: sql\n    name: x\n    query: select 1\n    max: 1\n";
    assert.equal(parse(check).dsn, "postgres://u:p@h/db");
    assert.equal(parse(`dsn: postgres://literal/db\n${check}`).dsn, "postgres://literal/db");
    assert.equal(parse(`dsn: postgres://literal/db\n${check}`, { dsn: "postgres://flag/db" }).dsn, "postgres://flag/db");
    assert.equal(parse(`dsn: \${OTHER}\n${check}`, { env: { OTHER: "postgres://other/db" } }).dsn, "postgres://other/db");
    fails(`dsn: $MISSING\n${check}`, /environment variable MISSING is not set/);
    fails(check, /no connection string/, { env: {} });
  });

  it("names the path of a bad key or value", () => {
    fails("checks:\n  - type: row_count_delta\n    table: t\n    max_delta_pc: 5\n", /checks\[0\]: unknown key "max_delta_pc"/);
    fails("checks:\n  - type: row_count_delta\n    table: t\n", /checks\[0\]: set max_delta_pct and\/or max_delta/);
    fails("checks:\n  - type: null_rate\n    table: t\n    column: c\n", /set max_pct and\/or max_increase_pct/);
    fails("checks:\n  - type: null_rate\n    table: t\n    column: c\n    max_pct: 150\n", /max_pct: must be at most 100/);
    fails("checks:\n  - type: sql\n    query: select 1\n    max: 1\n", /sql checks need a name/);
    fails("checks:\n  - type: sql\n    name: x\n    query: select 1\n    min: 5\n    max: 1\n", /min is greater than max/);
    fails("checks:\n  - type: duplicates\n    table: t\n    columns: []\n", /columns: expected a list of names/);
    fails("checks:\n  - type: teleport\n    table: t\n", /checks\[0\]\.type: expected one of/);
    fails("checks: []\n", /non-empty list of checks/);
    fails("nonsense: [\n", /invalid YAML/);
    fails("- a\n", /config: expected a mapping/);
  });

  it("parses references in string and object form", () => {
    const orphan = (references: string) => `checks:\n  - type: orphans\n    table: orders\n    column: user_id\n    references: ${references}\n`;
    const reference = (references: string): [string, string] => {
      const check = parse(orphan(references)).checks[0];
      assert.ok(check && check.type === "orphans");
      return [check.refTable, check.refColumn];
    };
    assert.deepEqual(reference("public.users ( id )"), ["public.users", "id"]);
    assert.deepEqual(reference("{ table: users, column: id }"), ["users", "id"]);
    fails(orphan("users.id"), /expected "table\(column\)"/);
  });

  it("rejects two checks with the same name", () => {
    fails("checks:\n  - type: duplicates\n    table: t\n    columns: [a]\n  - type: duplicates\n    table: t\n    columns: [a]\n", /two checks are named "t duplicates on a"/);
  });

  it("validates the webhook block", () => {
    const yaml = (webhook: string) => `webhook:\n${webhook}checks:\n  - type: sql\n    name: x\n    query: select 1\n    max: 1\n`;
    assert.deepEqual(parse(yaml("  url: $HOOK\n  preset: slack\n  on: always\n"), { env: { HOOK: "https://h", DATABASE_URL: "postgres://u:p@h/db" } }).webhook, { url: "https://h", preset: "slack", on: "always" });
    fails(yaml("  url: https://h\n  preset: teams\n"), /webhook\.preset: expected one of json, slack, google-chat/);
    fails(yaml("  preset: slack\n"), /webhook\.url: expected a non-empty string/);
  });
});

describe("errorMessage", () => {
  it("never comes back empty, even for the AggregateError Node raises when localhost refuses the connection", () => {
    assert.equal(errorMessage(new Error("boom")), "boom");
    assert.equal(errorMessage("plain"), "plain");
    const refused = new AggregateError([new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")], "");
    assert.equal(errorMessage(refused), "connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432");
    assert.equal(errorMessage(Object.assign(new Error(""), { code: "ETIMEDOUT" })), "ETIMEDOUT");
  });
});
