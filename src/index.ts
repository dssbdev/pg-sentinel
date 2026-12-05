import type { CheckResult, Status } from "./checks.js";
import { runCheck } from "./checks.js";
import type { Config } from "./config.js";
import { errorMessage } from "./config.js";
import type { ConnectOptions, Db } from "./db.js";
import { connect, describeDsn } from "./db.js";
import { renderMarkdown, sendWebhook, webhookPayload } from "./report.js";
import type { Observations } from "./state.js";
import { openStore } from "./state.js";

export type { Check, CheckType, Config, DuplicatesCheck, NullRateCheck, OrphansCheck, RowCountDeltaCheck, Severity, SqlCheck, StateConfig, WebhookConfig, WebhookPreset } from "./config.js";
export { ConfigError, loadConfig, parseConfig } from "./config.js";
export type { CheckResult, Status } from "./checks.js";
export { runCheck } from "./checks.js";
export type { ConnectOptions, Db } from "./db.js";
export { connect } from "./db.js";
export type { Observation, Observations, StateStore } from "./state.js";
export { jsonStore, tableStore } from "./state.js";
export { renderMarkdown, sendWebhook, summary, VERSION, webhookPayload } from "./report.js";

export interface RunOptions {
  /** Run the checks but write no state and send no webhook. */
  dryRun?: boolean;
  /** Swap the database driver; the tests inject an in-process PGlite here. */
  connect?: (dsn: string, opts: ConnectOptions) => Promise<Db>;
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface RunResult {
  ranAt: string;
  durationMs: number;
  /** host/database, never credentials. */
  database: string;
  status: Status;
  /** 0 pass (warnings allowed), 1 at least one failure, 2 at least one error. */
  exitCode: 0 | 1 | 2;
  counts: Record<Status, number>;
  checks: CheckResult[];
  markdown: string;
  webhook?: { sent: boolean; error?: string };
}

const STATUSES: Status[] = ["pass", "warn", "fail", "error"];

/** One full run: connect, load last run's numbers, run every check, save the new numbers, notify. */
export async function run(config: Config, opts: RunOptions = {}): Promise<RunResult> {
  const started = opts.now?.() ?? new Date();
  const clock = performance.now();
  const db = await (opts.connect ?? connect)(config.dsn, { timeoutMs: config.timeoutMs });
  try {
    const store = openStore(config.state, db);
    const previous = await store.load();
    const checks: CheckResult[] = [];
    for (const check of config.checks) checks.push(await runCheck(db, check, previous[check.name]));
    const counts = Object.fromEntries(STATUSES.map((s) => [s, checks.filter((c) => c.status === s).length])) as Record<Status, number>;
    const status: Status = counts.error > 0 ? "error" : counts.fail > 0 ? "fail" : counts.warn > 0 ? "warn" : "pass";
    const result: RunResult = { ranAt: started.toISOString(), durationMs: Math.round(performance.now() - clock), database: describeDsn(config.dsn), status, exitCode: status === "error" ? 2 : status === "fail" ? 1 : 0, counts, checks, markdown: "" };
    result.markdown = renderMarkdown(result);
    if (opts.dryRun) return result;

    const next: Observations = {};
    for (const c of checks) if (c.value !== null) next[c.name] = { at: result.ranAt, value: c.value };
    await store.save(next);

    if (config.webhook && (config.webhook.on === "always" || status === "fail" || status === "error")) {
      try {
        await sendWebhook(config.webhook.url, webhookPayload(result, config.webhook.preset), opts.fetch ?? fetch);
        result.webhook = { sent: true };
      } catch (err) {
        result.webhook = { sent: false, error: errorMessage(err) };
      }
    }
    return result;
  } finally {
    await db.close();
  }
}
