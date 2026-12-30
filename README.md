# Job Scraper

Checks Kenyan job sources and sends good matches to Telegram. Runs free on Cloudflare Workers — no card needed.

- **Every run:** MyJobMag Kenya, BrighterMonday, JobWebKenya, Opportunities for Young Kenyans,
  Corporate Staffing, UNTalent (UN IT & Telecom, Kenya), Impactpool.
- **Rotating, 6 per run:** Fuzu (latest + IT category), Public Service Commission, ICT Authority,
  Government Advertising Agency (national government adverts; PDF adverts are read before scoring), JKUAT, Nakuru, Kiambu, Nyamira, Meru, Nyeri and Kisumu county boards, Telegram channels
  (`src/sources/telegram.ts`), and 16 employers'
  careers boards via their public ATS APIs (`src/sources/employers.ts`, Kenya-located jobs only),
  and eTalent-hosted boards such as People Foco Agency (`ETALENT_BOARDS` in `src/sources/boards.ts`),
  and freehire.me's free API (Kenya jobs from company hiring systems such as Workday and Zoho Recruit;
  `src/sources/freehire.ts`), and remote boards for IT roles open to Kenya: Himalayas, We Work
  Remotely and Jobicy (`src/sources/remote.ts`; only IT/support titles are kept). Himalayas blocks
  Cloudflare's IPs, so it is read through Firecrawl every 3 hours (see below), as is Opportunities
  for Young Kenyans every 6 hours.
