# pg-sentinel

Data sanity checks for Postgres that run from cron and tell you when the data itself went wrong: a table lost a third of its rows overnight, an email column grew duplicates, orders point at users that no longer exist, a column is suddenly mostly NULL, or a number your own SQL returns drifted out of bounds.

One YAML file, one command, no daemon. The result is an exit code, a Markdown report and, if you want it, a message in Slack or Google Chat.

- Five check types: `row_count_delta`, `duplicates`, `orphans`, `null_rate`, `sql`
- Remembers the last run (a JSON file or a small table), so "since last run" checks work
- Exit codes for cron and CI, Markdown for people, JSON for machines
- Two runtime dependencies (`pg`, `yaml`), Node 20 or newer
- Tested against an in-process Postgres (PGlite), so the test suite needs no Docker

## 60-second example

```bash
npm install -g github:dssbdev/pg-sentinel   # installs from this repository and builds it
pg-sentinel init                            # writes sentinel.yml, every check type explained inline
export DATABASE_URL='postgres://user:pass@host:5432/db'
pg-sentinel                                 # first run: records baselines, prints one line
```

pg-sentinel is not on the npm registry yet, so the install comes straight from GitHub (git has to be on the PATH). To run it without installing: `npx github:dssbdev/pg-sentinel`.

Edit `sentinel.yml` so the tables and columns are yours, then run it again. While everything is fine you get one line:

```
pg-sentinel: 5 passed of 5 checks · host/db · 312 ms
```

When a check fails the exit code is 1 and the Markdown report goes to stdout, which is exactly what cron mails you:

```markdown
# pg-sentinel report

**FAIL** · 1 failed, 4 passed of 5 checks · `host/db` · 2026-09-26 06:00 UTC · 412 ms

| Status | Check | Observed | Threshold |
| --- | --- | --- | --- |
| ❌ fail | public.orders rows | 12,340 rows · -5,590 rows (-31.2%) vs 17,930 last run | ±20% |
| ✅ pass | public.users duplicates on email | no duplicates | max 0 groups |
| ✅ pass | public.orders.user_id orphans | no orphans | max 0 |
| ✅ pass | public.users.phone null rate | 12.4% null (2,101 of 16,940) · +0.3 pts vs 12.1% last run | max 30.0% or max +5 pts per run |
| ✅ pass | paid orders not shipped after 7 days | 0 · 0 last run | max 0 |
```

Schedule it and you are done:

```cron
*/30 * * * * cd /srv/app && DATABASE_URL='postgres://...' pg-sentinel --quiet
```

## The config file

`pg-sentinel init` writes this file. Everything except `checks` is optional.

```yaml
# Connection string: a literal, or $NAME to read it from the environment.
# When omitted, DATABASE_URL is used. --dsn on the command line wins over both.
dsn: $DATABASE_URL

# Per-statement timeout in milliseconds (default 30000), so a slow count(*) can never hang the database.
timeout_ms: 30000

# Where "last run" numbers live. Pick one. Default: a JSON file next to this config.
state:
  json: .pg-sentinel-state.json      # relative to this file
  # table: public.pg_sentinel_state  # or a small table in the same database, created on first run

# Write the Markdown report to this file on every run (or pass --report <file>).
# report: pg-sentinel-report.md

# POST the result somewhere. preset = json | slack | google-chat, on = failure | always
# webhook:
#   url: $SENTINEL_WEBHOOK_URL
#   preset: google-chat
#   on: failure

checks:
  - type: row_count_delta
    table: public.orders
    max_delta_pct: 20

  - type: duplicates
    table: public.users
    columns: [email]

  - type: orphans
    table: public.orders
    column: user_id
    references: public.users(id)

  - type: null_rate
    table: public.users
    column: phone
    max_pct: 30
    max_increase_pct: 5

  - type: sql
    name: paid orders not shipped after 7 days
    query: select count(*) from public.orders where status = 'paid' and shipped_at is null and created_at < now() - interval '7 days'
    max: 0
```

Every check accepts two more keys:

| Key | Meaning |
| --- | --- |
| `name` | How the check appears in reports and in the state. Defaults to something like `public.orders rows`. Required for `sql` checks, and must be unique. |
| `severity` | `fail` (default) or `warn`. A breached `warn` check shows up in the report but never fails the run, so the exit code stays 0. |

Table and column names follow SQL rules: a bare name is folded to lowercase like Postgres does, a name written with double quotes (`'"MixedCase"'` in YAML) is used verbatim. A schema prefix is optional: `orders` or `public.orders`.

