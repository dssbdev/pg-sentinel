import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunResult } from "../src/index.js";
import { renderMarkdown, summary, webhookPayload } from "../src/report.js";

function fakeRun(overrides: Partial<RunResult> = {}): RunResult {
  const checks: RunResult["checks"] = [
    { name: "orders rows", type: "row_count_delta", status: "fail", value: 60, previous: 100, observed: "60 rows · -40 rows (-40.0%) vs 100 last run", threshold: "±20%", details: [], durationMs: 3 },
    { name: "users duplicates on email", type: "duplicates", status: "pass", value: 0, previous: null, observed: "no duplicates", threshold: "max 0 groups", details: [], durationMs: 2 },
    { name: "weird | name", type: "sql", status: "warn", value: 5, previous: null, observed: "5", threshold: "max 1", details: ["line one", "line two"], durationMs: 1 },
  ];
  const run: RunResult = { ranAt: "2026-09-26T06:00:12.000Z", durationMs: 42, database: "db.example.com/app", status: "fail", exitCode: 1, counts: { pass: 1, warn: 1, fail: 1, error: 0 }, checks, markdown: "", ...overrides };
  run.markdown = renderMarkdown(run);
  return run;
}

describe("renderMarkdown", () => {
  it("has a headline, one table row per check and details for the checks that have them", () => {
    const md = fakeRun().markdown;
    assert.match(md, /^# pg-sentinel report\n\n\*\*FAIL\*\* · 1 failed, 1 warned, 1 passed of 3 checks · `db\.example\.com\/app` · 2026-09-26 06:00 UTC · 42 ms\n/);
    assert.ok(md.includes("| ❌ fail | orders rows | 60 rows · -40 rows (-40.0%) vs 100 last run | ±20% |"), md);
    assert.ok(md.includes("| ✅ pass | users duplicates on email | no duplicates | max 0 groups |"), md);
    assert.ok(md.includes("| ⚠️ warn | weird \\| name | 5 | max 1 |"), "pipes inside cells are escaped");
    assert.ok(md.includes("## Details\n\n### weird | name (warn)\n\n- line one\n- line two\n"), md);
  });
});

describe("summary", () => {
  it("lists only the non-zero buckets, failures first", () => {
    assert.equal(summary(fakeRun()), "1 failed, 1 warned, 1 passed of 3 checks");
    assert.equal(summary(fakeRun({ counts: { pass: 1, warn: 0, fail: 0, error: 0 }, checks: [fakeRun().checks[1]!] })), "1 passed of 1 check");
    assert.equal(summary(fakeRun({ counts: { pass: 0, warn: 0, fail: 0, error: 2 } })), "2 errored, 0 passed of 3 checks");
  });
});

describe("webhookPayload", () => {
  it("json carries the structured checks and the markdown", () => {
    const p = webhookPayload(fakeRun(), "json") as Record<string, unknown> & { checks: Record<string, unknown>[] };
    assert.equal(p.tool, "pg-sentinel");
    assert.equal(p.status, "fail");
    assert.equal(p.exit_code, 1);
    assert.equal(p.database, "db.example.com/app");
    assert.equal(p.checks.length, 3);
    assert.deepEqual(p.checks[0], { name: "orders rows", type: "row_count_delta", status: "fail", value: 60, previous: 100, observed: "60 rows · -40 rows (-40.0%) vs 100 last run", threshold: "±20%", details: [], duration_ms: 3 });
    assert.match(String(p.report_markdown), /^# pg-sentinel report/);
  });

  it("slack sends text plus header and section blocks, listing only the problems", () => {
    const p = webhookPayload(fakeRun(), "slack") as { text: string; blocks: { type: string; text: { type: string; text: string } }[] };
    assert.deepEqual(p.blocks.map((b) => b.type), ["header", "section"]);
    assert.equal(p.blocks[0]!.text.text, "pg-sentinel: FAIL · 1 failed, 1 warned, 1 passed of 3 checks");
    assert.equal(p.blocks[1]!.text.text, p.text);
    assert.match(p.text, /^\*pg-sentinel: FAIL\* · 1 failed, 1 warned, 1 passed of 3 checks · db\.example\.com\/app · 2026-09-26 06:00 UTC\n/);
    assert.ok(p.text.includes("❌ *orders rows* · 60 rows · -40 rows (-40.0%) vs 100 last run (threshold ±20%)"), p.text);
    assert.ok(p.text.includes("⚠️ *weird | name* · 5 (threshold max 1)\n    line one\n    line two"), p.text);
    assert.ok(!p.text.includes("users duplicates"), "passing checks stay out of the chat message");
  });

  it("google chat sends plain text only, and says so when everything passed", () => {
    const p = webhookPayload(fakeRun(), "google-chat") as { text: string };
    assert.deepEqual(Object.keys(p), ["text"]);
    assert.match(p.text, /^\*pg-sentinel: FAIL\*/);
    const clean = fakeRun({ status: "pass", exitCode: 0, counts: { pass: 1, warn: 0, fail: 0, error: 0 }, checks: [fakeRun().checks[1]!] });
    assert.equal((webhookPayload(clean, "google-chat") as { text: string }).text, "*pg-sentinel: PASS* · 1 passed of 1 check · db.example.com/app · 2026-09-26 06:00 UTC\n✅ every check passed");
  });

  it("truncates chat text that would exceed the platform limit", () => {
    const details = Array.from({ length: 400 }, (_, i) => `detail line number ${i} with some padding text`);
    const huge = fakeRun({ checks: [{ ...fakeRun().checks[0]!, details }] });
    const text = (webhookPayload(huge, "google-chat") as { text: string }).text;
    assert.ok(text.length <= 4000, String(text.length));
    assert.ok(text.endsWith("... (truncated)"));
  });
});
