import type { Check, CheckType, DuplicatesCheck, NullRateCheck, OrphansCheck, RowCountDeltaCheck, SqlCheck } from "./config.js";
import { errorMessage } from "./config.js";
import type { Db } from "./db.js";
import { identKey, qualify, quoteIdent, toNum } from "./db.js";
import type { Observation } from "./state.js";

export type Status = "pass" | "warn" | "fail" | "error";

export interface CheckResult {
  name: string;
  type: CheckType;
  status: Status;
  /** The one number this check produced; it becomes "previous" on the next run. */
  value: number | null;
  previous: number | null;
  /** One line a human reads in the report, e.g. "12,340 rows · -31.2% vs 17,930 last run". */
  observed: string;
  threshold: string;
  /** Extra lines: sample duplicate groups, sample orphan keys. */
  details: string[];
  durationMs: number;
}

interface Outcome {
  value: number;
  observed: string;
  threshold: string;
  breached: boolean;
  details?: string[];
}

const SAMPLE_ROWS = 5;

/** Runs one check in isolation: a thrown error becomes an "error" result, never a crash. */
export async function runCheck(db: Db, check: Check, previous?: Observation): Promise<CheckResult> {
  const started = performance.now();
  const base = { name: check.name, type: check.type, previous: previous?.value ?? null };
  try {
    const out = await evaluate(db, check, previous);
    const status: Status = !out.breached ? "pass" : check.severity === "warn" ? "warn" : "fail";
    return { ...base, status, value: out.value, observed: out.observed, threshold: out.threshold, details: out.details ?? [], durationMs: elapsed(started) };
  } catch (err) {
    return { ...base, status: "error", value: null, observed: `error: ${errorMessage(err)}`, threshold: "", details: [], durationMs: elapsed(started) };
  }
}

function evaluate(db: Db, check: Check, previous?: Observation): Promise<Outcome> {
  switch (check.type) {
    case "row_count_delta":
      return rowCountDelta(db, check, previous);
    case "duplicates":
      return duplicates(db, check);
    case "orphans":
      return orphans(db, check);
    case "null_rate":
      return nullRate(db, check, previous);
    case "sql":
      return sqlBounds(db, check, previous);
  }
}

/** How much did the table grow or shrink since the last run? The first run only records a baseline. */
async function rowCountDelta(db: Db, c: RowCountDeltaCheck, prev?: Observation): Promise<Outcome> {
  const table = qualify(c.table);
  const value = (c.estimate ? await estimateRows(db, table) : null) ?? (await countRows(db, table));
  const threshold = joinParts([c.maxDeltaPct !== undefined && `±${fmt(c.maxDeltaPct)}%`, c.maxDelta !== undefined && `±${fmt(c.maxDelta)} rows`], " or ");
  if (!prev) return { value, observed: `${fmt(value)} rows · baseline recorded`, threshold, breached: false };
  const delta = value - prev.value;
  const pct = prev.value === 0 ? (delta === 0 ? 0 : Infinity) : (Math.abs(delta) / prev.value) * 100;
  const breached = (c.maxDeltaPct !== undefined && pct > c.maxDeltaPct) || (c.maxDelta !== undefined && Math.abs(delta) > c.maxDelta);
  const relative = Number.isFinite(pct) ? `${sign(delta)}${fmtPct(pct)}` : "from 0";
  return { value, observed: `${fmt(value)} rows · ${sign(delta)}${fmt(Math.abs(delta))} rows (${relative}) vs ${fmt(prev.value)} last run`, threshold, breached };
}

async function countRows(db: Db, table: string): Promise<number> {
  const rows = await db.query<{ n: unknown }>(`select count(*) as n from ${table}`);
  return toNum(rows[0]?.n, "row count");
}

/** pg_class.reltuples is the planner's estimate: instant, but -1 until the table has been analyzed. */
async function estimateRows(db: Db, table: string): Promise<number | null> {
  const rows = await db.query<{ n: unknown }>("select reltuples as n from pg_class where oid = $1::regclass", [table]);
  const estimate = toNum(rows[0]?.n, "reltuples");
  return estimate < 0 ? null : Math.round(estimate);
}

