import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { StateConfig } from "./config.js";
import type { Db } from "./db.js";
import { qualify, toNum } from "./db.js";

/** What a check saw last time: when, and the one number it produced. */
export interface Observation {
  at: string;
  value: number;
}
export type Observations = Record<string, Observation>;

export interface StateStore {
  load(): Promise<Observations>;
  /** Merges: checks missing from `next` keep their previous observation. */
  save(next: Observations): Promise<void>;
  describe(): string;
}

export function openStore(config: StateConfig, db: Db): StateStore {
  return config.kind === "table" ? tableStore(db, config.table) : jsonStore(config.path);
}

/** A small JSON file next to the config. Needs nothing from the database, so it works with a read-only role. */
export function jsonStore(path: string): StateStore {
  const load = async (): Promise<Observations> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`state file ${path} is not valid JSON; fix it or delete it to start from fresh baselines`);
    }
    const checks = (parsed as { checks?: unknown } | null)?.checks;
    if (typeof checks !== "object" || checks === null || Array.isArray(checks)) throw new Error(`state file ${path} has an unexpected shape; delete it to start from fresh baselines`);
    const out: Observations = {};
    for (const [name, entry] of Object.entries(checks as Record<string, unknown>)) {
      const o = entry as { at?: unknown; value?: unknown } | null;
      if (typeof o?.at === "string" && typeof o.value === "number") out[name] = { at: o.at, value: o.value };
    }
    return out;
  };
  return {
    load,
    async save(next) {
      const merged = { ...(await load()), ...next };
      await mkdir(dirname(path), { recursive: true });
      // Write a temp file and rename it over the old one: a crash mid-write never leaves a half file.
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ version: 1, checks: merged }, null, 2)}\n`);
      await rename(tmp, path);
    },
    describe: () => `json file ${path}`,
  };
}

/** A three-column table in the monitored database itself; created on the first save, so a dry run writes nothing. */
export function tableStore(db: Db, table: string): StateStore {
  const t = qualify(table);
  return {
    async load() {
      const [found] = await db.query<{ present: unknown }>("select to_regclass($1) is not null as present", [t]);
      if (found?.present !== true) return {};
      const rows = await db.query<{ check_name: string; observed_at: unknown; value: unknown }>(`select check_name, observed_at, value from ${t}`);
      return Object.fromEntries(rows.map((r) => [r.check_name, { at: toIso(r.observed_at), value: toNum(r.value, `${table}.value`) }]));
    },
    async save(next) {
      await db.query(`create table if not exists ${t} (check_name text primary key, observed_at timestamptz not null, value double precision not null)`);
      for (const [name, o] of Object.entries(next)) {
        await db.query(`insert into ${t} (check_name, observed_at, value) values ($1, $2, $3) on conflict (check_name) do update set observed_at = excluded.observed_at, value = excluded.value`, [name, o.at, o.value]);
      }
    },
    describe: () => `table ${table}`,
  };
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}
