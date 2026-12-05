import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { jsonStore, tableStore } from "../src/state.js";
import { closeDb, freshSchema, testDb } from "./helpers.js";

after(closeDb);

describe("jsonStore", () => {
  it("starts empty, creates the folder, merges on save and writes a versioned file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pgs-state-"));
    try {
      const path = join(dir, "nested", "state.json");
      const store = jsonStore(path);
      assert.deepEqual(await store.load(), {});
      await store.save({ a: { at: "2026-01-01T00:00:00.000Z", value: 1 } });
      await store.save({ b: { at: "2026-01-02T00:00:00.000Z", value: 2.5 } });
      assert.deepEqual(await store.load(), { a: { at: "2026-01-01T00:00:00.000Z", value: 1 }, b: { at: "2026-01-02T00:00:00.000Z", value: 2.5 } });
      const raw = JSON.parse(await readFile(path, "utf8")) as { version: number };
      assert.equal(raw.version, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a corrupt file instead of silently resetting the baselines, and skips malformed entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pgs-state-"));
    try {
      const path = join(dir, "state.json");
      await writeFile(path, "{ not json");
      await assert.rejects(jsonStore(path).load(), /not valid JSON/);
      await writeFile(path, '{"checks": []}');
      await assert.rejects(jsonStore(path).load(), /unexpected shape/);
      await writeFile(path, '{"checks": {"bad": {"at": 1, "value": "x"}, "good": {"at": "2026-01-01T00:00:00.000Z", "value": 2}}}');
      assert.deepEqual(await jsonStore(path).load(), { good: { at: "2026-01-01T00:00:00.000Z", value: 2 } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("tableStore", () => {
  it("loads empty without creating the table, creates it on the first save and upserts after that", async () => {
    const db = await testDb();
    const s = await freshSchema();
    const store = tableStore(db, `${s}.pg_sentinel_state`);
    assert.deepEqual(await store.load(), {});
    assert.deepEqual(await db.query(`select to_regclass('${s}.pg_sentinel_state') is not null as present`), [{ present: false }], "load alone must not write to the database");
    await store.save({ a: { at: "2026-01-01T00:00:00.000Z", value: 1.5 } });
    await store.save({ a: { at: "2026-02-01T00:00:00.000Z", value: 2 }, b: { at: "2026-02-01T00:00:00.000Z", value: 30 } });
    const loaded = await store.load();
    assert.deepEqual(loaded, { a: { at: "2026-02-01T00:00:00.000Z", value: 2 }, b: { at: "2026-02-01T00:00:00.000Z", value: 30 } });
    assert.equal(store.describe(), `table ${s}.pg_sentinel_state`);
  });
});
