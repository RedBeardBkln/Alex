# Deploying Alex

This guide sets up one Google OAuth client, a Neon Postgres database and a Vercel project, and serves the app at `alex.ericandeva.com`.

> Google's and Vercel's consoles change often. The menu names below were accurate when this guide was written, but they may have moved.

## 1. Google Cloud project

1. Go to https://console.cloud.google.com and create a project, for example `alex`.
2. Under **APIs & Services → Library**, enable **Gmail API**, **Google Calendar API** and **Google Drive API**.
3. Under **Google Auth Platform**, which some older consoles call **OAuth consent screen**, set:
   - **Audience:** user type **External**, publishing status **Testing**.
   - **Test users:** add *every* Google account you'll sign in with or connect. While the app is in Testing, only listed test users can complete the Google sign-in.
   - **Data access / scopes:** add these:
     - `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`
     - `https://www.googleapis.com/auth/gmail.modify`
     - `https://www.googleapis.com/auth/calendar.readonly`
     - `https://www.googleapis.com/auth/calendar.events`
     - `https://www.googleapis.com/auth/drive.file`
4. Under **Clients**, create an OAuth client of type **Web application** with these **Authorized redirect URIs**:
   - `https://alex.ericandeva.com/api/auth/google/callback`
   - `https://alex.ericandeva.com/api/accounts/google/callback`
   - `http://localhost:3000/api/auth/google/callback` (local development)
   - `http://localhost:3000/api/accounts/google/callback` (local development)
5. Copy the **client ID** and **client secret**.

**About Testing status:** while the app is in Testing, Google expires each account's refresh token 7 days after you grant consent. Alex shows a "reconnect by" date on each account, and reconnecting takes one click. To get out of the 7-day limit, section 13 publishes the app **In production without verification**, which Google allows for apps with a limited audience (fewer than 100 users, who click through an "unverified app" warning). Whether Google then grants `gmail.modify` and keeps the tokens past 7 days can only be checked live; section 13 has the checks and the way back to Testing. Full verification, which includes a paid third-party security assessment for restricted scopes such as `gmail.modify`, isn't part of this.

A business account on Google Workspace has another option. You can create a separate OAuth client in that Workspace's own Cloud project, with user type **Internal**. It isn't subject to the 7-day limit, but it only works for accounts in that domain. Alex doesn't support more than one OAuth client yet. Ask if you want it.

## 2. Database (Neon on Vercel)

1. In Vercel, open **Storage** (or the Marketplace), add **Neon Postgres**, and connect it to the project.
2. Make sure the project has a `DATABASE_URL` environment variable containing the **pooled** connection string.
3. From your machine, apply the schema:
   ```bash
   DATABASE_URL='<the pooled connection string>' npm run db:migrate
   ```
   Repeat this whenever a PR adds files under `drizzle/`.

## 3. Vercel project

1. Import `RedBeardBkln/alex` into Vercel. The framework preset is Next.js, and the defaults are fine.
2. Set these environment variables for Production:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | Pooled Neon connection string (step 2) |
   | `APP_URL` | `https://alex.ericandeva.com` |
   | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | From step 1 |
   | `ALEX_ALLOWED_EMAILS` | Comma-separated Google emails allowed to sign in, e.g. your personal and business addresses |
   | `ALEX_ENCRYPTION_KEY` | Output of `npm run gen:key`. Back it up somewhere safe: if it's lost, every account has to be reconnected. |
   | `GOOGLE_OAUTH_TESTING_MODE` | `true` while the Google app is in Testing; `false` once it's published (unset means `true`) |

3. Deploy.

## 4. Subdomain

1. In the Vercel project, go to **Settings → Domains**, add `alex.ericandeva.com`, and note the DNS record Vercel shows. It's usually a `CNAME` for `alex`.
2. Add that record wherever DNS for `ericandeva.com` is managed. This doesn't change the main site.
3. Wait until Vercel shows the domain as valid; it issues the HTTPS certificate on its own.

## 5. First run

1. Open `https://alex.ericandeva.com` and choose **Sign in with Google** with an address listed in `ALEX_ALLOWED_EMAILS`.
2. Click **Connect personal Google account** or **Connect business Google account** for each account, and leave every permission ticked.
3. Click **Test connection** on each account to confirm Gmail and Calendar respond.
4. To check the deployment itself, open `/api/health`. It returns `{"ok":true}` when the database is reachable.

## 6. Mail ingestion (Phase 2a)

Alex pulls INBOX mail from every connected Google account into its database: first a 30-day backfill per account, then only new mail. Gmail push notifications arrive through Google Cloud Pub/Sub, and a cron job polls every 5 minutes as a fallback. Ingestion only reads mail. It never sends, labels, archives or marks anything read. (Replies are sent only after you approve them in the queue; see section 9. Archiving a conversation in Gmail happens only when you click **Archive** on it in Alex; see section 19.)

Mail ingestion works with polling alone. Without the Pub/Sub steps below, new mail shows up within about 5 minutes instead of within seconds.

### 6.0 Database migration (do this first)

**Run this before merging the Phase 2 branch to `main`, because merging deploys to production.** Without the new tables, the Accounts page, the Inbox and the cron jobs fail as soon as the new code is live. The migration only adds tables (`drizzle/0001_mail_ingestion.sql`); it doesn't change Phase 1 tables, so it is safe to apply while the current version is still running.

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 6.1 Pub/Sub topic (Google Cloud Console)

Do all of this in the **same Google Cloud project as the OAuth client**. Gmail rejects a topic in a different project.

1. Under **APIs & Services → Library**, enable the **Cloud Pub/Sub API**.
2. Go to **Pub/Sub → Topics → Create topic**. Name it, for example, `gmail-push`, and untick "Add a default subscription". The full name is `projects/<PROJECT_ID>/topics/gmail-push`.
3. Open the topic, go to **Permissions → Add principal**, enter `gmail-api-push@system.gserviceaccount.com`, and give it the role **Pub/Sub Publisher**. This is Google's own service account that delivers Gmail notifications.

### 6.2 Push authentication

Pub/Sub signs every push request with an OIDC token for a service account you choose. Alex checks the token's signature, issuer, audience and service-account email, and rejects anything else.

1. Go to **IAM & Admin → Service Accounts → Create service account**, for example `alex-pubsub-push`. It needs no roles. Its email looks like `alex-pubsub-push@<PROJECT_ID>.iam.gserviceaccount.com`.
2. Under **IAM & Admin → IAM**, tick "Include Google-provided role grants", and make sure `service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com` has **Service Account Token Creator**. Grant it if it's missing.
3. Whoever creates the subscription in the next step needs permission to act as that service account (`iam.serviceAccounts.actAs`, included in **Service Account User**). Project owners already have it.

### 6.3 Push subscription

1. Go to **Pub/Sub → Subscriptions → Create subscription** and set:
   - **Topic:** `gmail-push`
   - **Delivery type:** Push
   - **Endpoint URL:** `https://alex.ericandeva.com/api/gmail/push`
   - **Enable authentication:** ticked, with the service account from 6.2
   - **Audience:** set it explicitly to `https://alex.ericandeva.com/api/gmail/push`
   - Leave payload unwrapping off (wrapped delivery, the default).
   - **Expiration period:** Never expire. The default is 31 days: a subscription with no activity (such as a successful push) for that long is deleted, and push stops.
2. The equivalent `gcloud` command is:
   ```bash
   gcloud pubsub subscriptions create gmail-push-alex \
     --topic=gmail-push \
     --push-endpoint=https://alex.ericandeva.com/api/gmail/push \
     --push-auth-service-account=alex-pubsub-push@<PROJECT_ID>.iam.gserviceaccount.com \
     --push-auth-token-audience=https://alex.ericandeva.com/api/gmail/push \
     --expiration-period=never
   ```
3. **Already created it?** Set the expiration on the existing subscription, either in the Console (the subscription → **Edit** → **Expiration period** → never expire) or with:
   ```bash
   gcloud pubsub subscriptions update gmail-push-alex --expiration-period=never
   ```
   If push does stop, mail still arrives through the 5-minute `gmail-sync` cron, just later.

### 6.4 Vercel environment variables

Add these for Production after the migration in 6.0, then **redeploy**. Vercel reads `CRON_SECRET` when it builds the cron jobs, so a redeploy is required after setting or changing it.

| Name | Value |
|---|---|
| `GMAIL_PUBSUB_TOPIC` | `projects/<PROJECT_ID>/topics/gmail-push` |
| `PUBSUB_PUSH_AUDIENCE` | `https://alex.ericandeva.com/api/gmail/push` (exactly the audience from 6.3) |
| `PUBSUB_PUSH_SERVICE_ACCOUNT` | The service account email from 6.2 |
| `CRON_SECRET` | Letters and digits only, at least 16 characters. Generate one with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` |

If `PUBSUB_PUSH_AUDIENCE` or `PUBSUB_PUSH_SERVICE_ACCOUNT` is missing, the push endpoint answers 503. If `GMAIL_PUBSUB_TOPIC` is missing, Alex doesn't register a Gmail watch, so no notifications are sent. In both cases mail still arrives through the 5-minute poll. If `CRON_SECRET` is missing or too short, the cron endpoints answer 401 and nothing syncs, so set it first.

### 6.5 Database migration

Done first, in step 6.0.

### 6.6 Check it's running

1. In the Vercel project, open **Settings → Cron Jobs** and check both jobs are listed: `/api/cron/gmail-sync` every 5 minutes and `/api/cron/gmail-watch` daily at 06:17 UTC.
2. The cron routes run for up to 300 seconds (`maxDuration = 300`), which needs fluid compute on the Pro plan. To check what a deployment was given, run `vercel inspect <deployment-url> --json` and look for a function timeout of 300.
3. Open the Accounts page. Each Google account shows its mail status: the backfill phase and progress, the last sync time and any error. The accounts that were already connected start their backfill on the next cron run. A busy account takes about an hour.
4. Open **Inbox** in the top bar.

### 6.7 Local development

Local development uses polling only, because Pub/Sub can't reach `localhost`. Leave the three Pub/Sub variables empty, set a `CRON_SECRET` in `.env`, and trigger a sync by hand:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/gmail-sync
```