Unknown keys and typos (`max_delta_pc`) are rejected with the path of the mistake, for example `checks[0]: unknown key "max_delta_pc"`.

## The five checks

### row_count_delta

How much did the row count move since the last run? The first run records a baseline and passes. Every run stores the new count, so an alert fires once per jump and the new count becomes the reference for the next run.

| Key | Meaning |
| --- | --- |
| `table` | Required. |
| `max_delta_pct` | Fail when the count moved more than this percentage, in either direction. |
| `max_delta` | Fail when the count moved more than this many rows. At least one of the two is required; both means either breach fails. |
| `estimate` | `true` reads `pg_class.reltuples` (the planner's statistics) instead of running `count(*)`. Instant on tables with hundreds of millions of rows, but only as fresh as the last ANALYZE. Falls back to a real count until the table has been analyzed once. |

Growth from an empty baseline counts as a breach of any percentage threshold.

### duplicates

Groups of rows sharing the same value in the named column(s). Rows with a NULL in any of the columns are ignored, because NULLs are not equal to each other. The report shows the number of duplicate groups, the number of extra rows (rows beyond the first in each group) and the five largest groups.

| Key | Meaning |
| --- | --- |
| `table` | Required. |
| `columns` | One column or a list, for compound keys: `columns: [tenant_id, email]`. |
| `where` | Raw SQL filter appended to the query, for example `deleted_at is null`. |
| `max` | Allowed number of duplicate groups. Default 0. |

### orphans

Rows whose column points at a parent row that does not exist. This is a foreign key that nobody enforces, which is common in imported data, on tables where the constraint was dropped for performance, and everywhere an application deletes parents with soft deletes on one side and hard deletes on the other. Rows with a NULL in the column are ignored. The report shows the count and up to five of the dangling values.

| Key | Meaning |
| --- | --- |
| `table` | The child table. Required. |
| `column` | The referencing column. Required. |
| `references` | `parent_table(column)`, for example `public.users(id)`. The object form `{ table: users, column: id }` also works. |
| `max` | Allowed number of orphan rows. Default 0. |

### null_rate

The share of NULLs in a column, as a percentage of the rows (optionally filtered).

| Key | Meaning |
| --- | --- |
| `table`, `column` | Required. |
| `where` | Raw SQL filter, for example `created_at > now() - interval '1 day'` to watch only fresh rows. |
| `max_pct` | Fail when the null percentage is above this ceiling. |
| `max_increase_pct` | Fail when the percentage rose by more than this many points since the last run. That is the "spike" detector: a form field that broke yesterday shows up as a jump long before it breaks the ceiling. At least one of the two thresholds is required. |

### sql

Anything you can write in SQL that returns one number: the first column of the first row is read.

| Key | Meaning |
| --- | --- |
| `name` | Required. |
| `query` | Required. Runs as written, inside the statement timeout. |
| `min`, `max` | Inclusive bounds. At least one is required. |

The value is stored like every other check, so the report shows `47 · 3 last run` and you can see drift even inside the bounds.

## State: how "last run" works

Every check produces one number (a row count, a duplicate-group count, an orphan count, a null percentage, the SQL result). After the run, pg-sentinel stores those numbers keyed by check name, and the next run reads them back as "previous". Two backends:

- **JSON file** (default): `.pg-sentinel-state.json` next to the config. Written atomically (temp file plus rename), so a crash mid-write never leaves a half file. Needs nothing from the database, which makes a read-only database role enough.
- **Table**: `state: { table: public.pg_sentinel_state }`. Three columns (`check_name`, `observed_at`, `value`), created on the first run that saves state, one row per check. Use this when the process has no durable disk, for example a scheduled CI job.

Both merge on save: a check you temporarily comment out keeps its baseline. A check that errored keeps its previous number too. `--dry-run` runs everything and writes nothing.

If a state file is corrupt, pg-sentinel refuses to run rather than silently starting from fresh baselines; delete the file if that is what you want.

## Output

| Exit code | Meaning |
| --- | --- |
| 0 | every check passed; warnings allowed |
| 1 | at least one check failed |
| 2 | something broke: bad config, unreachable database, a check whose SQL errored |

A check that errors (a table that does not exist, a typo in a query) does not stop the run: the other checks still execute, the error shows up in the report, and the exit code is 2.

What goes to stdout:

- Everything passed: one summary line. `--quiet` prints nothing at all.
- Anything failed, warned or errored: the full Markdown report.
- `--verbose`: the Markdown report every time.
- `--json`: the structured result (same shape as the `json` webhook payload), instead of the report.

`--report <file>` (or `report:` in the config) additionally writes the Markdown report to a file on every run.

The report shows the database as `host/dbname` and never includes credentials.

## Webhooks

```yaml
webhook:
  url: $SENTINEL_WEBHOOK_URL   # or a literal URL
  preset: slack                # json (default) | slack | google-chat
  on: failure                  # failure (default: fail or error) | always
```

- `slack`: an incoming-webhook message with a header block and a section listing only the checks that are not passing, with their sample details.
- `google-chat`: a space webhook message with the same text.
- `json`: the full structured result, for anything else (n8n, a Lambda, your own endpoint):

```json
{
  "tool": "pg-sentinel",
  "version": "0.1.0",
  "status": "fail",
  "exit_code": 1,
  "ran_at": "2026-09-26T06:00:12.000Z",
  "duration_ms": 412,
  "database": "host/db",
  "counts": { "pass": 4, "warn": 0, "fail": 1, "error": 0 },
  "checks": [
    { "name": "public.orders rows", "type": "row_count_delta", "status": "fail", "value": 12340, "previous": 17930, "observed": "12,340 rows · -5,590 rows (-31.2%) vs 17,930 last run", "threshold": "±20%", "details": [], "duration_ms": 38 }
  ],
  "report_markdown": "# pg-sentinel report\n..."
}
```

Delivery has a 10-second timeout. A webhook that cannot be delivered is printed to stderr and does not change the exit code: the checks decide the exit code, cron mail is the fallback channel.

## Command line

```
pg-sentinel [config.yml] [options]   run the checks (default config: sentinel.yml)
pg-sentinel init [path]              write a starter config showing every check type

--dsn <url>       connection string; overrides the config ($VAR reads an env var)
--report <file>   also write the Markdown report to this file
--dry-run         run the checks but save no state and send no webhook
--json            print the full result as JSON instead of the report
-v, --verbose     print the Markdown report even when everything passed
-q, --quiet       print nothing when everything passed
-h, --help
--version
```

Relative paths inside the config (`state.json`, `report`) resolve against the config file's directory, not the current working directory, so a cron entry can point at `/etc/pg-sentinel/sentinel.yml` from anywhere.

## Running it on a schedule

Cron on a server:

```cron
*/30 * * * * cd /srv/app && DATABASE_URL='postgres://...' SENTINEL_WEBHOOK_URL='https://...' pg-sentinel --quiet
```

GitHub Actions, for a hosted database with no server of your own. Use the table state here, because the runner's disk does not survive between runs:

```yaml
name: data checks
on:
  schedule:
    - cron: "0 6 * * *"
  workflow_dispatch:
jobs:
  sentinel:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx --yes github:dssbdev/pg-sentinel sentinel.yml
        env:
          DATABASE_URL: ${{ secrets.DATABASE_URL }}
          SENTINEL_WEBHOOK_URL: ${{ secrets.SENTINEL_WEBHOOK_URL }}
```

Hosted Postgres notes: append `?sslmode=require` to the connection string when the host requires TLS. Every query runs in its own short transaction with a transaction-local `statement_timeout`, which also works through transaction-mode connection poolers.

## Using it from code

Add it to a project with `npm install github:dssbdev/pg-sentinel`, then:

```ts
import { loadConfig, run } from "pg-sentinel";

const config = await loadConfig("sentinel.yml");
const result = await run(config, { dryRun: true });
console.log(result.status, result.exitCode, result.markdown);
```

`run()` accepts a custom `connect` function (anything with `query(sql, params)` and `close()`), which is how the tests swap in PGlite, and a custom `fetch` for the webhook.

## Development

```bash
npm install       # also builds dist/
npm run typecheck
npm test          # PGlite in-process, no database needed
npm run build     # dist/
```

The checks, the state stores and the full run are tested against PGlite in-process. The real `pg` driver and the command line are tested too, through PGlite's socket server, so the wire protocol path is covered without a database installed.

To run the same suite against a real Postgres, point it at a database you can throw away:

```bash
PG_SENTINEL_TEST_DSN='postgres://...' npm test
```

Each test creates its own schema (`pgs_test_*`) and drops it afterwards.

## Design notes

- No daemon, no scheduler, no server: the process starts, runs the checks, exits. Cron, systemd timers, GitHub Actions and any other scheduler already exist.
- Checks run one after another on a single connection, so the load on the database is predictable: a handful of aggregate queries, each under a timeout.
- Identifiers from the config are quoted with SQL's own rules; `where` filters and `sql` queries are run as written, because the config file is yours.
- Two runtime dependencies on purpose. Argument parsing, YAML validation, HTTP and file handling use Node's standard library.

## License

MIT
