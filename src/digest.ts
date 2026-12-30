import { getSetting, setSetting } from "./settings";
import { escape, SOURCE_LABELS } from "./telegram";
import { type Env, type Job, PAUSED_SOURCES } from "./types";

/** Fetch health of one check (a site, or one board or feed of it), updated every run; counters reset weekly. */
export interface CheckHealth {
  /** Last fetch that returned HTTP OK (unix ms). */
  lastOk?: number;
  /** Last fetch that returned at least one job: catches layout changes. */
  lastNonEmpty?: number;
  /** Last fetch where a job named its employer: catches partial layout changes. */
  lastEmployer?: number;
  lastError?: string;
  lastErrorAt?: number;
  /** Counters since the last digest. */
  ok: number;
  fail: number;
  empty: number;
}
/** Keyed by task name: "jobwebkenya", "employer:jumia", "fuzu:it"... */
export type Health = Record<string, CheckHealth>;

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Boards that often have no open adverts, so finding none is not a fault. */
const OFTEN_EMPTY = new Set<Job["source"]>(["psc", "icta", "nakuru", "kiambu", "nyamira", "meru", "kisumu", "etalent", "employer"]);

/** Task names look like "jobwebkenya", "employer:jumia" or "myjobmag:query". */
export function sourceOfTask(name: string): Job["source"] {
  const base = name.split(":")[0];
  return (base === "myjobmag" ? "myjobmag-ke" : base) as Job["source"];
}

export async function recordHealth(
  db: D1Database,
  now: number,
  outcomes: { check: string; jobs?: number; employers?: number; error?: string }[],
): Promise<void> {
  const health = JSON.parse((await getSetting(db, "source_health")) ?? "{}") as Health;
  for (const o of outcomes) {
    // Before 30 Dec 2026 all boards of a source shared one entry.
    if (o.check.includes(":")) delete health[o.check.split(":")[0]];
    const h = (health[o.check] ??= { ok: 0, fail: 0, empty: 0 });
    if (o.error !== undefined) {
      h.fail++;
      h.lastError = o.error.slice(0, 160);
      h.lastErrorAt = now;
    } else {
      h.ok++;
      h.lastOk = now;
      if (o.jobs) h.lastNonEmpty = now;
      else h.empty++;
      if (o.employers) h.lastEmployer = now;
    }
  }
  await setSetting(db, "source_health", JSON.stringify(health));
}