/** Groups of rows sharing the same value(s) in the named columns. NULLs never count as equal. */
async function duplicates(db: Db, c: DuplicatesCheck): Promise<Outcome> {
  const cols = c.columns.map(quoteIdent).join(", ");
  const where = joinParts([...c.columns.map((col) => `${quoteIdent(col)} is not null`), c.where !== undefined && `(${c.where})`], " and ");
  const grouped = `select ${cols}, count(*) as n from ${qualify(c.table)} where ${where} group by ${cols} having count(*) > 1`;
  const totals = await db.query<{ groups: unknown; extra: unknown }>(`select count(*) as groups, coalesce(sum(n) - count(*), 0) as extra from (${grouped}) d`);
  const groups = toNum(totals[0]?.groups, "duplicate groups");
  const extra = toNum(totals[0]?.extra, "extra rows");
  const sample = groups > 0 ? await db.query(`${grouped} order by n desc limit ${SAMPLE_ROWS}`) : [];
  return {
    value: groups,
    observed: groups > 0 ? `${fmt(groups)} duplicate ${plural(groups, "group")} (${fmt(extra)} extra ${plural(extra, "row")})` : "no duplicates",
    threshold: `max ${fmt(c.max)} ${plural(c.max, "group")}`,
    breached: groups > c.max,
    details: sample.map((row) => `${c.columns.map((col) => `${col} = ${fmtValue(row[identKey(col)])}`).join(", ")} × ${fmt(toNum(row.n, "group size"))} rows`),
  };
}

/** Rows whose column points at a parent row that does not exist: a foreign key nobody enforces. */
async function orphans(db: Db, c: OrphansCheck): Promise<Outcome> {
  const col = quoteIdent(c.column);
  const refCol = quoteIdent(c.refColumn);
  const from = `from ${qualify(c.table)} as child left join ${qualify(c.refTable)} as parent on child.${col} = parent.${refCol} where child.${col} is not null and parent.${refCol} is null`;
  const rows = await db.query<{ n: unknown }>(`select count(*) as n ${from}`);
  const value = toNum(rows[0]?.n, "orphan count");
  const sample = value > 0 ? await db.query<{ k: unknown }>(`select distinct child.${col} as k ${from} limit ${SAMPLE_ROWS}`) : [];
  return {
    value,
    observed: value > 0 ? `${fmt(value)} ${plural(value, "row")} ${value === 1 ? "points" : "point"} to a missing ${c.refTable}.${c.refColumn}` : "no orphans",
    threshold: `max ${fmt(c.max)}`,
    breached: value > c.max,
    details: sample.length > 0 ? [`sample ${c.column} values: ${sample.map((r) => fmtValue(r.k)).join(", ")}`] : [],
  };
}

/** Share of NULLs in a column, as a percentage, with an optional "jumped since last run" threshold. */
async function nullRate(db: Db, c: NullRateCheck, prev?: Observation): Promise<Outcome> {
  const col = quoteIdent(c.column);
  const where = c.where !== undefined ? ` where (${c.where})` : "";
  const rows = await db.query<{ total: unknown; nulls: unknown }>(`select count(*) as total, count(*) filter (where ${col} is null) as nulls from ${qualify(c.table)}${where}`);
  const total = toNum(rows[0]?.total, "row count");
  const nulls = toNum(rows[0]?.nulls, "null count");
  const value = total === 0 ? 0 : (nulls / total) * 100;
  const increase = prev ? value - prev.value : null;
  const breached = (c.maxPct !== undefined && value > c.maxPct) || (c.maxIncreasePct !== undefined && increase !== null && increase > c.maxIncreasePct);
  const versus = prev && increase !== null ? `${sign(increase)}${Math.abs(increase).toFixed(1)} pts vs ${fmtPct(prev.value)} last run` : "baseline recorded";
  return {
    value,
    observed: `${fmtPct(value)} null (${fmt(nulls)} of ${fmt(total)}) · ${versus}`,
    threshold: joinParts([c.maxPct !== undefined && `max ${fmtPct(c.maxPct)}`, c.maxIncreasePct !== undefined && `max +${fmt(c.maxIncreasePct)} pts per run`], " or "),
    breached,
  };
}

/** Any query whose first column of the first row is a number, kept inside [min, max]. */
async function sqlBounds(db: Db, c: SqlCheck, prev?: Observation): Promise<Outcome> {
  const rows = await db.query(c.query);
  const first = rows[0];
  if (!first) throw new Error("query returned no rows");
  const key = Object.keys(first)[0];
  if (key === undefined) throw new Error("query returned no columns");
  const value = toNum(first[key], `first column (${key})`);
  return {
    value,
    observed: `${fmt(value)}${prev ? ` · ${fmt(prev.value)} last run` : ""}`,
    threshold: joinParts([c.min !== undefined && `min ${fmt(c.min)}`, c.max !== undefined && `max ${fmt(c.max)}`], ", "),
    breached: (c.min !== undefined && value < c.min) || (c.max !== undefined && value > c.max),
  };
}

export function fmt(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function fmtPct(n: number): string {
  return `${n.toFixed(1)}%`;
}

function sign(n: number): string {
  return n < 0 ? "-" : "+";
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}

function joinParts(parts: (string | false | undefined)[], separator: string): string {
  return parts.filter((p): p is string => typeof p === "string").join(separator);
}

function fmtValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) return value.toISOString();
  const text = typeof value === "string" || typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}
