import { MODEL } from "./ai";
import { scrape, search } from "./firecrawl";
import { getSetting, setSetting } from "./settings";
import { cleanText, type Env, type Job } from "./types";

/**
 * Training watch: free or sponsored IT trainings, bootcamps and certification
 * offers, for EXTRA_PROFILES entries with `trainings` set. These sites have no
 * feeds, block Cloudflare's IPs or need a browser, so they are read through
 * Firecrawl (src/firecrawl.ts):
 *  - daily, each page in TRAINING_PAGES (1 credit each). Only a page whose
 *    text changed goes to the AI, which lists the intakes open on it;
 *  - weekly, a web search for new offers (2 credits per query).
 * Each offer becomes a post scored with the profile's `scholarships` text
 * (scoreTrainings in src/extra.ts) and alerted once, like a scholarship.
 * Credits: ~8 pages x 30 days + 4 a week = ~260 a month.
 */
export const TRAINING_PAGES: { name: string; label: string; url: string }[] = [
  { name: "cybershujaa", label: "CyberShujaa", url: "https://cybershujaa.co.ke/" },
  { name: "alx", label: "ALX Africa", url: "https://www.alxafrica.com/" },
  { name: "plp", label: "Power Learn Project", url: "https://powerlearnprojectafrica.org/" },
  { name: "emobilis", label: "eMobilis", url: "https://emobilis.ac.ke/" },
  { name: "ajira", label: "Ajira Digital", url: "https://ajiradigital.go.ke/" },
  { name: "afnog", label: "AfNOG", url: "https://www.afnog.org/" },
  { name: "ca", label: "Communications Authority of Kenya", url: "https://www.ca.go.ke/" },
  { name: "icta", label: "ICT Authority", url: "https://icta.go.ke/" },
];

/** Weekly searches (past week only). Each costs 2 credits for up to 10 results. */
export const TRAINING_SEARCHES = [
  "free cybersecurity networking cloud training bootcamp Kenya applications open",
  "free IT certification exam voucher Africa apply",
];
const SEARCH_RESULTS = 8;

/** Page text sent to the AI; offers sit near the top of these sites. */
const PAGE_CHARS = 8000;

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

/** Page text without images and lines that are only numbers (live counters), so those don't count as changes. */
function readable(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .split("\n")
    .filter((l) => !/^[\s\d.,%+\-–·|MF]*$/.test(l))
    .join("\n");
}

async function fingerprint(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const OFFERS_SCHEMA = {
  type: "object",
  properties: {
    offers: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          summary: { type: "string" },
          deadline: { type: "string" },
          apply_url: { type: "string" },
        },
        required: ["title", "summary", "deadline", "apply_url"],
      },
    },
  },
  required: ["offers"],
};

interface Offer {
  title: string;
  summary: string;
  deadline: string;
  apply_url: string;
}

/** Asks the AI which offers on the page are open now. */
export async function extractOffers(ai: Ai, page: { label: string; url: string }, text: string, now: number): Promise<Offer[]> {
  const today = new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);
  const system = `You read a web page from ${page.label} (${page.url}). Today is ${today}.
List the offers on it that someone can apply to now or soon: training programmes, bootcamps, cohorts, courses with free or sponsored places, scholarships, fellowships, workshops, exam vouchers.
Only offers the page shows as open, upcoming or starting on a future date. Skip course catalogues with no intake or date, events already over, news, jobs and statistics.
For each offer:
- title: programme name and intake, e.g. "Cyber Shujaa January 2027 cohort"
- summary: 1-3 sentences with cost, scholarship or funding, format, dates and who can apply, as stated on the page
- deadline: application deadline as written on the page, or ""
- apply_url: the absolute link from the page for applying or details, or ""
Return {"offers": []} if there are none.`;
  const out = (await ai.run(MODEL as Parameters<Ai["run"]>[0], {
    messages: [
      { role: "system", content: system },
      { role: "user", content: `<page>\n${text.slice(0, PAGE_CHARS).replace(/<\/?page>/gi, "")}\n</page>` },
    ],
    response_format: { type: "json_schema", json_schema: { name: "offers", schema: OFFERS_SCHEMA, strict: true } },
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0,
    max_completion_tokens: 800,
  } as never)) as { response?: unknown; choices?: { message?: { content?: unknown } }[] };
  let raw: unknown = out?.response ?? out?.choices?.[0]?.message?.content ?? out;
  if (typeof raw === "string") raw = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  const offers = (raw as { offers?: unknown })?.offers;
  if (!Array.isArray(offers)) throw new Error(`bad AI offers: ${JSON.stringify(raw).slice(0, 200)}`);
  return offers
    .map((o) => o as Partial<Offer>)
    .filter((o) => typeof o.title === "string" && o.title.trim())
    .map((o) => ({ title: o.title!.trim(), summary: String(o.summary ?? ""), deadline: String(o.deadline ?? ""), apply_url: String(o.apply_url ?? "") }));
}