const ago = (t: number | undefined, now: number) => {
  if (!t) return "never";
  const h = Math.round((now - t) / HOUR);
  return h < 1 ? "just now" : h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

/**
 * Hours LinkedIn may go without a push before it counts as a fault. The work
 * PC pushes 07:00-19:00 and may be off at the weekend (Friday 19:00 to Monday 07:00 = 60 h).
 */
const linkedInGrace = (now: number) => ([0, 1].includes(new Date(now + 3 * HOUR).getUTCDay()) ? 62 : 25);

/**
 * What is really wrong, one line per fault: checks that keep failing, and
 * sites that load but stopped giving jobs or employers. A check that simply
 * hasn't had its turn is not a fault, nor is a board with no open adverts.
 */
export function findFaults(health: Health, now: number): string[] {
  const faults: string[] = [];
  const bySource = new Map<Job["source"], CheckHealth[]>();
  for (const [check, h] of Object.entries(health)) {
    const source = sourceOfTask(check);
    if (PAUSED_SOURCES.has(source) || PAUSED_SOURCES.has(check)) continue;
    bySource.set(source, [...(bySource.get(source) ?? []), h]);
    const board = check.includes(":") ? ` (${check.slice(check.indexOf(":") + 1)})` : "";
    const name = `<b>${escape((SOURCE_LABELS[source] ?? source) + board)}</b>`;
    const failing = (h.lastErrorAt ?? 0) > (h.lastOk ?? 0);
    if (source === "linkedin") {
      if (now - (h.lastOk ?? 0) > linkedInGrace(now) * HOUR) faults.push(`${name}: nothing from the work PC since ${ago(h.lastOk, now)}`);
    } else if (failing && now - (h.lastOk ?? 0) > DAY) {
      faults.push(`${name}: not loading, last worked ${ago(h.lastOk, now)}: ${escape(h.lastError ?? "")}`);
    } else if (h.ok + h.fail >= 10 && h.fail > h.ok) {
      faults.push(`${name}: ${Math.round((100 * h.fail) / (h.ok + h.fail))}% of checks failed, last: ${escape(h.lastError ?? "")}`);
    }
  }
  for (const [source, checks] of bySource) {
    const last = (f: "lastOk" | "lastNonEmpty" | "lastEmployer") => Math.max(0, ...checks.map((h) => h[f] ?? 0));
    const name = `<b>${escape(SOURCE_LABELS[source] ?? source)}</b>`;
    if (source !== "linkedin" && !OFTEN_EMPTY.has(source) && last("lastOk") - last("lastNonEmpty") > 3 * DAY) {
      faults.push(`${name}: loads, but no jobs read since ${ago(last("lastNonEmpty") || undefined, now)} (layout may have changed)`);
    } else if (last("lastEmployer") && last("lastNonEmpty") - last("lastEmployer") > DAY) {
      faults.push(`${name}: jobs have had no employer name since ${ago(last("lastEmployer"), now)} (layout may have changed)`);
    }
  }
  return faults;
}

export async function buildDigest(env: Env, now = Date.now()): Promise<string> {
  const week = now - 7 * DAY;
  const prevWeek = now - 14 * DAY;
  const { results } = await env.DB
    .prepare(
      `SELECT source,
              SUM(first_seen >= ?1) AS this_week,
              SUM(first_seen >= ?2 AND first_seen < ?1) AS last_week,
              SUM(notified_at >= ?1) AS alerts,
              MAX(first_seen) AS last_new
         FROM seen_jobs GROUP BY source`,
    )
    .bind(week, prevWeek)
    .all<{ source: Job["source"]; this_week: number; last_week: number; alerts: number; last_new: number }>();
  const stats = new Map(results.map((r) => [r.source, r]));
  const health = JSON.parse((await getSetting(env.DB, "source_health")) ?? "{}") as Health;
  const faults = findFaults(health, now);

  const active: string[] = [];
  const quiet: string[] = [];
  const paused: string[] = [];
  let totalJobs = 0;
  let totalAlerts = 0;
  for (const [source, label] of Object.entries(SOURCE_LABELS) as [Job["source"], string][]) {
    // The training watch reads its pages separately and has no health entry.
    if (source === "training") continue;
    const s = stats.get(source);
    totalJobs += s?.this_week ?? 0;
    totalAlerts += s?.alerts ?? 0;
    if (PAUSED_SOURCES.has(source)) paused.push(escape(label));
    else if (s?.this_week) {
      active.push(`<b>${escape(label)}</b>: ${s.this_week} jobs${s.last_week ? ` (prev week ${s.last_week})` : ""} · ${s.alerts ?? 0} alerts`);
    } else quiet.push(`${escape(label)} (${ago(s?.last_new, now)})`);
  }

  const out = [
    "📊 <b>Weekly job-site report</b>",
    `${totalJobs} new jobs found · ${totalAlerts} sent to you`,
    "",
    ...(faults.length ? [`⚠️ <b>Needs attention (${faults.length})</b>`, ...faults.map((f) => `• ${f}`)] : ["✅ No faults found."]),
    "",
    "<b>New jobs this week</b>",
    ...active,
  ];
  if (quiet.length) out.push("", `💤 <b>Nothing new this week</b> (last new job): ${quiet.join(", ")}`);
  if (paused.length) out.push("", `⏸️ <b>Paused</b>: ${paused.join(", ")}`);
  return out.join("\n");
}

/** Monday digest: send, then reset the weekly counters. */
export async function sendWeeklyDigest(env: Env, send: (html: string) => Promise<void>): Promise<void> {
  await send(await buildDigest(env));
  const health = JSON.parse((await getSetting(env.DB, "source_health")) ?? "{}") as Health;
  for (const [check, h] of Object.entries(health)) {
    // A board not checked all week has been removed from the code.
    if (check.includes(":") && h.ok + h.fail === 0) delete health[check];
    else Object.assign(h, { ok: 0, fail: 0, empty: 0 });
  }
  await setSetting(env.DB, "source_health", JSON.stringify(health));
}

interface Row {
  title: string;
  company: string | null;
  url: string;
  source: Job["source"];
  score: number;
  score_reason: string | null;
  salary: string | null;
}

/** Near-miss lists go out twice a day, each covering the time since the other. */
const MORNING_NEAR_MISS_HOURS = 13; // 18:00 -> 07:00
const EVENING_NEAR_MISS_HOURS = 11; // 07:00 -> 18:00
const NEAR_MISS_LIMIT = 10;

const line = (r: Row) =>
  `<b>${r.score}/10</b> · <a href="${escape(r.url)}">${escape(r.title)}</a>${r.company ? ` — ${escape(r.company)}` : ""}` +
  ` <i>(${escape(SOURCE_LABELS[r.source] ?? r.source)})</i>` +
  (r.salary ? `
      💰 ${escape(r.salary)}` : "");

/** Jobs just under the bar since `since`: worth a glance even though no alert was sent. */
async function nearMisses(env: Env, minScore: number, since: number): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT title, company, url, source, score, score_reason, salary FROM seen_jobs WHERE first_seen >= ? AND notified_at IS NULL AND score BETWEEN ? AND ? ORDER BY score DESC, first_seen DESC LIMIT ?",
  )
    .bind(since, Math.max(1, minScore - 2), minScore - 1, NEAR_MISS_LIMIT)
    .all<Row>();
  if (!results.length) return [];
  return [`🤔 <b>Near misses</b> (scored just under ${minScore}, not sent)`, ...results.map(line)];
}