- **LinkedIn:** fetched by a PC on a Task Scheduler timer and pushed to the Worker (LinkedIn blocks
  Cloudflare's IPs). See [`pc/README.md`](pc/README.md).
- Runs every 10 minutes (hourly 11 pm–7 am Nairobi). Kenyajob.com is parsed but disabled:
  it returns 403 to Cloudflare. ReliefWeb uses its JSON API (secret `RELIEFWEB_APPNAME`),
  since its RSS gives Cloudflare a bot challenge (HTTP 202, empty body).

```
Cron (every 10 min; hourly at night) → job sites + LinkedIn inbox (pushed from a PC) → merge duplicates → AI score vs CV → D1 "seen" table → Telegram
```

## One-time setup

### 1. Create a Telegram bot
1. In Telegram, message **@BotFather** → `/newbot` → follow prompts. Copy the **bot token**.
2. Send any message (e.g. "hi") to your new bot.
3. Open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and find
   `"chat":{"id": 123456789 ...}`. That number is your **chat id**.

### 2. Cloudflare account
Sign up free at https://dash.cloudflare.com/sign-up (email only), then:

```bash
npx wrangler login
```

### 3. Create the database
```bash
npx wrangler d1 create job-scraper
```
Copy the printed `database_id` into `wrangler.jsonc`, replacing `REPLACE_WITH_YOUR_DATABASE_ID`. Then:

```bash
npm run db:init
```

### 4. Add secrets
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put RUN_KEY        # any random string, used for manual test runs
npx wrangler secret put FIRECRAWL_API_KEY  # optional: Himalayas + training watch (see below)
```

### 5. Set what you're looking for
Edit `vars` in `wrangler.jsonc` (all comma-separated):

| Variable | Example | Meaning |
|---|---|---|
| `INCLUDE_KEYWORDS` | `IT, software, network` | Notify only if the job title contains one (whole word; short ALL-CAPS like `IT` are case-sensitive). Empty = all jobs. Not applied to LinkedIn. |
| `EXCLUDE_KEYWORDS` | `senior, intern` | Skip if the title contains any. |
| `MYJOBMAG_QUERIES` | `software developer` | Optional extra MyJobMag searches. The latest 100 jobs always come from MyJobMag's feed. |
| `LINKEDIN_KEYWORDS` | `software engineer, backend` | LinkedIn searches; the PC script runs them all. |
| `LINKEDIN_KEYWORDS_ROTATING` | `help desk, service desk` | Extra LinkedIn searches; each PC push adds the next 4 after the ones above. |
| `LINKEDIN_LOCATION` | `Kenya` / `Nairobi` / `Remote` | LinkedIn location filter. |
| `LINKEDIN_PER_RUN` | `0` | LinkedIn searches the Worker makes itself per run (rotating). `0` = leave it to the PC. |

Keep searches to ~10 total — the free plan allows 50 outbound requests per run.

### 6. Deploy
```bash
npm run deploy
```

Test immediately (instead of waiting for the cron):
```
https://job-scraper.<your-subdomain>.workers.dev/run?key=<RUN_KEY>
```
The first run for each site only **records** current jobs (so you don't get 30 messages at once).
From then on, only new postings are sent.

Watch live logs: `npm run logs`

## Notes
- **LinkedIn** is used logged-out via its public job search. It answers Cloudflare's IPs with
  HTTP 429, so `pc/linkedin-push.ps1` fetches the searches from a PC and POSTs the pages to
  `/linkedin`; each run reads them from the `linkedin_inbox` table. Upgrading an older database:
  `npx wrangler d1 execute job-scraper --remote --file=migrations/005_linkedin_inbox.sql`
- After changing `wrangler.jsonc`, run `npm run deploy` again.
- Reset history: `npx wrangler d1 execute job-scraper --remote --command "DELETE FROM seen_jobs"`

## AI scoring against your CV
Every new job (after `EXCLUDE_KEYWORDS`) is rated 1-10 against the profile in `src/profile.ts`
by Workers AI (`@cf/google/gemma-4-26b-a4b-it`, free allowance, no card). Jobs at or above
`MIN_SCORE` (default 6) are sent with the score and a one-line reason.

- Up to 15 jobs are scored per run; extras wait for the next run. `AI_DAILY_LIMIT` (default 600/day) caps usage;
  past it, or if the AI errors, the title keywords decide instead.
- Telegram: `/minscore 7`, `/ai off` / `/ai on`. `/status` shows today’s usage.
- Your profile lives in `src/profile.ts`, which is git-ignored so your work history stays private.
  On a fresh clone: `cp src/profile.example.ts src/profile.ts`, fill it in, then `npm run deploy`.
- Calibrate: `/score-test?key=<RUN_KEY>&title=Network%20Engineer&company=Safaricom` (or `&source=linkedin&n=10` to score stored jobs).
- Upgrading an older database: `npx wrangler d1 execute job-scraper --remote --file=migrations/003_ai_score.sql`

### Alerts for someone else
`EXTRA_PROFILES` in `src/profile.ts` adds other people (e.g. a friend in another field). Their
matches arrive in the same chat, headed by their label, with an "Open job" button only. Each has
their own CV summary, score bands, pay ranges and keywords (`ExtraProfile` in `src/types.ts`).

- Only jobs whose title, employer or summary mention one of their keywords are scored for them,
  up to 3 per run (`EXTRA_REQUESTS_PER_RUN` in `src/extra.ts`), so the request budget barely moves.
- Setting `scholarships` (the study they want, with score bands) adds scholarship alerts: Master's,
  short-course and fellowship feeds from Opportunity Desk and Opportunities For Africans join the
  rotation (`src/scholarships.ts`). Obvious misfits (PhD/undergraduate only, round-ups, other
  countries, closed) are dropped by title; the rest are scored closing-soonest first, each costing
  two requests (its page, then the AI). These posts never go through your main scoring; to get
  scholarship alerts yourself, add an entry with your own `scholarships` bands and empty
  `keywords` (scholarships only).
- A different person goes first each run, so one person's backlog doesn't use up every run.
- Each job is scored once per person (`profile_alerts` table), including copies on other boards.
  Jobs from the last 14 days are checked too, so a new profile isn't limited to future postings.
- Their alerts are sent first in a run (at most 5); the daily round-up and `/` commands stay yours.
- Upgrading an older database: `npx wrangler d1 execute job-scraper --remote --file=migrations/006_profile_alerts.sql`

### Training watch (Firecrawl)
Free or sponsored IT trainings rarely have feeds, so a profile with `trainings: true` (and a
`scholarships` text to score them with) also gets alerts from `src/trainings.ts`:

- **Daily at 07:00 Nairobi**, each page in `TRAINING_PAGES` (CyberShujaa, ALX, Power Learn Project,
  eMobilis, Ajira, AfNOG, the Communications Authority, ICT Authority) is read. Only a page whose
  text changed goes to the AI, which lists the intakes open on it; each is then scored like a
  scholarship and alerted once (a 🎓 Training alert, sent with the next run).
- **Mondays**, a web search (`TRAINING_SEARCHES`, past week only) looks for new offers elsewhere.
- Pages are read through [Firecrawl](https://firecrawl.dev) (`src/firecrawl.ts`), which also reads
  Himalayas and Opportunities for Young Kenyans. Free plan: 1,000 credits a month, no card; a page costs 1 credit (even if the site
  errors), a search 2. Planned use is ~24 a day; `FIRECRAWL_DAILY_LIMIT` (default 30) is a hard
  stop. Set the key with `npx wrangler secret put FIRECRAWL_API_KEY`; without it, both are off.
- Test by hand (uses credits): `/trainings?key=<RUN_KEY>&page=cybershujaa&score=0` lists the
  offers on one page; drop `&score=0` to score them, add `&force=1` to re-read an unchanged page,
  or use `&search=1` for the weekly search.

## Second look & closing dates
Jobs scoring 3+ get a second AI look on the full job text: from the feed when it carries it
(JobWebKenya, Opportunities for Young Kenyans, Fuzu, Telegram) or from the job page (schema.org
JSON-LD where available). Closing dates are shown in alerts and closed jobs are never sent.

## Pay in alerts
Shown as 💰 with its basis, never guessed (`src/salary.ts`):
- **(advertised)**: stated in the ad: Nakuru pay ranges, Fuzu/JSON-LD pay fields (junk values filtered),
  or pay the AI finds in the ad text (kept only if its numbers appear in the ad).
- **CSG n civil service scale**: ads quoting a CSG grade get the official SRC basic-pay band
  (Phase II, effective 1 July 2026).
- **UNTalent estimate**: UNTalent’s own monthly figure for UN posts.

Upgrading an older database: `npx wrangler d1 execute job-scraper --remote --file=migrations/004_salary.sql`

## Daily round-up
Every day at 07:00 Nairobi (or `/today`): jobs checked and alerts sent in the last 24 h, the best
matches, and near misses that scored just under your threshold. At 18:00 a short "Today's maybes"
list sends the day's near misses (only if there are any); each list covers the time since the other.

Both the round-up and the Monday report list only real faults (`findFaults` in `src/digest.ts`): checks that
keep failing, tracked per board, and sites that load but stopped giving jobs or employer names.

Upgrading an older database: `npx wrangler d1 execute job-scraper --remote --file=migrations/007_first_seen_index.sql`

## Telegram commands & buttons
Each alert has **⭐ Save**, **👎 Not interested** (collapses it, with Undo) and **Open job** buttons.

| Command | What it does |
|---|---|
| `/status` | Last check, errors, alerts today |
| `/keywords` | Show title keywords and exclusions |
| `/add a, b` · `/remove a` | Edit title keywords (job boards, not LinkedIn) |
| `/exclude a` · `/unexclude a` | Skip titles containing these words |
| `/resetkeywords` | Back to the lists in `wrangler.jsonc` |
| `/minscore 7` · `/ai on|off` | AI alert threshold / switch scoring |
| `/today` · `/digest` | Daily round-up · weekly site-health report |
| `/saved` | Jobs you starred |
| `/pause` · `/resume` | Stop / restart alerts |

Changes made from Telegram are stored in the `settings` table and override `wrangler.jsonc`.

Setup (once, after deploying): `npx wrangler secret put TELEGRAM_WEBHOOK_SECRET` (any random string), then open
`https://job-scraper.<subdomain>.workers.dev/setup?key=<RUN_KEY>` to register the webhook and command menu.
Upgrading an older database: `npx wrangler d1 execute job-scraper --remote --file=migrations/002_bot.sql`

## Duplicates across boards
Each job gets a fingerprint (normalised title + company, see `src/dedupe.ts`). If the same job
appears on several boards — or was already sent from another one — you only get it once.

Upgrading a database created before this feature: `npx wrangler d1 execute job-scraper --remote --file=migrations/001_fingerprint.sql`

## Adding another site
Create `src/sources/<site>.ts` exporting a function that returns `Job[]`, then add it to
the task list in `src/index.ts`.
