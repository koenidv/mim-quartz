# Ask Flo — chat over the notes + private MCP server

Free RAG chat over the published notes for **approved** users, plus an admin-only MCP server.
Built to promote Prepped (exams.koeni.dev) and to cost almost nothing.

## How it works

1. `npx quartz build` → `ChatIndexEmitter` writes `public/chat-index.json` (outside the served `public/out`).
   Only published `.md` notes; `private/`, drafts, secure callouts and notes with `chat: false` are excluded.
2. The auth server loads the index (reloads on change) and embeds new chunks once
   (cached in `chat_embeddings` by hash → rebuilds only embed changed chunks).
3. A question → 1 query embedding → hybrid search (embeddings + BM25) → top ~8 excerpts (≤ ~8k tokens)
   → Gemini Flash-Lite streams the answer with `[n]` citations.

Files: `auth-system/chat/*` (server), `auth-system/mcp.ts`, `quartz/plugins/emitters/chatIndex.ts`,
`quartz/components/NotesChat.tsx` + `scripts/notesChat*.ts` + `styles/notesChat.scss`.
Admin: **/admin/chat** (usage, est. cost, pause switch, feedback, Prepped CTA stats, MCP tokens).

## Setup

1. `npm run db-init` (adds the chat/MCP tables).
2. Set env vars (see `.env.example`): at least `GEMINI_API_KEY` and `BASE_URL` (must equal the public origin, e.g.
   `https://management.koeni.dev` — the chat rejects POSTs whose `Origin` differs).
3. Fill `auth-system/chat/prepped-modules.json` with `moduleSlug → Prepped exam URL` (module slug = first URL
   segment, e.g. `Cost-Accounting`). Modules without a mapping show no module CTA; the limit-reached CTA
   always links to `homeUrl`.
4. Rebuild + restart. First start embeds the whole vault once (a few cents).

## Google Cloud hardening checklist (do this before adding the key)

Defence in depth: even if the app had a bug, these cap the damage.

- [ ] **Dedicated GCP project** just for this key (nothing else in it).
- [ ] **Billing → Budgets & alerts:** budget €10/month with alerts at 50% / 100% (alerts only email, they don't stop spend).
- [ ] **APIs & Services → Credentials → the key → API restrictions:** *Restrict key* → only **Generative Language API**.
- [ ] **Application restrictions → IP addresses:** the server's public egress IP only.
      (Find it from the server: `curl -s https://ifconfig.me`.) A leaked key is then useless elsewhere.
- [ ] **APIs & Services → Generative Language API → Quotas:** lower the per-minute and per-day request quotas for
      the chat and embedding models to roughly 2× the app's caps (e.g. ≤ 600 generate requests/day,
      ≤ 30/min; embeddings ≤ 1,000 requests/day — the first full index needs ~30 batch requests).
      Quotas actually block requests.
- [ ] Use the **paid tier** (prompts aren't used for training; check the current Gemini API terms for EEA users).
- [ ] Put the key only in the server's `.env` — never in the repo, Quartz config or client code.

## App-level abuse controls (already implemented)

All run before any Gemini call (rejected requests cost €0):

| Control | Default | Env |
|---|---|---|
| Approved/admin session only | — | — |
| Same-origin JSON only (CSRF) | — | `BASE_URL` |
| Questions per user per day | 10 | `CHAT_DAILY_LIMIT` |
| Per user per minute | 2 | `CHAT_PER_MINUTE_LIMIT` |
| In-flight per user | 1 | — |
| Global concurrency | 4 | `CHAT_GLOBAL_CONCURRENCY` |
| Global questions per day | 300 | `CHAT_GLOBAL_DAILY_LIMIT` |
| Global input / output tokens per day | 3M / 300k | `CHAT_GLOBAL_DAILY_INPUT_TOKENS` / `…OUTPUT_TOKENS` |
| Question / history size | 1,000 chars / 4 turns, 4,000 chars | — |
| Max answer length | 900 tokens | `CHAT_MAX_OUTPUT_TOKENS` |
| Upstream timeout, abort on client disconnect | 30 s | — |
| Kill switches | env + /admin/chat "Pause" | `CHAT_ENABLED` |

Alerts go to the existing ntfy topic (no emails in messages): 80%/100% of the daily caps, users hitting the limit
3 days in a row, and Gemini 401/403/429.

No chat messages are stored anywhere on the server (only counters); conversations live in the user's sessionStorage.

## Ask Flo in Prepped

The same pipeline (`answer.ts`: limits, retrieval, Gemini stream, VerbatimGuard, accounting) also serves exams.koeni.dev
through a Bearer-token API (no cookies, no session; CORS from `PREPPED_CHAT_ORIGINS`):

- `GET /api/prepped/modules` (public) → `{ available, classes: [{ classSlug, moduleSlug, title }] }` (modules in the index that `prepped-modules.json` maps to a Prepped class).
- `GET /api/prepped/status` → `{ available, tier, limit, remainingToday, resetAt }`.
- `POST /api/prepped/chat` `{ question, history?, chosenAnswer? }` → same SSE events as `/api/chat`; extra error code `invalid_token` (401).

Tokens (HS256, `iss=prepped`, `aud=prepped-chat`, claims `sub`, `tier`, `cls`, optional `qid`, 10 min) are issued by Prepped's
`ask-flo-token` function and verified in `partner-token.ts` with `PREPPED_CHAT_SECRET`. With a `qid`, the question (stem, options, key,
explanation, case, up to 2 images from the Prepped storage host) is fetched from Prepped's `get-question` (`PREPPED_READ_API_KEY`,
10 min cache) and the prompt explains why the chosen answer is wrong / the key is right. Prepped answers never promote Prepped.

Limits: per principal (`prepped:<sub>` in `chat_usage.email`) by tier — `PREPPED_CHAT_LIMIT_FREE/CLASS/ALL` = 10/40/80 per day;
own global caps in `chat_daily` rows with `source = 'prepped'` (`PREPPED_CHAT_GLOBAL_DAILY_LIMIT` 600, `…_INPUT_TOKENS` 6M, `…_OUTPUT_TOKENS` 600k).
Per-minute, one-in-flight and global concurrency are shared with the notes chat. Off unless `PREPPED_CHAT_ENABLED=true`;
pause in /admin/chat (`prepped_chat_paused` setting, independent of the notes site's pause). `db-init` migrates `chat_daily`
(adds `source`, primary key `(day, source)`; existing rows become `notes`) idempotently.

## Private MCP server

Off by default. Enable with `MCP_ENABLED=true`, create a token in **/admin/chat** (shown once), then:

```sh
claude mcp add --transport http flos-notes https://management.koeni.dev/mcp --header "Authorization: Bearer fnm_…"
```

Tools: `list_modules`, `search_notes`, `get_note`. Keyword search only — the MCP server never calls Gemini, so a
leaked token can't spend money. Tokens are stored hashed, work only while the owner is still `admin`,
are rate-limited (60/min) and can be revoked in /admin/chat.

## Tests

```sh
npx tsx --test auth-system/chat/prompt.test.ts auth-system/chat/partner-token.test.ts auth-system/mcp.test.ts \
  quartz/plugins/emitters/chatIndex.test.ts quartz/components/scripts/notesChatLib.test.ts
# limits need a throwaway Postgres (schema from db-init):
TEST_DATABASE_URL=postgres://… npx tsx --test auth-system/chat/limits.test.ts
```
