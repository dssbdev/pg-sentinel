import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import { DEFAULT_TIMEOUT_MS } from "./db.js";

export type Severity = "fail" | "warn";
export type CheckType = "row_count_delta" | "duplicates" | "orphans" | "null_rate" | "sql";

interface CheckBase {
  name: string;
  /** "warn" shows up in the report but never fails the run. */
  severity: Severity;
}
export interface RowCountDeltaCheck extends CheckBase {
  type: "row_count_delta";
  table: string;
  maxDeltaPct?: number;
  maxDelta?: number;
  /** Read pg_class statistics instead of counting; instant on huge tables. */
  estimate: boolean;
}
export interface DuplicatesCheck extends CheckBase {
  type: "duplicates";
  table: string;
  columns: string[];
  where?: string;
  max: number;
}
export interface OrphansCheck extends CheckBase {
  type: "orphans";
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  max: number;
}
export interface NullRateCheck extends CheckBase {
  type: "null_rate";
  table: string;
  column: string;
  where?: string;
  maxPct?: number;
  maxIncreasePct?: number;
}
export interface SqlCheck extends CheckBase {
  type: "sql";
  query: string;
  min?: number;
  max?: number;
}
export type Check = RowCountDeltaCheck | DuplicatesCheck | OrphansCheck | NullRateCheck | SqlCheck;

export type StateConfig = { kind: "json"; path: string } | { kind: "table"; table: string };
export type WebhookPreset = "json" | "slack" | "google-chat";
export interface WebhookConfig {
  url: string;
  preset: WebhookPreset;
  on: "failure" | "always";
}

export interface Config {
  dsn: string;
  timeoutMs: number;
  state: StateConfig;
  report?: string;
  webhook?: WebhookConfig;
  checks: Check[];
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  // Node reports a refused connection to a host with several addresses (localhost: ::1 and 127.0.0.1)
  // as an AggregateError with an empty message; the reasons are in .errors.
  if (err instanceof AggregateError && err.errors.length > 0) return [...new Set(err.errors.map(errorMessage))].join("; ");
  return (err as NodeJS.ErrnoException).code ?? err.name;
}

export interface ParseOptions {
  /** Directory that relative paths in the file (state, report) resolve against. */
  baseDir: string;
  /** Overrides the file's dsn (the --dsn flag). */
  dsn?: string;
  env?: NodeJS.ProcessEnv;
}

export async function loadConfig(path: string, overrides: { dsn?: string } = {}): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new ConfigError(`cannot read config file ${path} (run "pg-sentinel init" to create one)`);
  }
  return parseConfig(text, { baseDir: dirname(resolve(path)), ...overrides });
}

export function parseConfig(text: string, opts: ParseOptions): Config {
  const env = opts.env ?? process.env;
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    throw new ConfigError(`invalid YAML: ${errorMessage(err)}`);
  }
  const root = mapping(raw, "config");
  onlyKeys(root, ["dsn", "timeout_ms", "state", "report", "webhook", "checks"], "config");

  const dsnSource = opts.dsn ?? optString(root, "dsn", "config") ?? env.DATABASE_URL;
  if (!dsnSource) throw new ConfigError("no connection string: set dsn in the config, pass --dsn, or export DATABASE_URL");
  const dsn = resolveEnv(dsnSource, env, "dsn");

  const timeoutMs = optNumber(root, "timeout_ms", "config", { min: 0 }) ?? DEFAULT_TIMEOUT_MS;
  const state = parseState(root.state, opts.baseDir);
  const reportPath = optString(root, "report", "config");
  const report = reportPath ? resolve(opts.baseDir, reportPath) : undefined;
  const webhook = root.webhook === undefined || root.webhook === null ? undefined : parseWebhook(root.webhook, env);

  if (!Array.isArray(root.checks) || root.checks.length === 0) throw new ConfigError("config.checks: expected a non-empty list of checks");
  const checks = root.checks.map((item, i) => parseCheck(item, `checks[${i}]`));
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.name)) throw new ConfigError(`two checks are named "${check.name}"; give one of them an explicit name`);
    seen.add(check.name);
  }
  return { dsn, timeoutMs, state, report, webhook, checks };
}

function parseState(value: unknown, baseDir: string): StateConfig {
  if (value === undefined || value === null) return { kind: "json", path: resolve(baseDir, ".pg-sentinel-state.json") };
  const o = mapping(value, "state");
  onlyKeys(o, ["json", "table"], "state");
  const json = optString(o, "json", "state");
  const table = optString(o, "table", "state");
  if (json && table) throw new ConfigError("state: use either json or table, not both");
  if (table) return { kind: "table", table };
  if (json) return { kind: "json", path: resolve(baseDir, json) };
  throw new ConfigError("state: expected json: <file> or table: <table name>");
}

function parseWebhook(value: unknown, env: NodeJS.ProcessEnv): WebhookConfig {
  const o = mapping(value, "webhook");
  onlyKeys(o, ["url", "preset", "on"], "webhook");
  const url = resolveEnv(string(o, "url", "webhook"), env, "webhook.url");
  const preset = oneOf(o, "preset", "webhook", ["json", "slack", "google-chat"] as const, "json");
  const on = oneOf(o, "on", "webhook", ["failure", "always"] as const, "failure");
  return { url, preset, on };
}

