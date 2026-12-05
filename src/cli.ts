#!/usr/bin/env node
import { access, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, loadConfig } from "./config.js";
import { run } from "./index.js";
import { summary, VERSION, webhookPayload } from "./report.js";

const HELP = `pg-sentinel ${VERSION} · data sanity checks for Postgres, built for cron

Usage
  pg-sentinel [config.yml] [options]   run the checks (default config: sentinel.yml)
  pg-sentinel init [path]              write a starter config showing every check type

Options
  --dsn <url>       connection string; overrides the config ($VAR reads an env var)
  --report <file>   also write the Markdown report to this file
  --dry-run         run the checks but save no state and send no webhook
  --json            print the full result as JSON instead of the report
  -v, --verbose     print the Markdown report even when everything passed
  -q, --quiet       print nothing when everything passed
  -h, --help        this text
  --version         version number

Exit codes
  0  every check passed (warnings allowed)
  1  at least one check failed
  2  something broke: bad config, unreachable database, a check whose SQL errored
`;

const STARTER = `# pg-sentinel configuration
# Connection string: a literal, or $NAME to read it from the environment.
# When omitted, DATABASE_URL is used.
dsn: $DATABASE_URL

# Per-statement timeout, so a slow count(*) can never hang the database.
timeout_ms: 30000

# Where "last run" numbers live. Pick one.
state:
  json: .pg-sentinel-state.json      # relative to this file
  # table: public.pg_sentinel_state  # or a small table in the same database (created on first run)

# Optional: write the Markdown report to this file on every run (or pass --report).
# report: pg-sentinel-report.md

# Optional: POST the result somewhere. preset = json | slack | google-chat
# webhook:
#   url: $SENTINEL_WEBHOOK_URL
#   preset: google-chat
#   on: failure                      # failure | always

checks:
  # The row count moved more than 20% (or more than 5,000 rows) since the last run.
  - type: row_count_delta
    table: public.orders
    max_delta_pct: 20
    # max_delta: 5000
    # estimate: true                 # read planner statistics instead of count(*) on huge tables

  # Two or more rows share the same value in these columns (NULLs are ignored).
  - type: duplicates
    table: public.users
    columns: [email]
    # where: deleted_at is null
    # max: 0

  # Rows whose user_id points at a user that does not exist: a foreign key nobody enforces.
  - type: orphans
    table: public.orders
    column: user_id
    references: public.users(id)

  # Share of NULLs in a column: an absolute ceiling and/or a jump since the last run.
  - type: null_rate
    table: public.users
    column: phone
    max_pct: 30
    max_increase_pct: 5

  # Any SQL that returns one number, kept inside min / max.
  - type: sql
    name: paid orders not shipped after 7 days
    query: select count(*) from public.orders where status = 'paid' and shipped_at is null and created_at < now() - interval '7 days'
    max: 0
    # severity: warn                 # show it in the report, but never fail the run
`;

const OPTIONS = {
  dsn: { type: "string" },
  report: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  verbose: { type: "boolean", short: "v" },
  quiet: { type: "boolean", short: "q" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (err) {
    console.error(`pg-sentinel: ${errorMessage(err)}\n`);
    process.stderr.write(HELP);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (positionals[0] === "init") return init(positionals[1] ?? "sentinel.yml");

  const config = await loadConfig(positionals[0] ?? "sentinel.yml", values.dsn !== undefined ? { dsn: values.dsn } : {});
  const result = await run(config, { dryRun: values["dry-run"] ?? false });

  const reportPath = values.report ?? config.report;
  if (reportPath !== undefined) await writeFile(reportPath, result.markdown);
  if (values.json) console.log(JSON.stringify(webhookPayload(result, "json"), null, 2));
  else if (result.status !== "pass" || values.verbose) process.stdout.write(result.markdown);
  else if (!values.quiet) console.log(`pg-sentinel: ${summary(result)} · ${result.database} · ${result.durationMs} ms`);
  if (result.webhook && !result.webhook.sent) console.error(`pg-sentinel: webhook not delivered: ${result.webhook.error}`);
  return result.exitCode;
}

async function init(path: string): Promise<number> {
  const target = resolve(path);
  if (await exists(target)) {
    console.error(`pg-sentinel: ${target} already exists, not overwriting`);
    return 2;
  }
  await writeFile(target, STARTER);
  console.log(`pg-sentinel: wrote ${target}`);
  console.log(`next: export DATABASE_URL (or edit dsn), adjust the checks, then run: pg-sentinel${path === "sentinel.yml" ? "" : ` ${path}`}`);
  return 0;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`pg-sentinel: ${errorMessage(err)}`);
    process.exitCode = 2;
  },
);
