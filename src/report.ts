import { createRequire } from "node:module";
import type { Status } from "./checks.js";
import type { WebhookPreset } from "./config.js";
import type { RunResult } from "./index.js";

export const VERSION: string = createRequire(import.meta.url)("../package.json").version;

const ICON: Record<Status, string> = { pass: "✅", warn: "⚠️", fail: "❌", error: "💥" };

/** The report: one headline, one table row per check, then sample details for checks that have them. */
export function renderMarkdown(run: RunResult): string {
  const lines = [
    "# pg-sentinel report",
    "",
    `**${run.status.toUpperCase()}** · ${summary(run)} · \`${run.database}\` · ${stamp(run.ranAt)} · ${run.durationMs} ms`,
    "",
    "| Status | Check | Observed | Threshold |",
    "| --- | --- | --- | --- |",
  ];
  for (const c of run.checks) lines.push(`| ${ICON[c.status]} ${c.status} | ${cell(c.name)} | ${cell(c.observed)} | ${cell(c.threshold)} |`);
  const detailed = run.checks.filter((c) => c.details.length > 0);
  if (detailed.length > 0) {
    lines.push("", "## Details");
    for (const c of detailed) lines.push("", `### ${c.name} (${c.status})`, "", ...c.details.map((d) => `- ${d}`));
  }
  return `${lines.join("\n")}\n`;
}

/** "2 failed, 1 warned, 3 passed of 6 checks" */
export function summary(run: RunResult): string {
  const { counts } = run;
  const parts = [counts.fail > 0 && `${counts.fail} failed`, counts.error > 0 && `${counts.error} errored`, counts.warn > 0 && `${counts.warn} warned`, `${counts.pass} passed`];
  return `${parts.filter((p): p is string => typeof p === "string").join(", ")} of ${run.checks.length} ${run.checks.length === 1 ? "check" : "checks"}`;
}

/** Text for chat apps. Slack mrkdwn and Google Chat both render *bold* and plain emoji. */
function chatText(run: RunResult, limit: number): string {
  const problems = run.checks.filter((c) => c.status !== "pass");
  const lines = [`*pg-sentinel: ${run.status.toUpperCase()}* · ${summary(run)} · ${run.database} · ${stamp(run.ranAt)}`];
  for (const c of problems) lines.push(`${ICON[c.status]} *${c.name}* · ${c.observed}${c.threshold ? ` (threshold ${c.threshold})` : ""}`, ...c.details.map((d) => `    ${d}`));
  if (problems.length === 0) lines.push("✅ every check passed");
  return truncate(lines.join("\n"), limit);
}

export function webhookPayload(run: RunResult, preset: WebhookPreset): unknown {
  if (preset === "slack") {
    const text = chatText(run, 2900);
    const header = `pg-sentinel: ${run.status.toUpperCase()} · ${summary(run)}`.slice(0, 150);
    return { text, blocks: [{ type: "header", text: { type: "plain_text", text: header } }, { type: "section", text: { type: "mrkdwn", text } }] };
  }
  if (preset === "google-chat") return { text: chatText(run, 4000) };
  return {
    tool: "pg-sentinel",
    version: VERSION,
    status: run.status,
    exit_code: run.exitCode,
    ran_at: run.ranAt,
    duration_ms: run.durationMs,
    database: run.database,
    counts: run.counts,
    checks: run.checks.map((c) => ({ name: c.name, type: c.type, status: c.status, value: c.value, previous: c.previous, observed: c.observed, threshold: c.threshold, details: c.details, duration_ms: c.durationMs })),
    report_markdown: run.markdown,
  };
}

export async function sendWebhook(url: string, payload: unknown, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`webhook responded ${res.status} ${res.statusText}`.trim());
}

function stamp(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 16)}\n... (truncated)`;
}
