import { getSetting, setSetting } from "./settings";
import type { Env } from "./types";

/**
 * Firecrawl (firecrawl.dev) reads pages that block Cloudflare's IPs or need a
 * browser. Free plan: 1,000 credits a month, no top-ups; a scrape costs 1
 * credit even when the site answers 403/404, a search 2 per 10 results.
 * Every call is counted against FIRECRAWL_DAILY_LIMIT per Nairobi day, so a
 * bug can't spend the month in an afternoon. One call = one Worker subrequest.
 */
const API = "https://api.firecrawl.dev/v2";
const DEFAULT_DAILY_LIMIT = 30;

const nairobiDay = (now: number) => new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);

async function spend(env: Env, credits: number, now: number): Promise<void> {
  if (!env.FIRECRAWL_API_KEY) throw new Error("FIRECRAWL_API_KEY not set");
  const limit = Number(env.FIRECRAWL_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT;
  const day = nairobiDay(now);
  const usage = JSON.parse((await getSetting(env.DB, "firecrawl_usage")) ?? "{}") as { day?: string; n?: number };
  const used = usage.day === day ? usage.n ?? 0 : 0;
  if (used + credits > limit) throw new Error(`firecrawl: daily limit reached (${used}/${limit} credits)`);
  // Counted before the call: a failed scrape is still charged.
  await setSetting(env.DB, "firecrawl_usage", JSON.stringify({ day, n: used + credits }));
}

async function call<T>(env: Env, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 402) throw new Error("firecrawl: out of credits for this month (HTTP 402)");
  if (!res.ok) throw new Error(`firecrawl ${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

/** Thrown by a source that is read less often than its turn comes round: neither a success nor a failure. */
export class NotDue extends Error {}

/** Throws NotDue unless `every` ms have passed since the last read; otherwise starts a new period. */
export async function claimTurn(env: Env, key: "himalayas_at" | "oyk_at", every: number, now: number): Promise<void> {
  const last = Number(await getSetting(env.DB, key)) || 0;
  if (now - last < every) throw new NotDue(key);
  // Stored before the read: a failed scrape still costs a credit, so it waits too.
  await setSetting(env.DB, key, String(now));
}

interface ScrapeResponse {
  data?: { markdown?: string; rawHtml?: string; metadata?: { statusCode?: number } };
}

/**
 * Fetches one page through Firecrawl, always live (maxAge 0). `markdown`
 * gives the readable main text; `rawHtml` the body as served, e.g. JSON from
 * an API. Throws when the site itself answers with an error.
 */
export async function scrape(env: Env, url: string, format: "markdown" | "rawHtml", now = Date.now()): Promise<string> {
  await spend(env, 1, now);
  const r = await call<ScrapeResponse>(env, "/scrape", {
    url,
    formats: [format],
    onlyMainContent: format === "markdown",
    maxAge: 0,
  });
  const status = r.data?.metadata?.statusCode ?? 200;
  if (status >= 400) throw new Error(`${url} -> HTTP ${status} (via firecrawl)`);
  return r.data?.[format] ?? "";
}

export interface SearchResult {
  url: string;
  title?: string;
  description?: string;
}

/** Web search; `tbs` like "qdr:w" limits it to the past week. 2 credits per 10 results. */
export async function search(env: Env, query: string, limit: number, tbs?: string, now = Date.now()): Promise<SearchResult[]> {
  await spend(env, 2 * Math.ceil(limit / 10), now);
  const r = await call<{ data?: { web?: SearchResult[] } }>(env, "/search", { query, limit, sources: ["web"], ...(tbs ? { tbs } : {}) });
  return (r.data?.web ?? []).filter((x) => x.url);
}
