# Hearth

[![CI](https://github.com/logan-han/hearth/actions/workflows/ci.yml/badge.svg)](https://github.com/logan-han/hearth/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/logan-han/hearth/branch/main/graph/badge.svg?token=xtB7uJCjn8)](https://codecov.io/gh/logan-han/hearth)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Flogan-han%2Fhearth&project-name=hearth&repository-name=hearth&env=TOKEN_ENC_KEY%2CCRON_SECRET%2CADMIN_EMAILS%2CGOOGLE_CLIENT_ID%2CGOOGLE_CLIENT_SECRET&envDescription=TOKEN_ENC_KEY%3A%20any%2064%20hex%20chars%20%28openssl%20rand%20-hex%2032%29%2C%20encrypts%20stored%20keys%20and%20signs%20sessions.%20CRON_SECRET%3A%20another%20such%20string%2C%20for%20the%20daily%20tidy-up.%20ADMIN_EMAILS%3A%20your%20email%2C%20for%20dashboard%20sign-in.%20The%20Google%20OAuth%20client%20powers%20the%20sign-in%20screen.&envLink=https%3A%2F%2Fgithub.com%2Flogan-han%2Fhearth%23setup&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%7D%5D)

A self-hosted family assistant you reach through [MCP](https://modelcontextprotocol.io):
Claude Code, Claude Desktop, claude.ai's connectors or any other MCP client. It keeps a
shared family calendar everyone can subscribe to, shared lists, the facts the household
keeps, goals and routines; it reads and writes each member's own calendar (Google and
Microsoft), the household's money feed (PocketSmith), Notion and the family board (Jira).
Every change is kept on a record, so nobody has to take its word for it.

Your MCP client is the brain. Hearth is the household behind it: the tools, the data, the
safety rules and a web dashboard. It has no model of its own.

Built to run on free tiers (Vercel Hobby, Neon Postgres, Tavily).

> **Telegram was removed on 20 November 2026.** Hearth used to live in a group chat. It is
> now MCP-only: there is no bot, no chat and nothing posted anywhere. The morning brief and
> the money snapshot are reads a client asks for, scheduled jobs leave reports, and MCP keys
> are made on the web.

> **Scheduled jobs were removed on 1 December 2026.** With nothing posted anywhere, a job's
> report waited until someone asked, when their client could as well do the job itself.
> Reminders, watches, goal check-ins, helpers and their reports went, and with them QStash,
> Langfuse and Hearth's own model chain: `create_automation`, `hand_off`, `list_reports` and
> the rest are gone. A daily Vercel cron calls `/api/tidy` in place of the hourly
> `/api/tick`: an existing deployment sets `CRON_SECRET` before it redeploys (see
> [Services](#3-services)), deletes its QStash schedule, and can revoke its Gemini,
> OpenRouter and Langfuse keys.

- [How it fits together](#how-it-fits-together)
- [Layout](#layout)
- [Setup](#setup): [Google Cloud](#1-google-cloud) · [Azure Entra](#2-azure-entra) · [Services](#3-services) · [Deploy](#4-deploy)
- [Connecting a client](#connecting-a-client)
- [The morning brief and the money snapshot](#the-morning-brief-and-the-money-snapshot)
- [Proposing dates for the family calendar](#proposing-dates-for-the-family-calendar)
- [What it remembers](#what-it-remembers)
- [Goals](#goals) · [Routines](#routines)
- [Shared lists](#shared-lists) · [Recipes](#recipes) · [Money](#money) · [Finding a time](#finding-a-time) · [Notion](#notion) · [Jira](#jira)
- [What it changed](#what-it-changed)
- [The web dashboard](#the-web-dashboard)
- [Safety properties](#safety-properties)
- [Development](#development) · [Licence](#licence)

## How it fits together

```
MCP client ──key or OAuth──> /api/mcp ──> tools ──> Google Calendar, MS Graph,
   (Claude)                     │                    PocketSmith, Notion, Jira, Tavily,
                                │                    OpenWeatherMap
                                └──> family calendar, lists, facts, goals, proposals (Neon)

Browser ──Google/Microsoft sign-in──> dashboard: Home, Connect, System, Settings, /setup
Vercel Cron ──daily──> /api/tidy ──prunes──> activity, used OAuth codes, stale proposals (Neon)
Google/Outlook/Apple Calendar ──subscribe──> /api/calendar/{token}/family.ics
```

`/api/mcp` is stateless streamable HTTP: every request carries its own key, nothing is
remembered between calls, and an idle endpoint costs nothing. The key is the member: every
call runs as whoever holds it, against their calendar, their name on what it writes.

Once a day Vercel Cron calls `/api/tidy`, which keeps each member's record of changes to
ninety days, forgets used OAuth codes, and marks a proposal whose occasion has passed, or
whose event reached the calendar another way, as settled. It is the only thing Hearth runs
on its own; everything else happens because a member asked.

## Layout

| Path | What it is |
| --- | --- |
| `app/api/mcp/route.ts` | The MCP endpoint, behind a per-member key |
| `lib/mcp.ts` | What a client is offered, `hearth_context`, and who each call runs as |
| `app/api/mcp-keys/route.ts` | A signed-in member's own keys: make, list, revoke |
| `lib/oauth/server.ts` | Hearth as an OAuth 2.1 authorisation server for MCP clients |
| `app/api/oauth/{register,authorize,token}/` | Dynamic registration, the approval page, the token endpoint |
| `app/.well-known/` | Protected-resource and authorisation-server metadata |
| `app/api/oauth/{google,microsoft}/` | Dashboard sign-in and account linking, start and callback |
| `app/api/tidy/route.ts` | The daily tidy-up, behind `CRON_SECRET` |
| `vercel.json` | The cron that calls `/api/tidy` once a day |
| `app/api/calendar/[token]/` | Token-protected ICS feed |
| `app/api/family/route.ts` | Home's and Connect's buttons |
| `app/page.tsx` | Sign-in, or Home: waiting on a yes, calendar, goals, lists, facts, what changed, MCP keys |
| `app/connect/` | Link, unlink or make read-only your Google or Microsoft account; the ICS URL |
| `app/setup/` | Admin: first-run guide: family, timezone |
| `app/system/` | Admin: the household in numbers, changes, keys |
| `app/settings/` | Admin: family, sign-out everywhere, keys and behaviour |
| `lib/settings.ts` | Encrypted, DB-backed settings for a fixed allowlist of keys, seeded once from the environment |
| `lib/auth/session.ts` | Dashboard sign-in, and who counts as an admin |
| `lib/brief.ts` | The morning brief and the money snapshot, gathered in code |
| `lib/tools/` | search, calendar, family calendar, proposals, lists, money, notion, jira, memory, goals, routines, activity, brief |
| `lib/activity.ts` | Each member's record of every change made in their name, one readable line each |
| `lib/free-time.ts` | Free time worked out from busy time, for `find_free_time` |
| `lib/recurring.ts` | Subscriptions and regular bills found in the bank feed |
| `lib/providers/` | Google Calendar (through Google's MCP server) and Microsoft Graph behind one interface, and the other services |
| `lib/db/` | Drizzle schema and queries |
| `lib/crypto.ts` | AES-256-GCM for refresh tokens at rest, signing keys, MCP key tags |

## Setup

**One click**: the Deploy button above clones this repo into your own GitHub,
provisions a Neon Postgres through the Vercel Marketplace, asks for the five
bootstrap values, and deploys; migrations run inside the build, so there is
nothing to run by hand. Sign in and **/setup** walks you through the rest.
The Google OAuth client is the one real errand: create it (section 1) and add
your deployment's callback URL once you know the domain.

Only that bootstrap has to live in env vars: the database, `TOKEN_ENC_KEY`,
`CRON_SECRET`, `ADMIN_EMAILS` and one OAuth client to sign in with. Deploy with
those, sign in with an address in `ADMIN_EMAILS`, and /setup adds the family
(each by the address they sign in with) and the timezone, with no redeploys. Everything below can also be seeded
through the environment: an env var for a dashboard-managed setting is read
**once**, the first time the deployment sees that setting, and copied into the
dashboard's encrypted store, which owns it from then on. The env var is never
read again and can be deleted; change the setting in Settings.

### 1. Google Cloud

Google takes an AI agent's Calendar calls only through its own MCP server (its
Workspace AI Tools terms), and Hearth's every calendar call is an agent's: a
member's MCP client asks for it. So Hearth calls
`calendarmcp.googleapis.com`, never the Calendar REST API, and needs two OAuth
**Web application** clients, both with this authorised redirect URI:

```
https://<your-deployment>/api/oauth/google/callback
```

- **The agent client** (`GOOGLE_AGENT_CLIENT_ID`, `GOOGLE_AGENT_CLIENT_SECRET`)
  links each member's Google Calendar. Tick **Use this client for an AI-powered
  agent** when creating it: the MCP server turns away a token from any other
  client. Scopes: `calendar.events`, `calendar.readonly`.
- **The sign-in client** (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) signs
  people in to the dashboard and asks only who they are. Leave the agent box
  unticked: Google wants an agent's client to do nothing else.

Enable the **Google Calendar MCP API** for the project. It runs on the free
Standard tier, which a household stays well inside; leave the paid Scaled tier
alone. Hearth reads and sends no mail, so it asks for no Gmail scope.

Publish the consent screen to **Production** and leave it unverified. Members see
a one-time "Google hasn't verified this app" warning and click through
*Advanced → continue*. This avoids Testing mode's 7-day refresh-token expiry;
verification is not required for private family use.

### 2. Azure Entra

Register an app with **Accounts in any organisational directory and personal
Microsoft accounts**. Redirect URI (Web):

```
https://<your-deployment>/api/oauth/microsoft/callback
```

Delegated permissions: `Calendars.ReadWrite`, `User.Read`, `offline_access`.

Microsoft hands back a new refresh token every time one is used, each good for
90 days from its own issue, and Hearth stores each one as it arrives. A link in
use stays linked; one Microsoft stops honouring (a password change, a revoked
consent) tells the member to link it again on Connect rather than failing with
an AADSTS code.

Each provider serves two purposes through one callback: signing in to the
dashboard, and a signed-in member linking their calendar. They are told apart
by a `purpose` claim in the signed state, which also picks the Google client the
code goes back through, so **no extra redirect URI has to be registered** in
either console. A Microsoft sign-in links the calendar as well; a Google one does
not, since it goes through the sign-in client.

### 3. Services

- **Neon**: add Postgres from the Vercel Marketplace; it injects `DATABASE_URL`
  and friends into the project, and every build migrates that database itself.
  Never `db:push` to it, before the first deploy or after: push records no
  migrations, so the next build replays them all from the start and stops on
  the first column that already exists. A database pushed while this README
  still advised it is safe: migrations 0000 to 0006 skip whatever is already
  there, so its next build only records them. `drizzle.config.ts` prefers
  `DATABASE_URL_UNPOOLED` for DDL, since pgbouncer in transaction mode is a
  poor host for migrations.
- **Vercel Cron**: `vercel.json` has Vercel call `/api/tidy` once a day, at
  17:00 UTC (4am in a Melbourne summer, 3am in winter), which the Hobby plan
  allows. Set `CRON_SECRET` in the project's environment variables to a random
  string of letters and numbers (`openssl rand -hex 32`); Vercel sends it as a
  bearer token, and the route turns away any call without it before it touches
  the database, so nobody can keep Neon awake by calling it. A deployment keeps
  the `CRON_SECRET` it was built with: set it, then deploy. Unset, the tidy-up
  lets nobody in.
- **Tavily**: API key, 1k credits a month free, for `web_search`.
- **OpenWeatherMap**: optional; a free key from
  [home.openweathermap.org/api_keys](https://home.openweathermap.org/api_keys)
  powers `weather` and the morning brief, cached so the free tier is never dented.

### 4. Deploy

```bash
cp .env.example .env.local        # fill in at least the bootstrap
openssl rand -hex 32              # -> TOKEN_ENC_KEY
vercel --prod                     # the build applies drizzle/ migrations itself
```

The build runs pending migrations whenever `DATABASE_URL` is present in the
environment, which is what makes the Deploy button a complete install. On
Vercel only the production build does: a preview built from an unmerged branch
shares production's database unless Neon gives each preview a branch of its
own. With a Neon branch per preview, set `MIGRATE_PREVIEWS=1` on the Preview
environment. A plain local `npm run build` finds no database and skips that
step; point a local database at the schema with `npm run db:migrate`.

Turn **Deployment Protection → Vercel Authentication** off. It is on by default
for new projects and would make MCP clients and calendar apps bounce off an SSO
redirect.

A fresh deployment, end to end: sign in with an address in `ADMIN_EMAILS`, add
yourself and the family at /setup, sign in again as yourself, make a key on Home
under **Claude and other MCP clients**, connect your client with the line shown
there, and call `hearth_context`, `list_family_events` and `money_snapshot`.

## Connecting a client

Every member connects their own client, and every client acts as that member.

**With a key** (Claude Code, Cursor, anything driven by `mcp-remote`): sign in
to the dashboard, open Home, name the key after the client under **Claude and
other MCP clients**, and **Make a key**. The key is shown once, with the line
that adds it to Claude Code:

```bash
claude mcp add --transport http hearth https://<your-deployment>/api/mcp \
  --header "Authorization: Bearer <key>"
```

Make one key per client, so each can be revoked on its own without breaking the
others. The list shows when each was made and last used; **Revoke** stops one at
once.

**With OAuth** (claude.ai's custom connectors, Claude Desktop's connectors, or
`claude mcp add --transport http hearth https://<your-deployment>/api/mcp` with
no header): the client is turned away with a pointer to the protected-resource
metadata, registers itself, and sends you to Hearth's approval page. Signed out,
you sign in first and come straight back. The page names the client as it named
itself and the address it will send you back to; say yes only to a client you
just started connecting yourself, since anyone can register under any name. A
yes hands the client a key of its own, made in your name and listed on Home with
your other keys as "<client>, via sign-in", where you revoke it like any other.

A key reads `<member id>.<random>.<tag>`, the tag an HMAC over the rest under a
key derived from `TOKEN_ENC_KEY`. A key this deployment did not mint is turned
away on its tag before anything is read, so made-up keys sent every few minutes
cannot keep the database awake. One whose tag checks must still match a stored
SHA-256 digest; only the digest is kept, so the store cannot hand a key back
out, and a revoked key, whose row is gone, stays dead. Replacing `TOKEN_ENC_KEY`
voids every key. Keys issued before keys were made on the web had the same format
and were carried over, labelled "Key from before keys were made on the web";
revoke them on Home once their clients have a new one.

A client is handed all 58 tools at once, and `hearth_context` beside them.
`hearth_context` is the first call to make: who it is acting as, the household
clock, the family and their linked accounts, the facts on file, the event
proposals and open questions with the ids the other tools want, your goals and
the routines.

Hearth reads and sends no mail: a client that has a mailbox of its own reaches it
directly. Nothing is posted anywhere on a client's behalf: what a tool returns is
for the client to pass on.

## The morning brief and the money snapshot

Both used to be scheduled posts. They are now reads a client asks for, gathered
in code:

- **`morning_brief`**: what is on today on the family calendar and your own
  (Google or Outlook), what starts tomorrow, what is coming over the rest of the
  fortnight (the family calendar, your calendar and the board's due dates),
  anything overdue or due today on the board, the events waiting on a yes, the
  weather, and the questions still open for the family. "Today" means anything on during the day, so the third day of
  a camp is on it too; tomorrow is only what starts then. A calendar that will
  not answer is listed under `could_not_read`. A quiet day says `nothing_new`.
  `how_to_read` says how to give it, in parts.
- **`money_snapshot`**: the past seven days in, out and net with their categories
  and largest payments, the month so far against the budget, and where each
  budgeted category stands (see [Money](#money)).

Neither is pushed on a schedule any more: a member who wants one asks their client
for it, whenever suits.

## Proposing dates for the family calendar

Dates a client finds (on a school's site, in Notion, in something a member
pastes in) become **proposals**, never calendar entries: a person says yes
first, from a client (`accept_event_proposal`) or on Home. A proposal is tagged
with where it came from.

The same notice is never proposed twice, however many mornings it turns up or
however many clients read it. Before anything is proposed, code looks for the
proposal already standing for that occasion: the same source; the same source
on the same day, with or without the date a source holding several events adds
after a slash; or the same title on the same day (case, spacing and punctuation
aside) that is still waiting or was turned down. A match comes back as that
proposal (`already_proposed`), or as `skipped` for one already settled, and
nothing new is made. Past that, a find on a day that already holds something is
handed back with that day's events and proposals for the client to judge, since
the same occasion can reach the family from several places under different names.

Accepting says what happened, in `status`:

- `added`: on the family calendar, with its event id.
- `needs_confirmation`: the same day already has something on the calendar that
  may be the same occasion, each named in `clashes` with its time, and the reason
  says so. `to_confirm` is the exact call that adds it anyway
  (`accept_event_proposal` with `confirmed_distinct: true`), and `if_same` the one
  that settles it as a duplicate. Home shows the clash and an **Add anyway** button.
- `failed`: and why: already accepted, turned down, its date passed, already on
  the calendar, or no such proposal.

An accept never leaves a proposal quietly still waiting, and the proposal is
claimed before the event is added, so two yeses cannot add it twice. A proposal
whose occasion has passed, or whose event reached the calendar another way,
drops out of every list at once, and the daily tidy-up records why.

## What it remembers

The household keeps facts: routines, allergies, who goes where, sizes, standing
arrangements. A member's client files one when asked ("remember that bin night is
Monday") with `remember`, corrects one by passing the old id, and retires one with
`forget`. A rewording of a fact already on file is turned away at write time.

The facts and the lists are the family's shared memory: every member's client reads
and changes the same ones, so none of them should keep a private copy that drifts
from the others'. The server's instructions and `hearth_context` tell each client to
file household facts and list changes in Hearth rather than in its own memory, to
read them again rather than go by an earlier read, and to go by Hearth where its own
memory disagrees. Writes settle on one answer rather than two:

- A correction replaces only a fact still Known. When another client has corrected
  or forgotten it since, nothing is filed, and the caller is shown the fact as it now
  stands; of two corrections of one fact at once, one stands.
- A correction filed without the old id that says a Known fact again but for a "not"
  or a number retires it, as a yes to a question does.
- Forgetting a fact already forgotten or corrected changes nothing, and says what
  stands in its place.

When a fact would be worth keeping but nobody has said who it is about, or it
rests on a notice or a bill rather than on a person, a client puts it to the
family with `unsure` instead of guessing. The next morning brief asks it once,
Home lists it until it is answered, and any member can answer from a client
(`answer_question`) or on Home. A yes keeps the fact in their words, a correction
keeps the corrected version, a no keeps nothing. A yes that changes only a number
or a "not" in a Known fact retires the old one, so the two do not both stand.

Home lists what is remembered with a Forget for each; forgetting is soft, so a
fact can be brought back by hand.

## Goals

Some things take weeks: a trip to save for, a birthday party, a house to ready for
sale. `create_goal` keeps one: what done looks like, the date it is meant for, and
its plan as steps of its own, ticked off from a client or on Home, never one of the
household's shared lists, and a record of progress in its owner's words. Done or
dropped closes it, and a closed goal can be reopened.

A goal is its owner's alone: another member's client never sees it, and Home shows
it to its owner only.

## Routines

Something the household does the same way each time is taught once and run by name.
`save_routine` writes the steps down as instructions, with the lists, people and
details that make them repeatable; saving under a name already kept replaces its
steps. `run_routine` hands the steps back to the caller, which carries them out with
its own tools.

## Shared lists

Lists are created on first mention and addressed by name, so "packing list" and
"hardware list" work without setup. Ticking off matches on substring, so "milk"
ticks off "2L milk". `clear_list` removes only the ticked items unless told
otherwise, which is the usual tidy-up after a shop. Home shows everything still to
get and the ten most recently added ticked items; the rest are a click away.

Like the facts, the lists are shared memory, written to by every member's client and
by Home, often from a read that is out of date by then:

- Something still to get is not added twice, from a client or from Home: the same
  words, whatever the case, punctuation, plural or a "the", count as the same thing,
  so "Eggs" is "eggs" but "2L milk" is not "milk". Something ticked off is added
  again, as it is needed again.
- Ticking off looks only among what is still to get, and putting back only among
  what is ticked; a name someone else has already ticked off is reported as such
  rather than ticked again.
- Removing an id no longer on the list, or clearing a list with nothing ticked, says
  it changed nothing.
- Every write hands back the list as it now stands, so a client catches up with what
  the others did.

## Recipes

`read_recipe` reads the recipe most recipe sites publish in a standard form
(schema.org's Recipe, in the page's JSON-LD): its name, what it serves, how long it
takes, the ingredients exactly as written and the method, without the life story
above it. A page without one says so, and `read_url` reads it as a page instead.

## Money

One optional integration, household-wide: **PocketSmith**
(`POCKETSMITH_DEVELOPER_KEY`), the categorised view across every account connected
there, plus budgets. It is the only bank feed, and a member's client can tidy it as
well as read it (see [Changing transactions](#changing-transactions)).

`list_transactions` lists them one by one, each with its id and what the household
wrote on it in PocketSmith (its note, memo and labels), and a search finds a word in
any of those as well as in the payee, category or account; `only` narrows it to the
uncategorised or those still to review. Spending summaries **exclude
transfers**, and spend is reckoned the way PocketSmith reckons it, by the side of the
ledger each category keeps: a payment filed under an income category (a tax payment,
say) is a deduction from income, never spend. Either follows every page of the
range, up to 5,000 transactions, and says so when a range holds more.

**Budgets.** PocketSmith's allowance for a month is the budget *after rollover*, so a
category overspent earlier in the year can be allowed $0 this month while still being
budgeted. `budget_summary` names three states exactly, and never confuses them:

- **no budget set**: the category has no budget at all;
- **nothing left after rollover**: budgeted, with an allowance of $0 this month. Never
  called "no budget set", and never listed as overspent on its own, whatever
  PocketSmith counts as over a zero;
- **over by $X**: an allowance above $0, spent past.

Each category's position says which, and the result lists `over_budget`,
`nothing_left_after_rollover` and `no_budget_set` together, worked out in code.

### Changing transactions

Any member's client can change what PocketSmith holds, and each change goes on that
member's record:

- `update_transaction` changes one transaction, by the id `list_transactions` gives
  it: its category, note, labels (put on or taken off, beside the rest), payee,
  whether it is a transfer, and whether it still needs review. Only what is given
  changes, `was` says what each changed field held before, and a change to what is
  already so is `skipped`.
- `add_transaction` records one no bank feed brings in, such as cash, in a named
  account. One with the same payee, amount and date already in that account is
  taken to be the same, and nothing is added unless the call says it is another.
- `add_category_rule` has PocketSmith file every payee matching some words under one
  category, from now on and, unless told otherwise, the uncategorised ones already
  there. PocketSmith's API can make a rule but never change or remove one, so words
  that already have a rule under another category are refused rather than given a
  second; the same words under the same category change nothing.
- `list_categories` lists the categories by the names these take.

A category is named as PocketSmith has it, by its title or with the ones above it
(`Food > Groceries`). A name that matches none, or more than one, is refused with the
names it could be; it is never stretched to the nearest, since a transaction filed
under the wrong category reads as right ever after. There is **no delete**, and
budgets are set in PocketSmith.

### Subscriptions and bills

`recurring_payments` finds them in the feed in code, never by a model's reading of a
list: a payee paid again and again a steady distance apart (weekly, fortnightly,
monthly, quarterly or yearly), three payments at least, two for a quarterly or yearly
one. Each comes with how often, what it usually costs and comes to a month, when the
next is due, a price change at its last payment, new in the month it is first seen,
and overdue once its next payment is late by half an interval. The monthly total is
added up in code.

## Finding a time

`find_free_time` reads your own linked calendars and the family calendar, and gives
the stretches free for long enough within the hours and days asked (8am to 8pm, any
day, unless told otherwise). The gaps are worked out in code from the busy times, so
overlaps are never missed and no free afternoon is invented. All-day entries do not
block time; they are listed by day so they can be weighed. Another member's calendar
is never read.

## Notion

`NOTION_TOKEN` is an internal integration token from
[notion.so/my-integrations](https://www.notion.so/my-integrations).

**The token grants nothing on its own.** Every page and database has to be shared
with the integration by hand, in Notion, under the page's `⋯` menu → Connections.
Anything unshared returns an *empty result* rather than an error, so the tools say
as much when a search comes back empty.

The API version is pinned to `2025-09-03`. That release split a database into a
container plus one or more data sources, so queries address a `data_source_id`,
which is why `notion_query_database` resolves a name to a data source first. Bumping
the version is a breaking change, not an upgrade. Writes are **additive only**: the
client can append paragraphs to a page and has no way to edit or delete anything.

## Jira

The household board, for the jobs that need tracking rather than a shopping list:
rates, renewals, tax, repairs.

**Use a plain API token, not a scoped one.** At
[id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens),
"Create API token" works against `JIRA_BASE_URL` with basic auth. "Create API token
**with scopes**" does not: a scoped token returns 401 against the site URL, which
looks exactly like a wrong password.

Issues can be created, changed, moved between statuses and commented on. There is
**no delete**: no tool exposes it and the client has no code path for it. Moving an
issue goes through Jira's transitions, so an unreachable target reports what *is*
reachable from where the issue sits. Free-text search terms are escaped before they
reach JQL, so a quote cannot rewrite the query or reach another project.

## What it changed

Every write a tool makes that goes through is kept as one line a person can read, on
the record of the member it was done for, with how it was asked for: through an MCP
client or on Home. A write that failed, or that
changed nothing after all (a proposal already standing, an accept waiting on a
confirmation, a fact already known), is not kept, and a record that cannot be written
never fails the call that made the change.

`recent_activity` answers "what have you done today?" or "did you put the dentist
in?" from the record rather than from anyone's memory of the conversation. Each
member sees their own record, never another's, on Home and from their clients. The
record keeps ninety days.

## The web dashboard

The site root is a sign-in screen (Google or Microsoft), then **Home**: anything
waiting on a yes (the event proposals any member can settle), the month calendar,
your goals, next up, the shared lists, what is remembered and the questions still
open, what was changed in your name lately, and your MCP keys. Home is
not read-only: everything on it is something you could ask a client to do, one click
closer.

**Connect** is where a signed-in member links their Google or Microsoft account, makes
one read-only (read, never add events through it) or unlinks it, and
finds the family calendar's subscription address. Linking acts for whoever is signed
in, never for whoever a link was sent to, and an account the household already knows
as another member's is turned away. Signing in with Microsoft also completes the link
whenever it hands back a refresh token, though it only fills a gap or refreshes the
same address, never repointing a link at a different account; signing in with Google
goes through the sign-in client and links nothing.

An address is recognised if it is in `ADMIN_EMAILS`, or an admin recorded it against a
member, or that member linked a calendar with it. Admin members get **System** and
**Settings** as well; an admin landing on a deployment with nobody in the family yet
is sent to **/setup**. The check happens on every request, not only at sign-in: the
session cookie only says who signed in, so a revoke or a demotion takes effect on the
next click. **Sign everyone out** on Settings ends every session at once and voids
every account link under way. Sessions, OAuth state, MCP key tags and the MCP OAuth
flow are each signed with their own key, derived from `TOKEN_ENC_KEY`.

Admins manage the family on Settings: add someone by name and the address they sign in
with, change an address, allow, revoke, promote or remove. Adding an address already
in the family renames that person and changes only what was filled in. The **last
admin cannot be revoked, demoted or removed**, only succeeded, so the house cannot
lock itself out. Removing someone takes their keys and links with them.

System shows the household in numbers, how much was changed each day of the
fortnight, and every MCP key with whose it is and when it was last used.

Settings groups fold to a line each, showing live dots, how many keys are set and the
values that are safe to show. Editable settings are a **fixed allowlist**:
`DATABASE_URL`, `TOKEN_ENC_KEY` and `ADMIN_EMAILS` are deliberately not on it, so a
stolen session cannot repoint the deployment at another database or lock the owner
out. Stored values are AES-256-GCM encrypted and are **never sent back to the
browser** for credential-shaped keys. The store is read at the start of every request,
on every instance, so a change applies to the next call. The tidy-up, the calendar
feed and `/api/mcp` check a caller before reading the store or the database, so
someone fetching junk every few minutes cannot keep the database awake and run out
the free plan's compute hours.

## Safety properties

- **Authorisation is per person.** `/api/mcp` accepts only a bearer key it can match
  to an allowed member; the dashboard only a session whose address belongs to one. A
  deployment with nobody in the family accepts nothing but the `ADMIN_EMAILS`
  bootstrap, and that only on the dashboard.
- **A key is its member.** Every call runs as whoever holds it: their calendar and
  never another member's, their name on what it writes. Keys are
  stored as SHA-256 digests; each carries an HMAC tag that is checked before the
  lookup, so a made-up one costs no database read. A revoked key's row is gone, so it
  never matches again; a member who is revoked or removed takes every key with them.
- **One member's things stay theirs.** Personal calendars, goals and the record of
  changes are each member's own: no tool, client or page reads another member's.
  The family calendar, lists, facts, proposals and routines are the household's.
- **OAuth for MCP clients** is PKCE (S256) only, for public clients; a client's
  registration, the approval it asks for and each code are signed tokens, a code is
  good for five minutes and one use, bound to its client, redirect and challenge, and
  the approval page names the client and where it will send the member, refuses to be
  framed, and needs a signed-in member. A malformed request is shown on Hearth's own
  page rather than sent back to a redirect anyone could have registered; only the
  member's own yes or no sends them back. A redirect is https, or http to this machine
  for a native client, or a native app's own scheme; never one that runs in the browser.
- **OAuth `state`** for sign-in and linking is a 10-minute signed JWT, and each
  consumer says which purpose it takes: the sign-in state anyone can ask for never
  passes as a member's link, and a link acts only for the member whose session asked
  for it. An address in `ADMIN_EMAILS` counts as an admin's even with no row naming
  its owner, so only an admin, or the member an admin recorded it against, may link it.
- A member decides what Hearth may do with each account they link: read its calendar
  and add to it, or read it alone. A read-only account takes no calendar entry.
- Hearth reads and sends no mail, and asks no provider for a mail scope.
- Refresh tokens are AES-256-GCM encrypted with `TOKEN_ENC_KEY`.
- The ICS feed sits behind a long random token, compared without early exit. An admin
  can replace it if the URL gets out; everyone subscribed then subscribes again.
- **Nothing runs unattended but the tidy-up.** `/api/tidy` takes only Vercel Cron's
  `CRON_SECRET`, compared in constant time, and refuses everyone while it is unset.
  It prunes old records and settles stale proposals; it touches no calendar, list or
  fact, and acts for no member.

## Development

```bash
npm run dev           # http://localhost:3000
npm test              # vitest
npm run test:coverage # vitest + coverage, thresholds at 98% (lines 98.5%, branches 96.5%)
npm run typecheck
npm run db:generate   # after editing lib/db/schema.ts; CI fails without it
```

Query-layer tests run against a real Postgres, in process, via PGlite. The harness in
`tests/helpers/db.ts` builds one database per test file with drizzle's migrator, the
one the deploy runs, so the migrations in `drizzle/` go in as they will in production.
Constraints, defaults and the claim-first updates that stop a proposal being accepted
twice behave exactly as they do on Neon. `lib/db/index.ts` exposes `__setDb` purely so that
instance can be swapped in.

To try a client against a local server, run `npm run dev`, sign in, make a key on Home
and point the client at `http://localhost:3000/api/mcp`.

## Licence

MIT
