# Alex

Alex is a personal executive assistant. It connects several Google accounts (personal and business), Slack, and a reMarkable tablet, and it handles email, scheduling and the tasks you hand it. It runs at `alex.ericandeva.com`.

**Ground rule:** Alex drafts and proposes, and you approve. Nothing is sent, booked or posted until you click approve.

## Status

| Phase | Scope | Status |
|---|---|---|
| 1 | Sign-in, connecting Google accounts (encrypted tokens), database, deployment | Done |
| 2a | Mail ingestion (Gmail push via Pub/Sub, polling fallback, 30-day backfill) and a combined inbox | Done |
| 2b | Approval queue and replies (plain text, sent only after you approve) | Done |
| 2c | AI triage (Haiku 5.5, advisory) and reply drafts on request (Opus 5.5), sent only after you approve; daily cost caps | Done |
| 2d | Composing new plain-text emails: you pick the account and type every recipient, tick each recipient to approve, with a daily cap on first-time recipients | Done |
| Phase 2 follow-ups | Three hardening batches after 2a–2d (approval and AI safety, link warnings, bounded link checks) | Done |
| 0 | Google OAuth publishing: public About, Privacy and Terms pages, and the app published unverified with every account reconnected ([SETUP §13](docs/SETUP.md)) | Done |
| H1 | Link-warning hardening (percent-encoded links inside links and other gaps) and docs fixes | Done |
| T | Tasks: to-dos with a date or date-and-time deadline in your time zone (set in Settings) and a priority, "Add task" from a thread, in-app reminders only (a badge and a banner) | Done |
| Signatures | Every email Alex sends (replies, AI drafts, new emails) gets a plain-text copy of the account's Gmail signature, with link addresses written out; shown on the approval page ([SETUP §15](docs/SETUP.md)) | Done |
| QR1 | Quick replies: short reply templates you write in Settings; one click on a conversation saves a reply (with your signature and the quote) for your approval ([SETUP §16](docs/SETUP.md)) | Done |
| QR2 | Suggested replies: on a conversation, "Suggest replies" asks Haiku 5.5 for up to 3 short replies (no links, addresses or long numbers); one click saves the one you pick for your approval ([SETUP §17](docs/SETUP.md)) | Done |
| Send as assistant | On an account where you turn it on, every reply, AI draft, suggestion and new email can be sent as your assistant (a Gmail "Send mail as" alias, checked with Gmail before every send) with the assistant's own signature, and AI text in the assistant's voice; quick replies stay yours ([SETUP §18](docs/SETUP.md)) | Done |
| Dismiss and Archive | On the Inbox and on a conversation: Dismiss hides it in Alex only; Archive also archives it in Gmail (your click is the approval; audited; Undo puts it back). A new incoming message brings either back, and a Dismissed tab lists both with Restore ([SETUP §19](docs/SETUP.md)) | Done |
| H2a | Approval-path hardening: content-free Server Action errors, Origin checks on the Accounts page, a timeout on Google token refresh, replies refused to a message in Trash or Spam, a re-check inside approve, and Undo/Restore that asks Gmail first and leaves messages now in Trash or Spam where they are ([SETUP §20](docs/SETUP.md)) | Done |
| H2b | AI-layer hardening: AI cost on retries and timeouts, what the AI sees, hidden characters, links in summaries, and warning nits | Planned |
| H2c | Send-as, sync, performance, docs and dev nits | Planned |
| C1 | Calendar, read side (formerly Phase 3): free/busy across accounts, agenda, pending invites, finding slots, proposing times in a reply | Planned |
| C2 | Calendar, write side: creating events with invites and answering invites, only through the approval queue | Planned |
| D | Delegation assistant: a typed request runs a Claude tool-use loop over Alex's data | Planned |
| S | Slack (formerly Phase 4): mentions, and replies through the approval queue | Planned |
| R | reMarkable (formerly Phase 5): handwriting turned into suggested tasks and proposed meetings | Planned |
| H3 | Sanitizer and dev-tooling nits | Planned |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and [docs/SETUP.md](docs/SETUP.md) to deploy.

## Stack

- Next.js 16 (App Router, TypeScript) on Vercel
- Postgres (Neon) with Drizzle ORM
- Google OAuth through [arctic](https://arcticjs.dev), with PKCE and state checks
- Tokens encrypted with AES-256-GCM at rest
- Claude API (`@anthropic-ai/sdk`), called from the app itself (Phase 2c: triage and reply drafts; optional, see [docs/SETUP.md](docs/SETUP.md) section 11)

## Local development

```bash
npm install
cp .env.example .env          # fill in values; generate a key with: npm run gen:key
npm run db:migrate            # apply migrations to DATABASE_URL
npm run dev                   # http://localhost:3000
```

Mail sync runs on a cron in production. Locally it is polling only; trigger it by hand (see [docs/SETUP.md](docs/SETUP.md) section 6):

```bash
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/gmail-sync
```

Checks:

```bash
npm run typecheck
npm test                                   # unit tests
TEST_DATABASE_URL=postgres://... npm test  # also runs the Postgres tests (they wipe that database)
npm run build
```
