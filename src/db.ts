import pg from "pg";

/** The only thing the checks know about a database: run SQL, get rows back, close. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Opens one plain connection (no pool: a cron run needs exactly one).
 * Every query runs inside its own short transaction with a transaction-local
 * statement_timeout, so a runaway count(*) can never hang a production server.
 * A local setting also survives transaction-mode poolers (PgBouncer, Supavisor),
 * where a session-level SET may land on a different backend than the query.
 */
export async function connect(dsn: string, opts: ConnectOptions = {}): Promise<Db> {
  const client = new pg.Client({ connectionString: dsn });
  // A connection that drops mid-run rejects the query in flight and every later one, so each check
  // reports an error and the run exits 2. Without a listener the same event would crash the process.
  client.on("error", () => undefined);
  await client.connect();
  const timeout = String(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      await client.query("begin");
      try {
        await client.query("select set_config('statement_timeout', $1, true)", [timeout]);
        const result = await client.query(sql, params);
        await client.query("commit");
        return result.rows as T[];
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      }
    },
    close: () => client.end(),
  };
}

const QUOTED = /^"(?:[^"]|"")+"$/;
const BARE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/**
 * Identifiers follow SQL rules exactly: a bare name folds to lowercase like Postgres
 * would, a name written with double quotes is used verbatim, anything else is quoted.
 */
export function quoteIdent(name: string): string {
  if (QUOTED.test(name)) return name;
  if (BARE.test(name)) return name.toLowerCase();
  return `"${name.replaceAll('"', '""')}"`;
}

/** The key a driver uses for this identifier in result rows. */
export function identKey(name: string): string {
  if (QUOTED.test(name)) return name.slice(1, -1).replaceAll('""', '"');
  return BARE.test(name) ? name.toLowerCase() : name;
}

/** "schema.table" or "table" (quoted parts allowed) to a correctly quoted reference. */
export function qualify(table: string): string {
  const parts = table.match(/"(?:[^"]|"")*"|[^.]+/g) ?? [table];
  return parts.map(quoteIdent).join(".");
}

/**
 * Drivers disagree on numbers: node-postgres returns bigint and numeric as strings,
 * PGlite returns numeric as a string and int8 as a number or BigInt depending on
 * the version. Everything the checks read goes through here.
 */
export function toNum(value: unknown, what = "value"): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  throw new Error(`${what} is not a number (got ${describeValue(value)})`);
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "nothing";
  return typeof value === "string" ? JSON.stringify(value) : `${typeof value} ${String(value)}`;
}

/** host/database for reports and chat messages, never the credentials. */
export function describeDsn(dsn: string): string {
  try {
    const url = new URL(dsn);
    const database = url.pathname.replace(/^\//, "");
    return `${url.hostname || "localhost"}${database ? `/${database}` : ""}`;
  } catch {
    return "database";
  }
}