function parseCheck(value: unknown, path: string): Check {
  const o = mapping(value, path);
  const type = oneOf(o, "type", path, ["row_count_delta", "duplicates", "orphans", "null_rate", "sql"] as const);
  const severity = oneOf(o, "severity", path, ["fail", "warn"] as const, "fail");
  const name = optString(o, "name", path);
  switch (type) {
    case "row_count_delta": {
      onlyKeys(o, ["type", "name", "severity", "table", "max_delta_pct", "max_delta", "estimate"], path);
      const table = string(o, "table", path);
      const maxDeltaPct = optNumber(o, "max_delta_pct", path, { min: 0 });
      const maxDelta = optNumber(o, "max_delta", path, { min: 0 });
      if (maxDeltaPct === undefined && maxDelta === undefined) throw new ConfigError(`${path}: set max_delta_pct and/or max_delta`);
      return { type, name: name ?? `${table} rows`, severity, table, maxDeltaPct, maxDelta, estimate: optBoolean(o, "estimate", path) ?? false };
    }
    case "duplicates": {
      onlyKeys(o, ["type", "name", "severity", "table", "columns", "where", "max"], path);
      const table = string(o, "table", path);
      const columns = stringList(o, "columns", path);
      return { type, name: name ?? `${table} duplicates on ${columns.join(", ")}`, severity, table, columns, where: optString(o, "where", path), max: optNumber(o, "max", path, { min: 0 }) ?? 0 };
    }
    case "orphans": {
      onlyKeys(o, ["type", "name", "severity", "table", "column", "references", "max"], path);
      const table = string(o, "table", path);
      const column = string(o, "column", path);
      const [refTable, refColumn] = parseReference(o.references, `${path}.references`);
      return { type, name: name ?? `${table}.${column} orphans`, severity, table, column, refTable, refColumn, max: optNumber(o, "max", path, { min: 0 }) ?? 0 };
    }
    case "null_rate": {
      onlyKeys(o, ["type", "name", "severity", "table", "column", "where", "max_pct", "max_increase_pct"], path);
      const table = string(o, "table", path);
      const column = string(o, "column", path);
      const maxPct = optNumber(o, "max_pct", path, { min: 0, max: 100 });
      const maxIncreasePct = optNumber(o, "max_increase_pct", path, { min: 0, max: 100 });
      if (maxPct === undefined && maxIncreasePct === undefined) throw new ConfigError(`${path}: set max_pct and/or max_increase_pct`);
      return { type, name: name ?? `${table}.${column} null rate`, severity, table, column, where: optString(o, "where", path), maxPct, maxIncreasePct };
    }
    case "sql": {
      onlyKeys(o, ["type", "name", "severity", "query", "min", "max"], path);
      if (!name) throw new ConfigError(`${path}: sql checks need a name`);
      const min = optNumber(o, "min", path);
      const max = optNumber(o, "max", path);
      if (min === undefined && max === undefined) throw new ConfigError(`${path}: set min and/or max`);
      if (min !== undefined && max !== undefined && min > max) throw new ConfigError(`${path}: min is greater than max`);
      return { type, name, severity, query: string(o, "query", path), min, max };
    }
  }
}

/** Accepts "users(id)", "public.users(id)" or { table: users, column: id }. */
function parseReference(value: unknown, path: string): [string, string] {
  if (typeof value === "string") {
    const m = value.match(/^\s*([^\s()]+)\s*\(\s*([^\s()]+)\s*\)\s*$/);
    if (m) return [m[1]!, m[2]!];
  } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const o = value as Mapping;
    onlyKeys(o, ["table", "column"], path);
    return [string(o, "table", path), string(o, "column", path)];
  }
  throw new ConfigError(`${path}: expected "table(column)", for example public.users(id)`);
}

/** Values written as $NAME or ${NAME} are read from the environment; anything else is literal. */
export function resolveEnv(value: string, env: NodeJS.ProcessEnv, path: string): string {
  const m = value.trim().match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  if (!m) return value;
  const found = env[m[1]!];
  if (!found) throw new ConfigError(`${path}: environment variable ${m[1]} is not set`);
  return found;
}

type Mapping = Record<string, unknown>;

function mapping(value: unknown, path: string): Mapping {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${path}: expected a mapping of keys to values`);
  return value as Mapping;
}

function onlyKeys(o: Mapping, allowed: string[], path: string): void {
  for (const key of Object.keys(o)) if (!allowed.includes(key)) throw new ConfigError(`${path}: unknown key "${key}" (allowed: ${allowed.join(", ")})`);
}

function string(o: Mapping, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`${path}.${key}: expected a non-empty string`);
  return v.trim();
}

function optString(o: Mapping, key: string, path: string): string | undefined {
  return o[key] === undefined || o[key] === null ? undefined : string(o, key, path);
}

function optNumber(o: Mapping, key: string, path: string, range: { min?: number; max?: number } = {}): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ConfigError(`${path}.${key}: expected a number`);
  if (range.min !== undefined && v < range.min) throw new ConfigError(`${path}.${key}: must be at least ${range.min}`);
  if (range.max !== undefined && v > range.max) throw new ConfigError(`${path}.${key}: must be at most ${range.max}`);
  return v;
}

function optBoolean(o: Mapping, key: string, path: string): boolean | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new ConfigError(`${path}.${key}: expected true or false`);
  return v;
}

function stringList(o: Mapping, key: string, path: string): string[] {
  const v = o[key];
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === "string" && x.trim() !== "")) throw new ConfigError(`${path}.${key}: expected a list of names`);
  return list.map((x) => (x as string).trim());
}

function oneOf<T extends string>(o: Mapping, key: string, path: string, allowed: readonly T[], fallback?: T): T {
  const v = o[key];
  if ((v === undefined || v === null) && fallback !== undefined) return fallback;
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  throw new ConfigError(`${path}.${key}: expected one of ${allowed.join(", ")}`);
}