Email HTML is rendered at ingest in a background worker. Its bundle, `.alex-build/render-worker.mjs`, is built automatically by `npm run build` and `npm test` (or by hand with `npm run build:worker`). `npm run dev` (`scripts/dev.mjs`) builds it, rebuilds it whenever a file it includes changes (the log shows `render worker rebundled`) and starts `next dev`. A worker that is already running keeps the old code until it is replaced, so restart `npm run dev` to test a sanitizer edit end to end; flags after `--` are passed to `next dev`, for example `npm run dev -- --port 3001`. If it is missing, HTML mail is stored as plain text and re-rendered by a later cron run once the worker is available.

Line endings: `.gitattributes` (`* text=auto eol=lf`) makes Git check out every text file with LF, even where `core.autocrlf=true` is set (Git for Windows sets it system-wide). The repository itself already stores LF, so a new clone doesn't need anything. A working copy made before this file existed may still have CRLF files and needs a one-time refresh: deleting the tracked files and checking them out again. This has already been done for the owner's working copy. For any other old working copy, run it in Git Bash (not PowerShell). It discards uncommitted edits to tracked files, so commit or stash first. `git status` can't see edits to files marked `assume-unchanged` or `skip-worktree`, so first check that `git ls-files -v` lists no file with a lowercase first letter (assume-unchanged) and `git ls-files -t` lists none starting with `S` (skip-worktree). Then run it only behind the clean-tree guard: `test -z "$(git status --porcelain)" && git ls-files -z | xargs -0 rm -- && git checkout -- .` (if the tree isn't clean, the guard fails and nothing is deleted). If it stops halfway (for example because a running dev server holds a file), stop the server and run `git checkout -- .` to restore the tracked files.

Disconnecting an account stops its Gmail notifications and deletes all of its stored mail. If you disconnect while an AI draft or triage is running, nothing is saved for it, you land on the Inbox with a note saying so, and the call still counts in AI usage. If the delete itself fails, the error is shown and `account.disconnect_failed` is audited; try again.

### 6.8 After merging: check the render worker in production

No preview check is needed, and none of these steps involves Preview environment variables: don't copy production secrets into Preview.

After the merge deploy, wait for the first `gmail-sync` cron run (at most 5 minutes). In the Vercel project's **Logs**, find the line `gmail-sync renders` for that run. It lists content-free counts by kind and reason, printed by Node as, for example, `gmail-sync renders { html: 12, none: 3 }`. Vercel's log viewer may show the object differently (not verified); the check is to find the `gmail-sync renders` prefix and look for `html`. At least one `html` entry means the render worker is running in production. The line only appears when a run processed mail, so if there's none yet, send one of your connected addresses a short HTML email and check the next run.

If you only see `text:worker_unavailable`, the worker bundle didn't reach the function. Check that the build log shows `render worker bundled` (from `prebuild`).

**Fail-safe:** nothing is lost while the worker is missing or broken.
- HTML mail is stored and shown as plain text in the meantime, flagged "still being prepared".
- Those rows are stored without a sanitizer version, so the re-render step of a later cron run converts them to HTML once the worker works.
- `mail.render_worker_unavailable` is recorded once in the audit log.

## 7. Optional: remove email addresses from old audit entries

Since phase-2a-followups, the `login`, `login.denied`, `account.connected` and `account.disconnected` audit entries no longer store an email address (`login.denied` keeps only the domain). Entries written before that still have an `email` key in `detail`. Nothing changes them automatically, and no migration touches them.

Removing the addresses from those old entries is **optional, manual and destructive**: it permanently changes the historical record, and it can't be undone. It's your call. If you do it, run it yourself against the production database (for example in the Neon SQL editor), never from a script or an agent.

1. Count the entries that still hold an address. This only reads:

   ```sql
   SELECT action, count(*) AS entries
   FROM audit_log
   WHERE action IN ('login', 'login.denied', 'account.connected', 'account.disconnected')
     AND detail ? 'email'
   GROUP BY action
   ORDER BY action;
   ```

2. Remove the `email` key from exactly those entries, inside a transaction:

   ```sql
   BEGIN;

   UPDATE audit_log
   SET detail = detail - 'email'
   WHERE action IN ('login', 'login.denied', 'account.connected', 'account.disconnected')
     AND detail ? 'email';
   ```

3. The `UPDATE` reports how many rows it changed. If that equals the total from step 1, run `COMMIT;`. Otherwise run `ROLLBACK;`, and nothing is changed.

Only the `email` key is removed; every other field and every other entry is kept.

## 8. Approval queue (Phase 2b): database migration

**Run this before merging Phase 2b to `main`, because merging deploys to production.** Without the new table, the app layout (the Queue badge), the queue pages and the cron's reconcile step fail as soon as the new code is live. The migration only adds three enum types and the `approval_items` table with its indexes (`drizzle/0002_approval_queue.sql`). It doesn't change any existing table, so it is safe to apply while the current version is still running. Apply 0001 first if it isn't applied yet (section 6.0); `npm run db:migrate` applies whatever is missing, in order.

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

No new environment variables and no new Google scopes are needed: `gmail.modify`, which every connected account already granted, is one of the scopes `messages.send` accepts.

## 9. Using the approval queue

