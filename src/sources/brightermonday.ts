import { cleanText, type Job, USER_AGENT } from "../types";

const URL = "https://www.brightermonday.co.ke/jobs";

export async function fetchBrighterMonday(): Promise<Job[]> {
  const res = await fetch(URL, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`BrighterMonday -> HTTP ${res.status}`);
  return parseBrighterMonday(await res.text());
}

export function parseBrighterMonday(html: string): Job[] {
  const jobs: Job[] = [];
  const cards = html.split('data-cy="listing-cards-components"').slice(1);

  for (const card of cards) {
    // The link's own text; the <p> after it is the employer.
    const link = card.match(
      /href="(https:\/\/www\.brightermonday\.co\.ke\/listings\/([^"]+))"[^>]*?data-cy="listing-title-link"[\s\S]*?>([^<]+)<\/a>/,
    );
    if (!link) continue;

    // Layout since 4 Nov 2026.
    // Employers with a company page are links; the rest are plain spans.
    const employer = card.match(/<(a|span)\b[^>]*class="truncate text-text-(?:link|secondary)[^"]*"[^>]*>([\s\S]*?)<\/\1>/);
    const company = employer ? cleanText(employer[2]) : undefined;
    const desc = card.match(/data-cy="description-tile"[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>/);
    const posted = card.match(/Posted\s+([^<]*ago|today|yesterday)/i);
    // Icon + text, in order: location, job type, pay.
    const location = card.match(/<span class="inline-flex items-center gap-1"><svg[\s\S]*?<\/svg>([^<]+)<\/span>/);

    jobs.push({
      id: `brightermonday:${link[2]}`,
      source: "brightermonday",
      title: cleanText(link[3]),
      // Unnamed employers must not look like one employer to the duplicate check.
      company: company && !/^anonymous employer$/i.test(company) ? company : undefined,
      location: location ? cleanText(location[1]) : undefined,
      posted: posted ? cleanText(posted[1]) : undefined,
      description: desc ? cleanText(desc[1]) : undefined,
      url: link[1],
    });
  }
  return jobs;
}
