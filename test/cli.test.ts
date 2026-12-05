import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { cli } from "./helpers.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

describe("cli", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pgs-cli-"));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it("prints version and help", async () => {
    assert.deepEqual(await cli(["--version"]), { code: 0, stdout: `${version}\n`, stderr: "" });
    const help = await cli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage\n {2}pg-sentinel \[config\.yml\]/);
    assert.match(help.stdout, /Exit codes/);
  });

  it("init writes a starter config that parses, and refuses to overwrite it", async () => {
    const first = await cli(["init"], dir);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /wrote .*sentinel\.yml/);
    const text = await readFile(join(dir, "sentinel.yml"), "utf8");
    assert.match(text, /- type: row_count_delta/);
    assert.match(text, /- type: sql/);
    const second = await cli(["init"], dir);
    assert.equal(second.code, 2);
    assert.match(second.stderr, /already exists/);
  });

  it("exits 2 with a clear message on a missing config, a bad flag or a config error", async () => {
    const missing = await cli(["nope.yml"], dir);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /cannot read config file nope\.yml/);

    const flag = await cli(["--bogus"], dir);
    assert.equal(flag.code, 2);
    assert.match(flag.stderr, /Unknown option/);

    await writeFile(join(dir, "bad.yml"), "dsn: postgres://u:p@h/db\nchecks:\n  - type: sql\n    query: select 1\n    max: 1\n");
    const bad = await cli(["bad.yml"], dir);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /checks\[0\]: sql checks need a name/);
  });

  it("exits 2 when the database cannot be reached", async () => {
    await writeFile(join(dir, "unreachable.yml"), "dsn: postgres://u:p@127.0.0.1:1/db\nchecks:\n  - type: sql\n    name: x\n    query: select 1\n    max: 1\n");
    const result = await cli(["unreachable.yml"], dir);
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /^pg-sentinel: .*ECONNREFUSED/);
  });
});