- Open a thread in **Inbox** and click **Reply** or **Reply all**. The reply always goes out from the account that received the thread; the form shows it, and it can't be changed. Recipients are plain addresses, one per line. **Save for approval** creates a pending item; nothing is sent.
- **Queue** (top bar; the badge counts pending items and items needing attention) lists pending, needs-attention (not sent, outcome unknown) and done items.
- On an item, check the From account, every recipient, the subject and the whole message, read any warnings, then click **Approve and send**. If the thread has messages newer than the one you're replying to, tick "I've seen the new messages" first. If more arrive while the page is open, approving shows the page again with a note; read them, tick the box and approve again.
- **Not sent** (for example the account needs reconnecting, or Gmail refused it): edit it or click **Approve and send again**. Each attempt needs your click.
- **Outcome unknown** (Gmail didn't confirm, for example a timeout): Alex never resends it on its own. It looks for the message in Gmail on every 5-minute cron run and on **Check again**. If it can't be found after 30 minutes, check Gmail's Sent folder yourself, then use **Mark as not sent** if it really isn't there, and approve it again if you still want to send it.
- **New email (Phase 2d):** click **Compose** (top bar, or the button on Inbox).
  - **Pick the account to send from.** None is preselected; accounts that need reconnecting can't be picked.
  - Type the To and Cc addresses yourself: plain addresses, one per line, no names. An internationalised domain must be typed in its `xn--` form. There is no Bcc. The subject and the message can't be empty. **Save for approval** creates a pending item; nothing is sent.
  - On the item, **tick the box next to every recipient**, then click **Approve and send**. Alex refuses to send unless every recipient is ticked. Check any "First time" badge (an address Alex hasn't seen in your mail) and any internationalised-domain warning.
  - **Daily limit on first-time recipients:** at most `EMAIL_NEW_RECIPIENTS_PER_DAY` (default 10) first-time recipients can be approved per UTC day, across new emails **and replies**. In a reply, addresses already on the message you're replying to don't count (unless that message is in Spam or Trash), so only recipients you add count. Disconnecting an account doesn't reset the day's count. When the limit is reached the item stays pending ("Today's limit … resets at 00:00 UTC"); wait until then, or raise the value in Vercel (section 12.2) and redeploy. An item with more first-time recipients than the whole daily limit says so ("This email has N first-time recipients; the daily limit is X…") and can never be approved as it is: remove some recipients, or raise the limit. There is no override button.
  - The account can't be changed by editing: cancel and compose again. After it is sent, the conversation appears in Alex at the next sync (up to 5 minutes), linked from the queue item as **Open the conversation**. It isn't listed in Inbox until someone replies.

## 10. Live send check (on production, right after merging Phase 2b)

**Where and when (owner decision, 2026-11-19):** you run this check yourself on production (`https://alex.ericandeva.com`), right after the Phase 2 merge has deployed and migration 0002 is applied (section 8), **before any reply is sent to anyone else**.

- No preview deployment is used for it, and none is needed.
- No production secrets are copied anywhere (not into Preview, a local `.env` or chat).
- The first approved send goes **only to another of your own connected accounts**. Until every step below has passed, don't approve a reply to a third party.

The automated tests use a fake Gmail, so these behaviours of the real Gmail API are **not verified** until you run this check:

1. Pick two of your own connected accounts (A and B). Using Gmail itself, send a short plain-text email from B to A **with a non-ASCII character in its subject**, for example `Café test`. Wait for it to appear in Alex's Inbox under account A (within seconds with push, at most 5 minutes with the cron).
2. In Alex, open that thread, click **Reply**, type a short message and save it. **Keep the default subject** (`Re: Café test`) unchanged: changing it could itself break threading, and the default already tests the non-ASCII encoding.
3. On the queue item, check the screen shows From = account A, To = **only** account B's address (no Cc), the subject and the full text. Click **Approve and send**. Expect "Sent." and a Gmail message id.
4. In Gmail, check:
   1. In account B's inbox, the reply is in the same conversation as the original. In account A's Sent folder, it is in the same conversation too.
   2. The reply's From is account A's address.
   3. In account B, open the reply and choose **Show original**. Its `Message-ID` equals the one Alex generated. To see the one Alex generated, run this read-only query yourself in the Neon SQL editor: `SELECT message_id_header FROM approval_items ORDER BY created_at DESC LIMIT 1;`. (If Gmail replaced it, automatic reconciliation of "Outcome unknown" items can only work through ingestion, and you would resolve the rest by hand.)
   4. The non-ASCII subject displays correctly in both accounts.
5. The sent reply appears in the thread in Alex at the next 5-minute cron run. Gmail's push watch covers INBOX only, so no push notification arrives for the SENT copy.
6. Optional: click **Approve and send** again on the same item (or reload and resubmit the form). Expect "This item changed or was already handled", and no second email in Gmail.

Report the result of each step to the tester; until then the pipeline records these as "not verified live".

### 10.1 New message check (Phase 2d)

Run this on production right after the Phase 2 merge has deployed and migration 0004 is applied (section 12.1), **after the reply steps above have passed and before any new message to a third party**. Same rules as above: no preview deployment, no secrets copied anywhere, and the first new message goes only to another of your own connected accounts.

1. Click **Compose**. Check that **no account is preselected**. Pick account A and type **only account B's address** in To. Use a **unique** subject with a non-ASCII character, for example `Café compose test <today's date>`, and a short body. Save.
2. On the queue item, check:
   - From is A, the To list is exactly B, there is no Cc, and it says "No Bcc".
   - B has **no** "First time" badge (it is one of your own accounts).
   - Approval is refused until B's box is ticked. Optionally, approve without ticking it (if your browser lets you) and expect "Tick every recipient… Nothing was sent."
   - Tick the box and click **Approve and send**. Expect "Sent." and a Gmail message id.
3. In Gmail, check:
   - B receives it as a **new** conversation, not grouped into an older one.
   - Its From is A's address.
   - **Show original**: the `Message-ID` equals `message_id_header` (the same read-only SQL as step 4.3 above), and there is no `In-Reply-To` or `References` header.
   - The subject displays correctly.
   - A's Sent folder has it.
4. In Alex:
   - The message appears in Inbox under account B (normal ingestion).
   - Within about 5 minutes, the queue item shows **Open the conversation** for account A, and that thread opens with the sent message.
   - The conversation is **not** listed in Inbox under account A (it is sent-only until a reply arrives).
   - The queue item stays "Sent".
5. Optional cap check, **only to an address you control that is not a connected account**:
   - Set `EMAIL_NEW_RECIPIENTS_PER_DAY=0` in Vercel (Production), redeploy, compose to that address and open the queue item. Before approving, it already shows the warning "This email has 1 first-time recipient; the daily limit is 0, so it can't be sent as it is, on any day…". Tick the box and approve it anyway: expect the same text as the notice, and nothing arrives in that mailbox.
   - Then remove the variable (or set it back) and redeploy.
   - If you have no such address, skip this; the cap is then recorded as not verified live.

Report the results to the tester; until then the pipeline records them as "not verified live".

## 11. AI triage and reply drafts (Phase 2c)

Alex uses the Claude API for three things:
- **Triage:** Haiku 5.5 labels recent inbox mail with a category, a needs-reply flag and a one-line summary. This is advisory only: nothing is hidden or moved.
- **Drafts:** Opus 5.5 writes a reply's body text, but only when you click **Draft reply with AI**. The draft becomes a pending queue item. Recipients, account, subject and threading are set by Alex, and nothing is sent until you approve it.
- **Suggested replies (QR2):** Haiku 5.5 suggests up to three short replies, but only when you click **Suggest replies**; one click saves the one you pick as a pending queue item. See section 17.
- **The assistant's voice (send-as-assistant):** on an account where sending as your assistant is on, drafts and suggestions can be written as the assistant instead of you. See section 18.

Without an API key every AI feature is off and the app shows "AI not configured". Everything else works as before.

### 11.1 Database migration (before merging)

**Run this before merging Phase 2c to `main`.** Migration `drizzle/0003_ai.sql` only adds things:
- the value `ai` to the `approval_source` type
- three new enum types
- the tables `mail_triage` and `ai_calls`

It changes no existing column or row.

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 11.2 API key (Anthropic Console)

1. In the [Anthropic Console](https://platform.claude.com/), create an API key for Alex.
2. In Vercel, under **Settings → Environment Variables**, add `ANTHROPIC_API_KEY` for **Production** only. Paste it there directly: never into the repo, a file, a ticket or chat, and never into Preview.
3. Optionally, override the daily caps with the `AI_*` variables listed in `.env.example`. The defaults (owner decision) are:
   - triage: 400 calls and $0.50 a day
   - drafts: 25 calls and $3.00 a day
   - suggested replies (QR2): 50 calls and $0.20 a day
   - $3.50 a day overall

   A cap pauses that feature until midnight UTC.

### 11.3 Spend limit (Anthropic Console), as an external backstop

In the Anthropic Console, set a **monthly spend limit** for the organization or workspace that owns the key, for example about $110 (the $3.50 daily cap × 31). Alex's caps are estimates from a price table; the Console limit is enforced by Anthropic. When Anthropic answers that a spend limit is reached, Alex pauses AI triage and drafts for the rest of the UTC day.

### 11.4 Smoke check (owner-run, from your own terminal)

This sends **one fixed synthetic email**, never real mail, through the same request builders the app uses: one Haiku triage call and one Opus draft call.
- It has no database access.
- It prints only the stop reason, the token usage and the estimated cost, never model output.
- It confirms that the API accepts Alex's request shape.

1. Open a terminal in the repo.
2. Set the key in that shell only, for example with `read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY` in bash (type or paste the key at the hidden prompt). Don't put it in a file.
3. Run:

   ```bash
   node --experimental-strip-types scripts/ai-smoke.mjs
   ```

4. Expect two lines (`triage:` and `draft:`; since QR2 a third, `suggest:`, see section 17.3; since send-as-assistant two more, `draft-assistant:` and `suggest-assistant:`, see section 18.4). Each should show `stop_reason=end_turn`, non-zero `input` and `output`, and a small `cost_estimate`: roughly $0.001 for triage, a few cents for the draft.
5. Close the shell (or run `unset ANTHROPIC_API_KEY`).

Run `node --experimental-strip-types scripts/ai-smoke.mjs --dry-run` first if you only want to see that the requests build (no key, no call).

Tell the tester the two lines. If a call fails with `status=400`, the request shape needs changing, and the AI features must stay off (leave `ANTHROPIC_API_KEY` unset in Production) until it is fixed.

### 11.5 After merging: check AI on production

There is no preview deployment for this, and no production secret is copied anywhere. You do this on production, after the merge has deployed, migration 0003 is applied (11.1) and `ANTHROPIC_API_KEY` is set in Production (11.2).

1. **Triage:** wait for the next `gmail-sync` cron run (at most 5 minutes) after a new email arrives. In **Inbox**, recent threads show a category chip and a one-line summary, and the **Needs reply** tab lists the ones marked as needing a reply. Every thread is still listed under **All**.
2. **AI usage** (top bar): today's triage calls, tokens and estimated cost appear, and stay well under the caps.
3. **Draft:** open a thread from **one of your own other connected accounts**, click **Draft reply with AI** and wait (up to about a minute).
   - The queue item opens with the "AI draft" badge and "Written by AI (Opus 5.5); check every line".
   - From, To, Cc and the subject are the normal reply defaults.
   - Read the whole text and any warnings (new recipient, invisible characters, links not in the thread).
   - **What the links warning can't do:** it only flags links that appear nowhere in the thread. If the sender put a phishing link in their own email and the AI repeats it, the warning stays silent, because that link is "in the thread". It also doesn't flag a link on **any subdomain of a domain that already appears in the thread**: for example, if the thread mentions a big hosting or document platform, a link to anyone's site or file on a subdomain of that platform counts as "in the thread". Check every link in an AI draft yourself, whatever the warnings say.
     - What counts as a link: web links (also written without slashes or with backslashes, such as `https:example.test`), bare domains (including the domain of an email address, and forms with a port, `?`, `#` or a word and colon in front, such as `example.test:8080` or `Link:example.test`), links with any other scheme (`ftp://`, `smb://` and so on), `://` with an odd or look-alike scheme in front, links starting with `//`, and bare IPv4 addresses (an IP counts as known only if exactly that IP is in the thread). Every link in a word is checked, so a link hidden after another one (`https://known.test/?next=https://other.test`) is flagged too. It doesn't check other schemes without `//` (such as `javascript:` or `data:`; a domain after them still counts as a bare domain), bare IPv6 addresses, single-word hosts such as `localhost:3000`, or links that are percent-encoded twice (`%253A%252F%252F`). A four-part version number such as `1.2.3.4` is flagged too, because it looks like an IP, and so are glued forms such as `file.txt:12`.
     - **Always flagged, even if the thread mentions them:** network-share links (a word starting with two slashes of which at least one is a backslash, such as `\\host\share`, also after quotes or punctuation such as `“\\host\share”` or `:\\host`, or right after an `=`, such as `href=\\host\share`; `file:` followed by `/` or `\`; `smb:` followed by `/` or `\`), the Windows handler schemes `search-ms:`, `search:` and `ms-…:` (such as `ms-msdt:`), and any other scheme of two or more letters followed by two slashes of which at least one is a backslash (such as `onenote:\\host\share`; a one-letter drive such as `C:\\` doesn't count). A network-share link is also flagged after a soft hyphen, an invisible character or a blank filler character (`at`, a soft hyphen, then `\\host\share`). A file-share link in a reply from your account is almost never legitimate.
     - Also checked: `//host` right after an `=` (such as `href=//other.test/x`), and domains whose last part is in punycode (`xn--…`, such as `example.xn--p1ai`; a bare domain counts only if that last part is typed in ASCII). A web link to such a domain (`http://example.xn--p1ai/`) is now flagged only if that domain isn't in the thread; before, it was always flagged.
     - A link inside a known link's path or query that has no real host (`https://known.test/x?next=http://localhost:3000`, `…?u=myapp://open`) no longer flags the whole link. Hosts inside it still count, also when more query text is glued on (`…?next=https://other.test&v=1` checks `other.test`, and so do `…?next=https://known.test@other.test&v=1`, `…?next=https://other.test&email=a@known.test` and `…?next=https://known.test@other.test&e=x@known.test`, also with an `=` before the `@`, as in `…?next=https://known.test=1@other.test&e=x@known.test`; a percent-encoded `@`, `%40`, is always flagged), and the always-flagged forms above still flag.
     - **Percent-encoded links:** each part of a link between `?`, `&` and `#` (the first part too, with the address and path) is also read once percent-decoded, the way web frameworks usually decode a query value. So `https://known.test/?u=https%3A%2F%2Fother.test`, `…?next=http://other.test%2F@known.test` (also with `%5C`, `%3F` or `%23` before the `@`), `…?next=https://other.test%26x@known.test` and `https://known.test/r/https%3A%2F%2Fother.test` all check `other.test`, and the always-flagged forms above are flagged in decoded form too. A host found only by decoding counts as known if the thread has it in plain or encoded form, so a draft that repeats an encoded link from the thread stays quiet; a host that the thread mentions only in encoded form doesn't make a plain link to it known. Decoding happens once: a doubly encoded link isn't checked, but `%2540` (an encoded `%40`) is always flagged. Decoded text is read roughly the way a web address is: encoded tabs and line breaks are dropped, spaces, other control characters and `+` at the start of a part or right after `=` are skipped, and the part is cut at the next encoded space. So a file name in a link (`…/My%20File.pdf`) isn't flagged as the domain `file.pdf`, while `…?u=%20https%3A%2F%2Fother.test` and `…?u=%0Ahttps%3A%2F%2Fother.test` still check `other.test`. A link after a space that follows other text in the same part (`…?u=x%20https%3A%2F%2Fother.test`) isn't checked.
     - **A second warning for the whole word:** when one of these newer checks finds something before the link that is shown (for example `ab:\\x/https://known.test/`), the whole word is also listed as a flagged link, so the warning shows the part that caused it.
     - **Very long threads:** only the newest part is checked: at most 262,144 characters of each stored body field (text, rendered text, rendered HTML) and 2,097,152 characters in total, newest emails first, cut only between words. Headers and subjects have their own limit: at most 16,384 characters of each one and 262,144 in total, newest emails first, also cut only between words (the new-recipient warning still reads whole headers). When the thread was cut, the page says so ("This thread is very long, so only its newest part was checked…"). A cut can only add warnings: a link that appears only in an older email may be flagged.
     - Not checked: bare domains with a non-ASCII last part (`example.рф`), a fullwidth colon (`https：//…`), and a number-only host after an odd scheme (`_://3405803785/`).
   - **Cost limits per draft:** everything the model sees from each email (sender, date, subject, body text and the formatting around them) is capped: 6,000 characters per email and 30,000 per thread, newest emails first; older emails beyond that are left out. Subjects are cut to 300 characters, dates to 100 and sender addresses to 254. Triage sees one email within 6,000.
     - The reserved estimate ($0.448 per draft, $0.0013 per triage) assumes at most about one token per character. Ordinary text uses far fewer. Unusual scripts or symbols could use more, so a draft on a thread built for it could cost somewhat more than the estimate: up to about $0.69 if they took 3 tokens per character. Alex can't check this exactly (Anthropic doesn't document tokens per character).
     - The estimate also allows 2,000 tokens for Alex's own instructions. The smoke run on 2026-11-20 measured about 1,584 for a draft and 1,539 for triage; a long instruction of your own (up to 2,000 characters) can take a draft slightly over that, by a fraction of a cent.
     - Successful calls are recorded at the usage Anthropic returns; the estimate is only used while a draft is running and for a call that fails without returning usage. Keep the Console spend limit (11.3) set as the hard backstop.
4. Approve it only if it is to your own account, as in the section 10 check. Otherwise reject it. Don't approve an AI draft to a third party until steps 1–3 have worked.
5. **Anthropic Console:** the Usage page shows the calls, and the cost is in line with Alex's AI usage page.

Report the results to the tester; until then the pipeline records live AI behaviour as "not verified".

## 12. Composing new messages (Phase 2d)

How to use it is in section 9; the production check is section 10.1. No new Google scopes are needed (`messages.send` accepts `gmail.modify`).

### 12.1 Database migration (before merging)

**Run this before merging Phase 2d to `main`.** Apply 0001–0003 first if they aren't applied yet (sections 6.0, 8 and 11.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0004_compose.sql` only adds things:
- the value `outbound` to the `mail_fetch_source` type (additive; not used in the same migration)
- the nullable column `approval_items.new_recipient_count`
- the table `approval_recipient_charges` (what each approval charged against the daily first-time-recipient cap; it keeps counting after an account is disconnected)
- the check constraint `approval_items_new_message_shape_chk` (an `email.send` item without threading has no thread or parent; every existing item is a reply, so it passes)

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 12.2 Environment variable (optional)

| Variable | Default | Meaning |
|---|---|---|
| `EMAIL_NEW_RECIPIENTS_PER_DAY` | `10` | First-time recipients (addresses Alex hasn't seen in your mail) that can be approved per UTC day, across new emails and replies. `0` means none. Empty or invalid means `10`. |

Set it in Vercel (Production) only if you want a different limit, then redeploy.

## 13. Publishing the Google app (Phase 0)

This gets the Google app out of Testing, so refresh tokens no longer expire after 7 days. The app is published **In production without verification**. Google allows that for apps with a limited audience (fewer than 100 users); each user clicks through a "Google hasn't verified this app" screen when connecting. Google's console only enables **Publish app** once the Branding page has a home page, a privacy policy and a terms of service link. Alex serves those as public pages: `/about`, `/privacy` and `/terms`.

**What `GOOGLE_OAUTH_TESTING_MODE` does.** It only changes the Accounts page. When it's `true`, each account shows "Google test mode: reconnect by <date>" (7 days after consent), and after that date it shows "Reconnect needed" even if the token still works. When it's `false`, there's no deadline, and only an account Google has actually rejected (for example after a revoked or expired token) shows "Reconnect needed". It changes nothing in the Google sign-in request, the scopes or the token handling. **Unset means `true`**, so it has to be set to `false` explicitly.

Tokens granted while the app was in Testing are expected to keep their 7-day expiry (Google's docs don't say otherwise). That's why every account is reconnected once, **after** publishing (step 7).

1. **After merge and deploy:** in a private browser window, open `https://alex.ericandeva.com/about`, `/privacy` and `/terms`. Each should load without signing in. `/` should still go to the sign-in page.
2. **Fill in the contact first,** if it wasn't done before merging: the `OWNER_CONTACT` constant in `src/app/(public)/site-info.ts` is what the pages show as the contact. Change `LAST_UPDATED` in the same file whenever the privacy policy or terms text changes.
3. **Google Auth Platform → Branding:**
   - App name `Alex`.
   - User support email: pick from the drop-down.
   - **No logo.** Uploading one makes Google verify the app before it's shown.
   - Application home page `https://alex.ericandeva.com/about`.
   - Application privacy policy link `https://alex.ericandeva.com/privacy`.
   - Application terms of service link `https://alex.ericandeva.com/terms`.
   - Authorized domains: make sure `ericandeva.com` is listed, and add it if not. Google says to add authorized domains before the URLs.
   - Developer contact email.
   - Save.
4. **If the console asks for domain verification:** verify `ericandeva.com` in Google Search Console with a Google account that is an owner or editor of the Cloud project. A Domain property is verified with a DNS TXT record, added wherever DNS for `ericandeva.com` is managed. Add a **new** TXT record; never edit or replace an existing TXT record (it usually holds SPF, and overwriting it breaks the domain's mail). This doesn't affect the main site. Skip this step if the console doesn't ask.
5. **Google Auth Platform → Audience → Publish app**, then confirm.
   - **Before publishing,** check that `ALEX_ALLOWED_EMAILS` in Vercel (Production) lists only your own addresses. Publishing removes Google's test-user gate: anyone with a Google account can then complete Google's sign-in for Alex, and the allow list is the only thing that keeps them out.
   - After publishing, refused sign-ins from strangers appear in the activity log as `login.denied` rows (they record only the email domain). That's expected, not an incident.
   - Don't click "Prepare for verification" or submit anything for verification.
   - If a "Verify branding" button appears, ignore it. Verification only matters for showing the app name and logo.
   - If Publish stays disabled or Google asks for verification, stop and tell the main session.
6. **Vercel → Project → Settings → Environment Variables:** set `GOOGLE_OAUTH_TESTING_MODE` to `false` for Production. The value must be exactly lowercase `false`: `False` or an empty value breaks most of the app. The signed-in pages, the cron jobs, the Google sign-in and connect routes and the server actions all read the configuration and fail; only the static `/about`, `/privacy` and `/terms` pages keep working. `/login` still loads when you aren't signed in, but signing in fails, and `/api/health` reports the database as unreachable even though it's fine. Don't delete it: unset means `true`. Then redeploy, so the new value is used.
7. **Reconnect every Google account** from the Accounts page (Reconnect, or Connect personal/business).
   - Expect Google's "Google hasn't verified this app" screen. Before clicking through it, check that the address bar shows `accounts.google.com` and that the screen names Alex's own app. Then choose **Advanced**, then the option to continue to the app's domain, then tick **every** permission. (Google's exact link wording wasn't verified.)
   - Sign-in only asks for name and email. Google's docs don't say whether it shows the warning screen too.
8. **Check:**
   - No account shows a "reconnect by" date.
   - **Test connection** works on each account.
   - About 8 days later, check that each account is still Active. That is the live check that production tokens don't expire after 7 days.
9. **Workspace account:** if connecting a Google Workspace account fails with an "access blocked" or admin-policy message, that Workspace's admin restricts third-party apps. The admin can mark Alex's OAuth client as **Trusted** under Admin console → Security → Access and data control → API controls → Manage App Access. If the console allows it, limit the setting to your own user or organizational unit. **Never set up domain-wide delegation**: Alex doesn't need it, and it would let the client act for every user in the domain. (These Admin console options weren't verified.) If you aren't the admin, ask them, or leave that account disconnected. An account in Google's Advanced Protection Program may block non-Google apps altogether.
10. **Fallback, if Google refuses `gmail.modify` for the unverified published app:**
    - Audience → **Back to testing**.
    - Make sure every account is still a test user.
    - Set `GOOGLE_OAUTH_TESTING_MODE=true` and redeploy.
    - Reconnect, and go back to weekly reconnects.
    - Tell the main session. Full verification (including the paid security assessment) is a separate decision.
11. **Keep the pages current:** if Alex starts using Google data in a new way (for example Calendar events in a later phase), update `/privacy` **before** that ships, and change `LAST_UPDATED`. That PR's plan must list it.

## 14. Tasks (Phase T)

Tasks live in Alex's own database: there's no Google Tasks sync, no new Google scope, no new environment variable or secret, no cron job and no Google Cloud Console step. Reminders appear only inside the app (a badge on **Tasks** in the top bar and a line on the Accounts page); Alex doesn't email or notify you.

### 14.1 Database migration (before merging)

**Run this before merging Phase T to `main`.** Every signed-in page reads the new `users.time_zone` column, and the top bar counts tasks, so the new code fails on every signed-in page until the migration is applied. Apply 0001–0004 first if they aren't applied yet (sections 6.0, 8, 11.1 and 12.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0005_tasks.sql` only adds things, so the code already deployed keeps working after it:
- three enum types: `task_status`, `task_priority` and `task_source`
- the nullable column `users.time_zone` (no default, so the table isn't rewritten) and its length check `users_time_zone_len_chk`
- the table `tasks`, with its foreign keys (`user_id` cascades; `source_account_id` and `source_thread_id` are set null when the account or thread is deleted), six check constraints and six indexes (three of them partial)

It changes no existing column, type or row.

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 14.2 Set your time zone

After the merge has deployed, open **Settings** (top right), pick your zone (or click **Use this browser's zone**, which only fills in the form), and click **Save**. Until you do, Alex uses UTC for deadlines and for what counts as "today", and the Tasks page says so.

A task with a date and a time keeps the zone it was entered in, even if you change the setting later. If you travel and want such a task in your new zone, choose None for its deadline and save (the pre-filled date and time can stay), then enter it again.

Time-zone names and daylight-saving rules come from the server's Node.js ICU data. The tests were written against tzdata 2026a; the Vercel runtime's version wasn't checked.

## 15. Email signatures

Every email Alex sends gets a plain-text copy of the Gmail signature of the sending account's own address (see "Signatures" in `docs/ARCHITECTURE.md`). Alex reads it with the Gmail permission the accounts already granted (`gmail.modify`), so there's no new scope, no reconnect, no new environment variable or secret, and no Google Cloud Console step.

### 15.1 Database migration (before merging)

**Run this before merging to `main`.** Saving any reply or new email, the Accounts page, the thread page's reply form and every approval-queue item page read the new table, so the new code fails there until the migration is applied (the sync's signature read also fails, but that is caught and logged). Apply 0001–0005 first if they aren't applied yet (sections 6.0, 8, 11.1, 12.1 and 14.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0006_account_signatures.sql` only adds things, so the code already deployed keeps working after it:
- one enum type: `signature_state`
- the table `account_signatures`, with its two foreign keys (both cascade: to the account and to the user) and four check constraints

It changes no existing table, column, type or row.

Git Bash:

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

PowerShell, in one window (see "Connection strings left in PowerShell's history" in section 20.1):

1. Run this line on its own first. It keeps the connection string out of PowerShell's history file for this window only; nothing visible happens and the prompt comes back:

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

2. Then run this line, with the connection string between the single quotes. You see `[✓] migrations applied successfully!` at the end and the prompt comes back. Then close the window.

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

### 15.2 After merging: live checks

These are the only proof of the parts that couldn't be tested without Gmail.

- **(a) The read works with the current grant.** Within about 5 minutes of the deploy (one cron run), each Google account's card on the Accounts page shows a signature line ("from Gmail, checked …", "none set in Gmail", "not found for this address" or "too long to add"), not "not read yet". If a card says "Couldn't read it at the last check (http_403…)", the `gmail.modify` grant isn't enough after all: stop and tell the developer. Open "Show the signature Alex adds" and compare it with the signature in Gmail's settings; if you have several signatures in Gmail, note which one Alex shows (Google doesn't document which one the API returns).
- **(b) One signature, in the right place.** Approve a reply (with the quoted text included) and a new message to one of your own addresses. Each should arrive with exactly one signature, after a blank line below your text, before the quoted text, with link addresses written after the link text in `<…>`. This also checks something the API documentation doesn't say: whether Gmail adds a signature of its own to mail sent through the API. If a message arrives with two signatures, stop and tell the developer.
- **(c) Changes reach Alex.** Change the signature in Gmail. Within about 5 minutes the Accounts page shows the new text (longer while a backfill, resync or re-render is using each sync run's whole time budget: those runs skip the read and keep the last copy), and an item that was waiting for approval from before the change shows "Your Gmail signature has changed since this was saved". Edit and save it to use the new one.

Items that were already in the queue before this change have no signature and are sent without one; their page says so, and editing and saving one adds the current signature.

## 16. Quick replies (QR1)

Quick replies are short reply templates you write on **Settings**; on a conversation, one click saves a normal reply for your approval (see "Quick replies (QR1)" in `docs/ARCHITECTURE.md`). They live in Alex's own database: there's no new Google scope, no reconnect, no new environment variable or secret, no Google Cloud Console step, and nothing new is sent to Claude.

### 16.1 Database migration (before merging)

**Run this before merging to `main`.** The new code reads and writes the new `approval_items.origin` column and the new table, so until the migration is applied these fail: saving any reply, AI draft or new email; the queue list and every queue item page (and so approving, editing, rejecting and cancelling); the executor and the cron's reconcile step; the Settings page; and the thread page. Apply 0001–0006 first if they aren't applied yet (sections 6.0, 8, 11.1, 12.1, 14.1 and 15.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0007_quick_replies.sql` only adds things, so the code already deployed keeps working after it (its inserts leave `origin` null, which the new check allows):
- one enum type: `approval_origin` (`template`, `ai_draft`, `ai_suggestion`; the last is unused until QR2)
- the nullable column `approval_items.origin` (no default, so the table isn't rewritten) and the check constraint `approval_items_origin_source_chk` (every existing row has `origin` null, so it passes)
- the table `reply_templates`, with its foreign key to the user (cascades), three check constraints and one index

It changes no existing column, type or row.

Git Bash:

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

PowerShell, in one window (see "Connection strings left in PowerShell's history" in section 20.1):

1. Run this line on its own first. It keeps the connection string out of PowerShell's history file for this window only; nothing visible happens and the prompt comes back:

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

2. Then run this line, with the connection string between the single quotes. You see `[✓] migrations applied successfully!` at the end and the prompt comes back. Then close the window.

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

### 16.2 After merging: live check

The automated tests use a fake sender, so this is the only check against Gmail.

1. Open **Settings**, and under **Quick replies** add one (for example the title "Not interested" and the text "Not interested, but thank you anyway.").
2. Open a conversation in one of your own accounts whose newest visible message came from **another of your own addresses** (so the reply goes only to you). Under **Quick replies**, click the button.
3. The approval page opens. Check that it shows the "Quick reply" badge, the template's text, then the account's signature (or the "No signature" line), then the quoted message, and that To is the address you expect. Nothing has been sent yet.
4. Approve it, and check that the email arrives in that other account with the text, signature and quote, in the same conversation.

## 17. Suggested replies (QR2)

On a conversation, **Suggest replies** makes one Claude Haiku 5.5 call over that conversation and shows up to three short replies as text; clicking **Use this reply** under one saves a normal reply for your approval (see "Suggested replies (QR2)" in `docs/ARCHITECTURE.md`). It uses the same `ANTHROPIC_API_KEY` as triage and drafts (section 11.2): there's no new Google scope, no reconnect, no new secret and no Google Cloud Console step. Without the key the section says "AI not configured".

### 17.1 Database migration (before merging)

**Run this before merging to `main`.** The new code reads the new table on every thread page, and every daily-cap check names the new `suggest` purpose, so until the migration is applied these fail: the thread page, the AI usage page, "Suggest replies", and every AI triage and draft call (their cap check runs first). Apply 0001–0007 first if they aren't applied yet (sections 6.0, 8, 11.1, 12.1, 14.1, 15.1 and 16.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0008_reply_suggestions.sql` only adds things, so the code already deployed keeps working after it:
- the value `suggest` in the `ai_purpose` enum type
- the table `reply_suggestions` (the latest set of suggestions per conversation), with four foreign keys (all cascade: to the user, the account, the conversation and the message the suggestions answer), one check constraint, one unique index and one index
- the unique index `ai_calls_in_flight_uidx` on `ai_calls` (at most one call in flight per user, conversation and purpose). The existing `ai_calls_draft_in_flight_uidx` stays.

It changes no existing column, type or row. Building the new index reads `ai_calls`, which is small; no existing row breaks it (the code already deployed never has two drafts in flight for one conversation).

Git Bash:

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

PowerShell, in one window (see "Connection strings left in PowerShell's history" in section 20.1):

1. Run this line on its own first. It keeps the connection string out of PowerShell's history file for this window only; nothing visible happens and the prompt comes back:

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

2. Then run this line, with the connection string between the single quotes. You see `[✓] migrations applied successfully!` at the end and the prompt comes back. Then close the window.

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

### 17.2 Daily caps (optional)

Suggested replies have their own daily cap (owner decision): 50 calls and $0.20 a day, inside the $3.50 overall cap. To change it, set `AI_SUGGEST_MAX_CALLS_PER_DAY` and `AI_SUGGEST_MAX_USD_PER_DAY` in Vercel (Production), as for the other `AI_*` caps in section 11.2. Empty or invalid values mean the defaults. A cap pauses suggestions until midnight UTC, and the AI usage page shows today's suggestions against the cap.

### 17.3 Smoke check (owner-run, before setting it live)

The automated tests use fake providers, so this is the only check that the API accepts the new request. Run the smoke script exactly as in section 11.4. It now prints three lines: `triage:`, `draft:` and `suggest:`. The `suggest:` line should show `stop_reason=end_turn`, non-zero `input` and `output`, and a `cost_estimate` of roughly $0.001.

If the `suggest:` line fails with `status=400`, the request shape needs changing: tell the developer. Until it is fixed every "Suggest replies" click fails with "AI suggestions failed; try again later." and is recorded at $0; drafts and triage are not affected. If it shows `stop_reason=max_tokens`, tell the developer too (the output limit may need raising).

### 17.4 After merging: live check

1. Open a conversation in one of your own accounts whose newest visible message came from **another of your own addresses** (so the reply goes only to you). Under **Suggested replies (AI)**, click **Suggest replies**. Within about 30 seconds, up to three short replies appear. None should contain a link, a web or email address, or a long number.
2. Click **Use this reply** under one. The approval page opens. Check that it shows the "AI suggestion" badge and the line "Suggested by AI (Haiku 5.5); check it before approving.", the suggestion's text, then the account's signature (or the "No signature" line), then the quoted message, and that To is the address you expect. Nothing has been sent yet.
3. Approve it, and check that the email arrives in that other account with the text, signature and quote, in the same conversation.
4. Open **AI usage** and check the "Suggestions" line counts the call.
5. Optionally, try a conversation in another language and note whether the suggestions are useful; Alex drops any suggestion with something that looks like a link or a number of 7 or more digits (also when split by spaces, dashes, dots or brackets), so a conversation about dates or phone numbers may get fewer suggestions, or none.

## 18. Send as your assistant

On an account where you set it up and turn it on (the business account), every reply, Reply all, AI draft, AI suggestion set and new email offers a choice: send as you (the default) or as your assistant. Sending as the assistant uses the assistant's own address (an alias of your mailbox) with the assistant's first name, adds the assistant's signature (first name, "title, company name", website; written by you on **Settings**, no AI mention), and AI text is written in the assistant's voice. Quick-reply templates always send as you. See "Send as the assistant" in `docs/ARCHITECTURE.md`.

There's **no new Google scope and no reconnect**: Alex only reads the alias's entry in Gmail's "Send mail as" list with the `gmail.modify` access every account already granted, and it never changes Gmail settings. There's no new environment variable or secret.

What Google doesn't document, and these steps check live: that Gmail sends an API message from an accepted "Send mail as" alias when Alex sets it as the From address, whether Gmail adds the alias's own reply-to address to such a message or signature to a reply sent as the assistant (a new email checked 2026-12-06: not added), and whether a Workspace alias reads as "accepted". Alex fails safe: it sends as the assistant only when Gmail lists the alias as accepted when you save or check it, when you approve (the stored state), and again in a live check right before each send. Otherwise nothing is sent.

### 18.1 Set up the alias in Google Workspace and Gmail

1. **Google Workspace Admin console** (admin.google.com), signed in as an admin: **Directory > Users**, click your own user (the business account), then **Add Alternate Emails** (Google's page linked below shows where it is). Type the assistant's address (the alias) and save. Google says this can take up to 24 hours to work (https://support.google.com/a/answer/33327). Don't create a separate user or mailbox for the assistant: replies to the alias must arrive in this mailbox, which is the one Alex reads.
2. **Gmail** (the business account, in a browser): the gear icon > **See all settings** > **Accounts** > **Send mail as** > **Add another email address**. A small window opens.
   - **Name**: the assistant's first name.
   - **Email address**: the alias.
   - Keep **Treat as an alias** ticked (so replies arrive in this inbox; https://support.google.com/a/answer/1710338). Don't untick it.
   - Continue. If Gmail asks for an outgoing mail (SMTP) server, stop and tell the developer: Alex expects a Workspace alias of this mailbox (step 1), sent through Gmail's own servers.
   - If Gmail says it sent a confirmation email, it arrives in this same inbox: open it and click the link (https://support.google.com/mail/answer/22370).
3. Still under **Send mail as**, the alias is now listed. Leave its **reply-to address** empty and don't make it the default address: Alex chooses the sender per email itself. You may give the alias its own Gmail signature (Gmail settings > **General** > **Signature**, then choose the alias address for it) for emails you write as the assistant directly in Gmail. Emails Alex sends as the assistant use only the assistant's signature from **Settings** in Alex: a live check on 2026-12-06 showed Gmail doesn't add the alias's Gmail signature to a new email Alex sends. 18.4 still checks for exactly one signature, because a reply sent as the assistant hasn't been checked live yet.

### 18.2 Database migration (before merging)

**Run this before merging to `main`.** The new code reads the new table on every reply, AI draft, suggestion and compose save, on the thread page, the compose page, every queue item page and Settings, and reads the new column on every thread page, so until the migration is applied these fail. Apply 0001–0008 first if they aren't applied yet (sections 6.0, 8, 11.1, 12.1, 14.1, 15.1, 16.1 and 17.1); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0009_send_as_assistant.sql` only adds things, so the code already deployed keeps working after it:
- the table `assistant_identities` (one row per connected account where you set up the assistant), with two foreign keys (both cascade: to the account, so Disconnect deletes it, and to the user), nine check constraints (among them: it can only be turned on while its alias check says "verified") and one unique index (an alias can't be set up on two of your accounts)
- the column `reply_suggestions.sender` (`me` or `assistant`, default `me`) with its check constraint. Existing suggestion sets read as `me`. A constant default doesn't rewrite the table.

It adds no enum value and changes no existing column, type or row.

PowerShell, from the repo folder (the same steps as for earlier migrations):

1. Copy the **pooled** connection string (the value of `DATABASE_URL` in Vercel, section 2). Don't paste it anywhere except the command in step 3.
2. In PowerShell, run this line first, to keep the connection string out of PowerShell's history file. Nothing visible happens and the prompt comes back. It applies to this window only; do step 3 in the same window (see "Connection strings left in PowerShell's history" in section 20.1):

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

3. In the same window, run this one line, with the connection string between the single quotes:

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

4. You see `drizzle-kit migrate` start, a few lines about the config file and the driver, then `[✓] migrations applied successfully!`, and the prompt comes back. The last part of the line (`Remove-Item Env:DATABASE_URL`) removes the connection string from that PowerShell window again; don't skip it. Then close the window.
5. If you see an error instead, don't run it again and don't change anything in Neon: copy the error message (it contains no password) and tell the developer.

Git Bash, if you prefer it:

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 18.3 Turn it on in Alex (after merging)

1. Open **Settings**. At the bottom, under **Send as your assistant**, there's one block per Google account. Use the block for the **business account**; leave the others empty.
2. Fill in:
   - **Assistant's address**: the alias from 18.1.
   - **First name**: the assistant's first name (letters, spaces, `.`, the apostrophes `'` and `’`, and `-` only).
   - **Title**: starts as "Executive Assistant"; keep or change it.
   - **Company name** and **Website** (for example `example.com` or `https://example.com`).
   - **How your assistant refers to you**: how AI drafts written as the assistant should name you (for example your first name, or a title and surname; the same characters as the first name).
3. Click **Save and check**. Alex asks Gmail once. You see "Assistant settings saved and checked with Gmail" at the top, and in the block one of:
   - "Gmail lists this address as a verified send-as address of this account": go on to step 4.
   - "Gmail says this address is waiting for verification": click the link in the confirmation email (18.1, step 2), then **Check again**. If Gmail's settings show the address as ready but Alex still says "waiting for verification", stop and tell the developer (Google may not report Workspace aliases as "accepted"; Alex won't loosen this on its own).
   - "This address isn't in this account's 'Send mail as' list in Gmail": check 18.1 step 2, then **Check again**.
   - "That's this account's own address": use the alias, not the account's address.
   - "The last check couldn't be completed": a temporary problem; **Check again** later. Any result shown above it, and its "checked" time, are from the last check that did complete.
4. Check the signature preview under the form: three lines (first name; title, company name; website). Edit the fields and **Save and check** again if needed.
5. If a warning about **Treat as an alias** or a **reply-to address** appears at the top (only after a check where Gmail found the alias: verified or waiting for verification), fix it in Gmail (18.1 steps 2–3), then **Check again**. Alex doesn't block on these, but replies to the assistant may not reach Alex otherwise, or Gmail may add a reply-to.
6. Click **Turn on**. Alex asks Gmail once more and the block says **On**.

**Turn off** stops new emails from being sent as the assistant (items already waiting can't be approved until you edit them to send as you, or turn it back on). **Remove** (with the tick) deletes the assistant settings for that account. Disconnecting the account also deletes them.

### 18.4 After merging: live checks

The automated tests use a fake Gmail, so these are the only checks against Gmail. Send only to **another of your own addresses** until all of them pass.

1. **Check result**: in Settings the business account's block says "Gmail lists this address as a verified send-as address of this account" and **On** (18.3).
2. **New email as the assistant**: **Compose**, pick the business account, choose **My assistant** under "Send as", write to your other address, **Save for approval**. The approval page shows From as the assistant's first name and the alias in bold, "Sent as your assistant, from the Business account …", the "As your assistant" badge, the assistant's signature under the message and "Includes your assistant's signature (from Settings)." Approve it. In your other mailbox, check: it's from the assistant's first name and the alias; exactly **one** signature (the assistant's); and in **Show original**, no `Reply-To:` header. If any of these is wrong, turn the assistant off in Settings and tell the developer.
3. **Reply as the assistant**: in your other mailbox, reply to that email. In Alex, open the conversation in the business account (after the next sync, up to 5 minutes; this also checks that replies to the alias reach Alex's Inbox), click **Reply**, choose **My assistant**, save and approve. Check that it lands in the same conversation in both mailboxes.
4. **Sent copy**: after the next sync, the sent reply appears in the conversation in Alex.
5. **Blocked when off**: save another reply as the assistant (don't approve it), then **Turn off** in Settings. Approve the item: it's refused with "Sending as your assistant is turned off or no longer verified for this account. Nothing was sent." Turn the assistant back on afterwards, or cancel the item.
6. **AI smoke** (owner-run, from your own terminal, as in section 11.4): the script now prints five lines; `draft-assistant:` and `suggest-assistant:` use a fixed sample identity. Both should show `stop_reason=end_turn`. Then in Alex, on a conversation in the business account, choose **My assistant** and click **Draft reply with AI**, and separately **Suggest replies** with **My assistant**: check that the text is written as the assistant, refers to you as you set in Settings, and doesn't mention AI. A set of suggestions made for the assistant is labelled "Suggested replies to send as your assistant." If the voice is wrong, tell the developer (the prompt wording is new and untested against the live API).

## 19. Dismiss and Archive

Each conversation in the Inbox (All and Needs reply) and the top of an opened conversation get two buttons:

- **Dismiss** hides the conversation in Alex only. Nothing changes in Gmail: it stays in the Gmail Inbox.
- **Archive** hides it in Alex and also archives it in that Gmail account (takes it out of the Gmail Inbox). Your click is the approval: there's no queue item. It's recorded in the audit log (`audit_log`), and the notice that follows offers **Undo**, which puts it back in the Gmail Inbox.

A new incoming message in a dismissed or archived conversation brings it back to the Inbox (your own replies don't). One exception: a message you send to yourself in an archived conversation lands in your Gmail Inbox, so it brings that conversation back too (a dismissed one stays hidden). A new **Dismissed** tab on the Inbox lists the conversations you dismissed or archived in Alex, each with **Restore** (for an archived one, Restore also puts it back in the Gmail Inbox, like Undo). Conversations you archive directly in Gmail aren't listed there; they leave Alex's Inbox at the next sync, as before. See "Dismiss and Archive" in `docs/ARCHITECTURE.md`.

There's **no new Google scope and no reconnect**: archiving uses Gmail's `messages.batchModify` with the `gmail.modify` access every account already granted, and only ever removes or adds the `INBOX` label. There's no new environment variable, secret or cron job. The public Privacy and About pages and the note on the Accounts page now say that Alex archives a conversation in Gmail only when you click Archive.

### 19.1 Database migration (before merging)

**Run this before merging to `main`.** The new code reads the new table on every Inbox page (All, Needs reply and Dismissed) and on every conversation page, so until the migration is applied these fail. Apply 0001–0009 first if they aren't applied yet (sections 6.0, 8, 11.1, 12.1, 14.1, 15.1, 16.1, 17.1 and 18.2); `npm run db:migrate` applies whatever is missing, in order. Migration `drizzle/0010_inbox_dismissals.sql` only adds things, so the code already deployed keeps working after it:
- one enum type: `thread_dismissal_kind` (`dismissed`, `archived`)
- the table `thread_dismissals` (one row per conversation you dismissed or archived in Alex: which of the two, when, the newest message time you saw, and for an archived one the Gmail IDs of the messages Alex took out of the Inbox), with three foreign keys (all cascade: to the conversation, to the account, so Disconnect deletes the rows, and to the user), two check constraints and one index

It changes no existing column, type or row.

PowerShell, from the repo folder (the same steps as for earlier migrations):

1. Copy the **pooled** connection string (the value of `DATABASE_URL` in Vercel, section 2). Don't paste it anywhere except the command in step 3.
2. In PowerShell, run this line first, to keep the connection string out of PowerShell's history file. Nothing visible happens and the prompt comes back. It applies to this window only; do step 3 in the same window (see "Connection strings left in PowerShell's history" in section 20.1):

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

3. In the same window, run this one line, with the connection string between the single quotes:

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

4. You see `drizzle-kit migrate` start, a few lines about the config file and the driver, then `[✓] migrations applied successfully!`, and the prompt comes back. The last part of the line (`Remove-Item Env:DATABASE_URL`) removes the connection string from that PowerShell window again; don't skip it. Then close the window.
5. If you see an error instead, don't run it again and don't change anything in Neon: copy the error message (it contains no password) and tell the developer.

Git Bash, if you prefer it:

```bash
DATABASE_URL='<the pooled connection string>' npm run db:migrate
```

### 19.2 After merging: live checks

The automated tests use a fake Gmail, so these are the only checks against Gmail. Google's documentation doesn't say in so many words that archiving through the API means removing the `INBOX` label, nor exactly how a reply brings an archived conversation back; steps 2 and 3 check both. Use conversations in one account that you can reply to from **another of your own addresses**. Report the results in the pull request.

1. **Dismiss**: click **Dismiss** on a conversation. It leaves Alex's Inbox and is listed under **Dismissed** with "Dismissed in Alex". In Gmail (in a browser) it is **still in the Inbox**, unchanged. Then click **Restore** on it on the **Dismissed** tab: it's back in Alex's Inbox, and still unchanged in Gmail.
2. **Archive and Undo**: click **Archive** on another conversation. Within a few seconds it's gone from the Gmail Inbox, and a Gmail search for `in:archive` finds it. In Alex it's under **Dismissed** with "Archived in Gmail". Click **Undo** in the notice (or **Restore** on the Dismissed tab): it's back in the Gmail Inbox and in Alex's Inbox.
3. **A reply brings an archived conversation back**: archive a conversation, then reply to it from your other address. Within a few minutes it's back in both the Gmail Inbox and Alex's Inbox, and no longer under **Dismissed**.
4. **A reply brings a dismissed conversation back**: dismiss a conversation, then reply to it from your other address. After the next sync (up to 5 minutes) it's back in Alex's Inbox.
5. **Archived directly in Gmail**: archive a conversation in Gmail itself. At the next sync it leaves Alex's Inbox and is **not** listed under Dismissed.
6. **Audit log**: `audit_log` has these entries for the steps above, with no subject, address or Gmail ID in them:
   - step 1: `thread.dismissed`, then `thread.restored`;
   - step 2: `thread.archive_requested`, `thread.archived`, `thread.unarchive_requested`, `thread.unarchived`;
   - step 3: `thread.archive_requested`, `thread.archived` (the reply that brings it back adds no entry);
   - step 4: `thread.dismissed` (the reply adds no entry);
   - step 5: none (archiving in Gmail itself isn't an Alex action).

   In the Neon SQL editor (read-only):

   ```sql
   select created_at, action, detail from audit_log where action like 'thread.%' order by created_at desc limit 50;
   ```

   Each `detail` holds only `threadId` (Alex's own ID), and where relevant `kind`, `messages` (a count) or `code`.

If anything differs (for example step 2 leaves the conversation in the Gmail Inbox), stop using Archive and tell the developer; Dismiss changes nothing in Gmail and can keep being used.

## 20. Approval-path hardening (H2a)

Mostly invisible changes; what you may notice:

- **Undo and Restore of an archived conversation ask Gmail first.** Before putting a conversation back in the Gmail Inbox, Alex reads each archived message's current labels from Gmail (a read-only `messages.get` with `format=minimal`: message ID and labels only, with the `gmail.modify` access every account already granted, so **no new scope and no reconnect**). Messages that are now in Gmail's Trash or Spam, or were deleted, are left where they are, and the notice says so. If Gmail can't be asked (an error, or no answer within 20 seconds), nothing is changed and the conversation stays archived. A conversation with more than 100 archived messages can't be restored from Alex (move it back in Gmail instead). A message moved to Trash in the few seconds between Alex's check and the change can still be put back in the Inbox: Gmail has no "only if" form of the change.
- **A reply to a message that is now in Trash or Spam is refused** ("This thread or message is no longer available."), for typed replies, quick replies and AI drafts.
- **The Privacy page** now says Undo puts back "only those" messages (it said "exactly those"), with a new "Last updated" date.
- The Accounts page's Label, Disconnect and Test connection buttons now also check that the request comes from Alex's own address (as the other buttons already do), and a failed action logs no data, only the error's type and database code.

There's no new environment variable, secret, cron job or Google setting. See "Approval queue", "Dismiss and Archive" and "Security model" in `docs/ARCHITECTURE.md`.

### 20.1 Database migration (before merging)

**Run this before merging to `main`.** Migration `drizzle/0011_approval_threading_check.sql` replaces one check constraint on `approval_items` (`approval_items_new_message_shape_chk`) with a slightly stricter one: an email item whose saved content has no `threading` field at all can't be linked to a conversation. Alex never saves such an item (the code already requires the field), so the check below should find none. It changes no column, type or row, and the code already deployed keeps working after it. Apply 0001–0010 first if they aren't applied yet (sections 6.0 to 19.1); `npm run db:migrate` applies whatever is missing, in order.

All steps are in Windows PowerShell, from the repo folder (`cd` into it first), all in **the same PowerShell window**. Steps 3 to 6 only read the database; step 7 changes it.

1. Copy the **pooled** connection string (the value of `DATABASE_URL` in Vercel, section 2). Don't paste it anywhere except the commands below.
2. **Keep the connection string out of PowerShell's history file.** Run this line. Nothing visible happens and the prompt comes back:

   ```powershell
   Set-PSReadLineOption -HistorySaveStyle SaveNothing
   ```

   It applies to this PowerShell window only, until you close it: the lines you type in it are no longer saved to the history file on disk (normally PowerShell saves every line you type there, connection string included). Do the remaining steps in this window, and close it at the end (step 10). Don't turn saving back on in this window: PowerShell would then save every line typed in it so far.
3. **Check first (read-only).** Run this line, with the connection string between the single quotes. Nothing visible happens and the prompt comes back:

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'
   ```

4. Paste the whole block below and press Enter. While you paste, PowerShell shows `>>` at the start of each line (it is waiting for the block to end at the `'@` line); that's expected. If the prompt still shows `>>` after the paste, press Enter once more. Copy it from the rendered page (GitHub or a Markdown preview): the `@'` and `'@` lines must start at the very beginning of the line, with no spaces before them.

```powershell
@'
import postgres from "postgres";
const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const [r] = await sql`select count(*)::int as n from approval_items where kind = 'email.send' and not (payload ? 'threading') and (thread_id is not null or parent_message_id is not null)`;
console.log("Rows that would block migration 0011:", r.n);
await sql.end();
'@ | node --input-type=module
```

5. After a second or two you see `Rows that would block migration 0011: 0` and the prompt comes back. **If the number isn't 0, stop here**: don't run the migration, run step 6, close the window, and tell the developer the number (it's a count, no data).
6. Remove the connection string from that PowerShell window again. Nothing visible happens:

   ```powershell
   Remove-Item Env:DATABASE_URL
   ```

7. **Migrate.** In the same window, run this one line, with the connection string between the single quotes:

   ```powershell
   $env:DATABASE_URL = '<the pooled connection string>'; npm run db:migrate; Remove-Item Env:DATABASE_URL
   ```

8. You see `drizzle-kit migrate` start, a few lines about the config file and the driver, then `[✓] migrations applied successfully!`, and the prompt comes back. The last part of the line (`Remove-Item Env:DATABASE_URL`) removes the connection string from that PowerShell window again; don't skip it.
9. If you see an error instead (in step 5 or step 8), don't run it again and don't change anything in Neon: copy the error message (it contains no password) and tell the developer. A failed migration changes nothing: all of it runs in one transaction.
10. Close the PowerShell window (type `exit` and press Enter, or close it). The window disappears; its history is gone with it.

If you prefer the Neon SQL editor for the check in steps 3 to 6, this read-only query must return 0:

```sql
select count(*) from approval_items where kind = 'email.send' and not (payload ? 'threading') and (thread_id is not null or parent_message_id is not null);
```

#### Connection strings left in PowerShell's history by earlier migrations

The migration steps in sections 15.1 to 19.1 (and section 20.1 before this note was added) didn't turn off PowerShell's history file, so PowerShell may have saved the line with the connection string (password included) in a plain text file in your Windows profile. To remove those copies:

1. Open a new Windows PowerShell window and run this line:

   ```powershell
   notepad (Get-PSReadLineOption).HistorySavePath
   ```

   Notepad opens the history file: a long list of commands you've typed in PowerShell, oldest first.
2. In Notepad, press **Ctrl+F**, search for `DATABASE_URL`, and delete each whole line that contains it. Search again until Notepad says it can't find it.
3. Press **Ctrl+S** to save, close Notepad, then close the PowerShell window.
4. Optional, extra safety: change the database password ("rotate" it). The old one then stops working wherever a copy of it survived (for example in a backup). If you do, the connection strings change: `DATABASE_URL` in Vercel must hold the new pooled one and Alex must be redeployed, or Alex stops working until it does. Ask the developer before doing this; the steps depend on how Neon is connected to Vercel, which the developer hasn't verified.

The Git Bash commands in sections 2 to 19 have the same issue: Git Bash saves typed lines to `.bash_history` in your user folder when the window closes. Use the PowerShell steps instead, or ask the developer how to clean that file.

### 20.2 After merging: live checks

The automated tests use a fake Gmail, so these are the only checks against Gmail. Report the results in the pull request.

1. **Restore after a message moved to Trash** (the main check):
   1. Archive a conversation that has at least two messages, in Alex.
   2. In Gmail (in a browser), open it and move **one** of its messages to Trash.
   3. **Without waiting for a sync**, click **Restore** on it on Alex's **Dismissed** tab (or **Undo** if the notice is still there).
   4. You should see "Restored. The conversation is back in the Inbox, in Gmail and in Alex. Messages from it that are now in Gmail's Trash or Spam, or were deleted, were left where they are." In Gmail the trashed message is **still in Trash**, and the rest of the conversation is back in the Inbox.
2. **Every message in Trash**: archive another conversation in Alex, move all of its messages to Trash in Gmail, then click **Restore**. You should see "Every archived message in this conversation is now in Gmail's Trash or Spam, or was deleted, …", nothing comes back to the Gmail Inbox, and the conversation is no longer listed under **Dismissed**.
3. **A normal Undo still works**: archive a conversation and click **Undo** right away. You see "Restored. The conversation is back in the Inbox (an archived one is back in the Gmail Inbox too)." and it's back in the Gmail Inbox.
4. **A reply to a message in Trash**: open a conversation in Alex and click **Reply** (don't save yet). In Gmail, move the message you're replying to (the newest one) to Trash, wait for the next sync (up to 5 minutes), then click **Save for approval**. You should see "This thread or message is no longer available." and nothing is added to the queue.
5. **Audit log** (Neon SQL editor, read-only):

   ```sql
   select created_at, action, detail from audit_log where action like 'thread.%' order by created_at desc limit 20;
   ```

   Step 1 shows `thread.unarchive_requested` with `skipped: 1`, then `thread.unarchived`; step 2 shows `thread.restored` with `messages: 0`. No subject, address or Gmail ID appears.

If step 1 puts the trashed message back in the Inbox, or Restore shows "Alex couldn't check with Gmail …" every time, tell the developer; Archive itself is unchanged.