/** Evening list of the day's near misses, so they aren't a day old by the morning round-up. Null when there are none. */
export async function buildEvening(env: Env, minScore: number, now = Date.now()): Promise<string | null> {
  const near = await nearMisses(env, minScore, now - EVENING_NEAR_MISS_HOURS * 3_600_000);
  return near.length ? ["🌙 <b>Today's maybes</b>", "", ...near].join("\n") : null;
}

/** Morning round-up of the last 24 hours. */
export async function buildDaily(env: Env, minScore: number, now = Date.now()): Promise<string> {
  const since = now - DAY;
  const [counts, sent, near, health] = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(*) AS jobs, SUM(score IS NOT NULL) AS scored, SUM(notified_at >= ?1) AS alerts FROM seen_jobs WHERE first_seen >= ?1",
    )
      .bind(since)
      .first<{ jobs: number; scored: number; alerts: number }>(),
    env.DB.prepare(
      "SELECT title, company, url, source, score, score_reason, salary FROM seen_jobs WHERE notified_at >= ? ORDER BY score DESC, notified_at DESC LIMIT 10",
    )
      .bind(since)
      .all<Row>(),
    // Since last evening's list, so none are repeated.
    nearMisses(env, minScore, now - MORNING_NEAR_MISS_HOURS * 3_600_000),
    getSetting(env.DB, "source_health"),
  ]);

  const faults = findFaults(JSON.parse(health ?? "{}") as Health, now);

  const out = [
    "☀️ <b>Your daily job round-up</b>",
    `${counts?.jobs ?? 0} new jobs checked in the last 24 h · ${counts?.alerts ?? 0} sent to you`,
    "",
    sent.results.length ? `🎯 <b>Best matches</b>\n${sent.results.map(line).join("\n")}` : "🎯 No strong matches in the last 24 h.",
  ];
  if (near.length) out.push("", ...near);
  if (faults.length) out.push("", "⚠️ <b>Needs attention</b>", ...faults.map((f) => `• ${f}`));
  return out.join("\n");
}