function offerPost(page: { name: string; label: string; url: string }, o: Offer): Job {
  const link = /^https?:\/\//.test(o.apply_url) ? o.apply_url : page.url;
  return {
    id: `training:${page.name}:${slug(o.title)}`,
    source: "training",
    title: cleanText(o.title),
    company: page.label,
    // "Deadline: ..." first, so withDeadline (src/scholarships.ts) can read it.
    description: [o.deadline && `Deadline: ${o.deadline}`, o.summary].filter(Boolean).join(". "),
    details: `${o.summary}\n\nFrom ${page.label}: ${page.url}`,
    url: link,
    fingerprint: `training:${slug(o.title)}`,
  };
}

export interface PageResult {
  name: string;
  changed?: boolean;
  offers?: string[];
  error?: string;
}

/**
 * Reads the watched pages and returns the open offers on pages whose text
 * changed. `commit` stores a page's new fingerprint; call it once its offers
 * are scored, so a page whose offers didn't all get scored is read again.
 * `only` limits it to one page (for testing); `force` ignores fingerprints.
 */
export async function watchPages(
  env: Env,
  now: number,
  aiLeft: number,
  opts: { only?: string; force?: boolean } = {},
): Promise<{ posts: Job[]; pages: PageResult[]; aiCalls: number; commit: (name: string) => Promise<void> }> {
  const posts: Job[] = [];
  const pages: PageResult[] = [];
  const fresh = new Map<string, string>();
  let aiCalls = 0;
  for (const page of TRAINING_PAGES.filter((p) => !opts.only || p.name === opts.only)) {
    const r: PageResult = { name: page.name };
    pages.push(r);
    try {
      const text = readable(await scrape(env, page.url, "markdown", now));
      if (!text.trim()) throw new Error("empty page");
      const fp = await fingerprint(text);
      r.changed = opts.force || (await getSetting(env.DB, `training_page:${page.name}`)) !== fp;
      if (!r.changed) continue;
      if (aiCalls >= aiLeft) throw new Error("AI daily limit reached");
      aiCalls++;
      const offers = await extractOffers(env.AI, page, text, now);
      r.offers = offers.map((o) => o.title);
      posts.push(...offers.map((o) => offerPost(page, o)));
      fresh.set(page.name, fp);
    } catch (e) {
      r.error = String(e);
    }
  }
  const commit = async (name: string) => {
    const fp = fresh.get(name);
    if (fp) await setSetting(env.DB, `training_page:${name}`, fp);
  };
  return { posts, pages, aiCalls, commit };
}

/** The weekly web search: results from the past week as posts (their pages are fetched when scored). */
export async function searchOffers(env: Env, now: number): Promise<{ posts: Job[]; errors: string[] }> {
  const posts: Job[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const q of TRAINING_SEARCHES) {
    try {
      for (const r of await search(env, q, SEARCH_RESULTS, "qdr:w", now)) {
        const key = r.url.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
        if (seen.has(key) || !r.title) continue;
        seen.add(key);
        const title = cleanText(r.title);
        posts.push({
          id: `training:web:${key.slice(0, 200)}`,
          source: "training",
          title,
          company: key.split("/")[0],
          description: r.description ? cleanText(r.description) : undefined,
          url: r.url,
          fingerprint: `training:${slug(title)}`,
        });
      }
    } catch (e) {
      errors.push(`training search "${q}": ${e}`);
    }
  }
  return { posts, errors };
}
