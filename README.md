# 🗒️ Cove

**Cove** is a self-contained, **encrypted** meeting-notes application that runs locally with a
one-click launcher — and is ready to be hosted remotely later. It has **zero
runtime dependencies** (Node core only), so the whole folder can be copied to
any machine with Node.js and started immediately.

The central idea: **each new daily note is seeded with the ongoing notes from
the most recent note in the same workspace**, while the meeting-specific notes
stay behind. Tasks live at the **workspace** level (Todoist-style, with due
dates, priorities, and recurrence) and surface on each note as **Overdue &
Today** and **Upcoming**.

---

## Quick start (one click)

You need [Node.js](https://nodejs.org) v18 or newer. Then:

- **macOS / Linux:** double-click `start.sh` (or run `./start.sh` in a terminal)
- **Windows:** double-click `start.bat`
- **Any platform:** `npm start` (equivalently `node server.js`)

`start.sh` (and `start.bat`) launches the server **detached in the background**
and waits until it's answering, so you can **close the terminal/window** and Cove
keeps running. To stop it, run `./stop.sh` (`stop.bat` on Windows); to reload it
in place (e.g. after `git pull`), run `scripts/restart.sh`. They all delegate to
one cross-platform engine, `scripts/cove.js`, which finds the running process via
the instance's lock file and stops it gracefully (SIGTERM, then a forced kill
only if needed).

Your browser opens at **http://127.0.0.1:3000**. On first run you set a
**passphrase** that encrypts all your data. There is no account and no cloud —
everything stays on your machine.

> ⚠️ The passphrase is never stored. If you forget it, the data cannot be
> recovered — that is the point of encryption at rest.

**Start Cove automatically at login (macOS):** run
`scripts/macos-service.sh install` — it registers a launchd agent that starts
Cove at login and restarts it if it stops. See
[`docs/macos-startup.md`](docs/macos-startup.md) for that plus exactly how Cove
behaves through sleep / lid-close.

---

## Features

| Area | What it does |
|------|--------------|
| **Workspaces** | Notes are grouped into **General** plus any workspaces you create. Empty workspaces show a landing page with tips instead of an auto-created note. |
| **Daily & scratch notes** | **New Daily** starts a note that carries your ongoing notes forward from the last **daily** note. **New scratch note** is a clean Meeting Notes page for a quick jot — it never affects the ongoing thread. |
| **Sections** | Overdue & Today · Upcoming · Ongoing Notes · Meeting Notes. Scratch notes show only Meeting Notes. |
| **Tasks (Todoist-style)** | One unified module for to-dos **and** reminders. Each task is **workspace-level** with a **due date** (defaults to today if you don't set one), **priority (P1–P4)**, and optional **recurrence** (daily / weekdays / weekly / monthly / every-N-days). The note view shows your workspace's **Overdue & Today** and **Upcoming** tasks; complete one and it rolls forward if it repeats, or crosses out **on the note it was completed on** (never on future notes). ⏭ skips a single occurrence. |
| **Quick-add (no LLM)** | Type naturally — `email Sam tomorrow p1 every Friday` — and the due date, priority, and repeat are parsed locally (deterministic, no model calls), with pickers to adjust. |
| **Ongoing Notes** | Rich text that **copies into the next daily note**. |
| **Re-date a note** | Click a note's date to pre-/post-date it — label one you forgot yesterday or prep tomorrow's. Changes the **displayed date only**; the carry-forward order (by creation) is untouched, so the running thread never rewires. |
| **Meeting Notes** | Rich text that is **not** copied over. |
| **Rich text** | Bold, italic, underline, strikethrough, bullet & numbered lists, headings, links, and **inline images** you can **resize** (drag the corner handle, or `+`/`-`) and **paste or drag-and-drop** straight in. |
| **Attachments** | Attach files (up to 20 MB) to a note; stored encrypted. |
| **Titles** | Auto-titled with the date, with an optional specific title. |
| **Global search** | Search across every note in every workspace. |
| **Resizable task lists** | Long **Overdue & Today** and **Upcoming** lists scroll at a capped height (so they don't push the page down); drag the grip below either to resize both, double-click to reset — the shared size is persisted. |
| **Tasks page** | One view of every open task across all workspaces, **grouped by due date** (overdue → today → upcoming → no date) and, within a day, by priority then workspace. Complete a task or click its workspace badge to jump there. |
| **Completed history** | An **Open / Completed** toggle on the Tasks page. Completed shows finished tasks **grouped by completion date** (newest first), with **text search**, a **date-range** picker (7/30/90 days, this month/year, all time, or custom), and **workspace** + **priority** filters. Reopen a task or delete it from here. |
| **Meeting recording** | Record your **mic** and the **other side** (shared tab/system audio) mixed into **one `.wav` file** (encrypted like any attachment), with an optional near-live transcript — timestamped and labeled **You** vs **Them** — in its own area below your notes. |
| **Screen recording** | **🖥 Screen** records the shared screen/window/tab video with its system audio (+ your mic) to one `.webm` video, saved as an encrypted attachment. |
| **Sort notes** | Sort the sidebar by **Created / Modified / Name**, ascending or descending (persisted). |
| **Biometric unlock** | Optionally re-unlock with **Touch ID / Windows Hello / a device passkey** after your session times out, instead of retyping your passphrase (per-device, opt-in; passphrase still required elsewhere). |
| **Inbox (Slack → tasks)** | Message yourself (Slack via Zapier / Make / a Cloudflare Worker) → a file lands in `DATA_DIR/inbox/` → the app turns it into a task (badged **📥**) in the target workspace, even if the Mac was asleep. See [`docs/slack-inbox.md`](docs/slack-inbox.md). |
| **Slack agenda (→ out)** | Post your due &amp; overdue tasks to a Slack channel via an Incoming Webhook — on demand or auto-daily (Settings → Slack). |
| **Favorites** | Star notes; find them in the ★ Favorites view. |
| **Tags** | Tag notes and filter search with `tag:name`. Click a tag to open a **cross-workspace tag view** of every note carrying it. |
| **Tag bookmarks** | Bookmark a tag to pin it to a sidebar section that's visible in **every** workspace. Creating a note from a tag view auto-applies the tag and asks which workspace to put it in. |
| **Templates** | Reusable meeting templates that seed the **Meeting Notes** section of new notes — ships with **1:1**, **Team standup**, **Project update**, and **Interview**, and you can add your own. Ongoing notes still come from the previous note. Set a per-workspace default or pick one from **New ▾**. |
| **Trash** | Deleted notes go to Trash and can be restored for 30 days before permanent removal. |
| **Move / duplicate** | Move a note to another workspace, or duplicate it. |
| **Export / print** | Export a note to **PDF (print), HTML, Markdown, or JSON**. |
| **Export for AI** | Export a whole **workspace** or a **tag** as clean Markdown to upload to ChatGPT / Claude as knowledge — as one combined file (with a table of contents and open tasks) or a ZIP with one file per note. |
| **Image text (OCR)** | Paste or attach a screenshot and Cove reads its text **on-device** (via a bundled, offline Tesseract engine — nothing is uploaded) so the image turns up in search. Toggle it off in Settings. |
| **AI meeting summary** | **Opt-in.** Configure a summary endpoint (a **local** LLM to stay private, or a cloud provider) and a **✨ Summarize** button turns a note's notes + transcript into a short summary and a list of **action items** you can add as tasks in one click. The API key is stored encrypted server-side; hidden until configured. |
| **Import** | Upload a previously exported JSON / HTML / Markdown note into a workspace. |
| **Encrypted backup** | Download a single encrypted backup file of everything; restore on a fresh install. Bulk-export a whole workspace as a ZIP (HTML/MD/JSON). |
| **Version history** | Every note keeps automatic snapshots (up to 20); view and restore any earlier version. |
| **Live sync** | Changes to the data directory (e.g. from another device via a synced folder) refresh open notes in real time; save conflicts can be resolved by keeping both copies. |
| **Note links & backlinks** | Link between notes (`⧉` in the editor); each note shows what links to it. Rich text also supports **tables** and **/slash commands**. |
| **Deep links** | Each note has a shareable `#note/<id>` link (**⋯ → Copy link to note**); a page refresh reopens the same note instead of jumping to the newest. |
| **User manual** | A full in-app manual at `/manual.html` (also linked from **?** Help and **⋮ → User manual**), theme-matched and available offline. |
| **Offline / installable** | Ships as a PWA — installable, with an offline app shell. **Offline-safe edits:** a save that can't reach the server is parked on-device and retried on reconnect (with a *save pending* indicator and a close-tab warning) so edits are never silently lost; a *new version — reload* prompt appears when a fresh app shell takes over. |
| **Mobile layout** | Responsive shell: below ~760px the note list becomes a **☰ drawer**, the search bar drops to its own row, row actions stay tappable (not hover-only), and inputs don't trigger iOS zoom. |
| **Security** | AES-256-GCM **envelope encryption at rest**, scrypt key derivation, **passphrase change + recovery key**, CSRF tokens, session auth with idle auto-lock, CSP + anti-clickjacking headers, login rate-limiting. |

---

## Working off Google Drive / Box / Dropbox

All data lives in one directory, chosen with the `DATA_DIR` environment
variable. Point it at a cloud-sync folder to keep an **encrypted** copy synced:

```bash
# macOS / Linux
DATA_DIR="/Users/you/Google Drive/Cove" ./start.sh
DATA_DIR="/Users/you/Dropbox/Cove"      ./start.sh
```

```bat
:: Windows
set DATA_DIR=C:\Users\you\Box\Cove
start.bat
```

Or copy `.env.example` to `.env` and set `DATA_DIR` there. Because the files are
encrypted before they touch disk, the cloud provider only ever sees ciphertext.
Writes are atomic (write-then-rename) so sync clients never see half-written files.

You can also **view and change the data directory from the app** — **⚙️ Settings
→ Data location**. It shows the current path and lets you point it at a new one;
the change is recorded in a small `datadir.path` file and takes effect on the
next restart (move your existing data folder to the new path first if you want to
keep your notes). An explicit `DATA_DIR` environment variable always wins and
pins the location (the setting shows it read-only in that case).

---

## Updating (drop-in, keeps your notes)

The app is designed so a code update never touches your data:

- **Your data and local config live outside the code.** Notes, `vault.json`,
  `instance.json`, backups and the search index all live in your `DATA_DIR`; the
  `datadir.path` pointer and `.env` sit alongside the code but are **git-ignored**.
  Nothing under version control contains your data or keys.
- **To update:** `git pull` (cleanest — it never overwrites untracked/ignored
  files), **or** download the latest code and overwrite the app folder. As long
  as you keep your `DATA_DIR` (and `datadir.path` / `.env` if you use them), all
  your notes, settings, tasks and unlock keys carry over untouched.
- **Most future-proof:** keep `DATA_DIR` *outside* the app folder (set it once in
  Settings → Data location, or via the env var). Then the code folder is fully
  disposable — delete and replace it wholesale and your data is never at risk.
- **The on-disk format is versioned.** Encrypted files carry a format marker and
  the search index a version number; the app migrates/rebuilds derived data
  automatically on first launch after an update, so newer code reads older data.

A quick belt-and-braces habit: take an **encrypted backup** (⋮ → Backup &
restore) before a big update. It restores onto a fresh install with your existing
passphrase.

---

## Choosing the port

The listening port resolves in this order (highest first): a **`--port` flag**,
the **`PORT` env var**, a **durable pin** in `instance.json`, a port **derived
from your domain**, then the default **3000**.

```bash
node server.js --port 8080         # run on 8080 for this launch
PORT=8080 node server.js           # same, via env var
node server.js --set-port 8080     # pin 8080 durably for this data dir, then exit
./start.sh --port 8080             # the launchers forward flags too
```

`--set-port` stores the choice in `instance.json` inside the data directory, so
it travels with your data and never drifts between restarts.

## Durable local domain & running multiple instances

The port and address are **durable per instance** and never auto-change, so a
hosts-file record or a `*.localhost` domain you set up stays valid forever.

On first run, `start.sh` / `start.bat` offer to assign a durable local domain.
You can also do it explicitly:

```bash
node server.js --set-domain notes      # -> http://notes.localhost:<stable-port>
node server.js --set-domain notes --port 8443   # …with an explicit port
node server.js --print-config          # show the resolved name/domain/port
```

- A bare name becomes **`<name>.localhost`**, which resolves to `127.0.0.1`
  automatically in modern browsers — **no hosts-file edit needed**. For a custom
  domain (e.g. `notes.home.lan`) the command prints the exact `hosts` line to add.
- The choice is stored in **`instance.json` inside the data directory**, so it
  travels with your data — copy the directory to another machine and the same
  domain/port come with it.

**Multiple instances / other apps on the machine** are handled gracefully:

- Each instance gets its **own stable port** (derived from its domain, or set
  explicitly), so two instances don't fight over a port.
- If you launch a second copy against the **same data directory**, it detects the
  running instance (via a lock file) and points you to the existing URL instead
  of starting a broken second server.
- If the port is taken by **another app**, startup exits with a clear message
  telling you how to pick a different domain/port — it never crashes with a raw
  stack trace, and never silently grabs a random port (which would break your
  durable URL).

## Meeting recording & transcription

Click **🔴 Record** in the Meeting Notes section to capture the meeting as two
separate, labeled sources:

- **You** — your microphone (`getUserMedia`).
- **Them** — the other side, via a shared **tab/window with "Share audio"**
  (`getDisplayMedia`). This works great for browser calls (Google Meet, Zoom on
  the web). Capturing a *native* Zoom/Teams desktop app's system audio on macOS
  needs a virtual-audio device (e.g. BlackHole) — the UI tells you when no shared
  audio was included.

On stop, both sides are **mixed into a single `.wav` file** and saved as one
encrypted attachment (`meeting-audio-<time>.wav`) — a universally-playable format,
tuned for meeting speech. Nothing leaves your machine from recording alone.

**Transcription is optional and off by default.** Enable it from the **⚙ Transcription**
button next to Record (or **⋮ → Settings → Meeting transcription**) by
setting an **OpenAI-compatible STT endpoint**:

- **Local (private):** point it at a Whisper server on your machine, e.g.
  `http://127.0.0.1:8080/v1/audio/transcriptions` (whisper.cpp server,
  faster-whisper, LocalAI, …). Audio never leaves the device.
- **Cloud:** an external endpoint + API key (OpenAI, Deepgram, …). The app warns
  you that audio is sent there for transcription.

The browser records, chunks each source into ~6-second WAV segments, and the
**local server proxies** them to your endpoint (so the API key stays server-side
and the strict CSP is respected). The transcript appears in its **own region
below your notes** — so incoming lines never shift or disrupt what you're typing.
Each line is **timestamped** (wall-clock time) and labeled **You**/**Them**, and
lines from both sides are ordered by when they were actually spoken (captured at
chunk time, so variable transcription latency can't scramble the order).

Config (all optional; stored encrypted in settings): endpoint, API key, model.

### AI summary & action items (opt-in)

Under **⋮ → Settings → AI meeting summary**, set an **OpenAI-compatible
`/chat/completions` endpoint** (a **local** LLM such as LM Studio / Ollama to
keep everything on your machine, or a cloud provider). A **✨ Summarize** button
then appears in the Meeting Notes header: it sends the note's notes + transcript
through the **local server proxy** (key stays server-side, CSP respected) and
returns a short **summary** plus **action items**, each addable as a task in one
click (any date it mentions is parsed into the due date). The button stays hidden
until an endpoint is configured, and nothing is sent anywhere until you press it.

## View on your phone (offline viewer)

Because your notes live encrypted in a synced folder (Google Drive / Box /
Dropbox), you can read them on a phone **without the Mac running and without any
network** — using the built-in offline viewer.

It's a single self-contained HTML file, `meeting-notes-viewer.html`, that
**decrypts on the device** with your passphrase (or recovery key). Everything —
the decryptor, the UI, and your *encrypted* notes — is inlined into that one
file, so it reveals nothing without your passphrase.

**Get it:**
- **Automatically (default):** Cove keeps a fresh `meeting-notes-viewer.html` in
  your data folder — rewritten on startup, shortly after each edit, and on
  shutdown — so it syncs to your phone on its own with no action from you. The
  auto-saved copy omits inline images (they need the unlock key). Turn it off
  with `VIEWER_AUTOWRITE=0`.
- In the app, for a copy **with inline images**: **⋮ → Backup, export & offline
  viewer → Download viewer (with images)**.
- Or on the CLI: `node server.js --build-viewer` (set `MN_PASSPHRASE` to also
  embed inline images).

**Open it on iPhone/iPad:** in the Google Drive / Box / Files app, tap
`meeting-notes-viewer.html` → open in Safari → enter your passphrase. It works
as a local file with no server, because it ships a **pure-JavaScript crypto
fallback** for the case where iOS Safari doesn't expose WebCrypto on `file://`.

It's **read-only** (viewing, search, workspaces; images only in the
with-images copy). To edit, use the full app. It's a point-in-time snapshot —
the auto-saved copy refreshes itself after edits, but it's still only as current
as your folder last synced, so give sync a moment before you head offline.

## Portability

The app is intentionally easy to relocate:

- **No build step, no `node_modules`** — pure Node standard library + vanilla JS.
- Copy the whole folder anywhere with Node installed and run `node server.js`.
- Move your data separately by copying the `DATA_DIR` folder.
- The frontend talks to the backend only through same-origin JSON endpoints, so
  swapping the host/endpoint requires no code changes.

---

## Hosting on a server

You can run Cove on a server and reach it from anywhere — over **TLS only**
(unlock is server-side, so the passphrase travels to the server; Cove refuses to
bind to a non-loopback address over plain HTTP). Two ways to add TLS:

- **Built-in HTTPS:** `TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem HOST=0.0.0.0 PORT=443 node server.js`
- **Behind a reverse proxy** (Caddy/nginx, auto-certs): `TRUST_PROXY=1 COOKIE_SECURE=always` on loopback.

A hardened `systemd` unit and a `.env.example` are in [`deploy/`](deploy/), and the
full hosting guide — reverse-proxy configs and firewalling — is in
[`docs/server-hosting.md`](docs/server-hosting.md). **Moving an existing vault**
(local → server, into multi-user, into the zero-knowledge build, or between
storage backends) has its own start-here guide:
[`docs/migration.md`](docs/migration.md).

**Multiple users** (`MULTIUSER=1`): each person gets their own username and a
separately encrypted vault; the first account is the admin, and `REGISTRATION`
(`closed` / `invite` / `open`) controls who else can join.

## Zero-knowledge mode (the host can't read your notes)

The modes above keep the data encrypted against Google and a stolen disk, but the
**server** still decrypts in memory while unlocked. For a server that can **never**
read your notes, run with `E2E=1`: a dedicated client encrypts and decrypts
entirely in the browser, and the server (and any Google Drive behind it) only
ever hold ciphertext. It supports notes (title + body search), tasks (reminders +
recurrence), encrypted attachments, Markdown export, a standalone offline viewer,
and forgot-passphrase recovery.

It also **installs as an app** (Add to Home Screen / Install) and **works fully
offline**: read, create and edit with no connection, syncing automatically on
reconnect with conflict-safe merges (a conflicting note is kept both ways, never
lost). Unlock with **Face ID / Touch ID or a PIN** (the passphrase always works
as a fallback; `DEVICE_UNLOCK=off` disables cached unlock). At sign-up you can
pick the **KDF suite** (PBKDF2-SHA-256 or -SHA-512; AES-256-GCM throughout, which
is already post-quantum-sound). See
[`docs/offline-sync-design.md`](docs/offline-sync-design.md) for the offline/
biometric design. Choose where the ciphertext lives with `E2E_STORAGE`:

| `E2E_STORAGE` | Where blobs live | Server in the data path? |
|---------------|------------------|--------------------------|
| `disk` (default) | the server's `DATA_DIR` | yes (ciphertext only) |
| `drive-server` | the user's Google Drive, via the server | yes (ciphertext only) |
| `drive-hybrid` | the user's Google Drive, written by the browser | no — server only brokers OAuth tokens |

The Google Drive modes need a one-time OAuth client — see
[`docs/google-drive-setup.md`](docs/google-drive-setup.md) — and the design,
threat model and feature trade-offs are in
[`docs/zero-knowledge-design.md`](docs/zero-knowledge-design.md). Zero-knowledge
mode is strictly opt-in; a normal install is unchanged.

---

## Configuration

All optional, via environment variables (or a `.env` file):

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3000` | Listening port |
| `HOST` | `127.0.0.1` | Bind address (localhost-only by default) |
| `DATA_DIR` | `./data` | Encrypted data directory (point at a cloud-sync folder) |
| `MAX_BODY` | `33554432` (32 MB) | Max request body (attachments travel as JSON) |
| `SESSION_TTL` | `240` | Session lifetime in minutes |
| `COOKIE_SECURE` | `auto` | `auto` adds the `Secure` cookie flag over TLS; `always` / `never` to force |
| `INBOX_TOKEN` | _(off)_ | Enable `POST /api/inbox` for a relay/Slack push (see [`docs/slack-inbox.md`](docs/slack-inbox.md)); the folder inbox works without it |
| `SLACK_WEBHOOK_URL` | _(off)_ | Default Slack Incoming Webhook for the outbound agenda (also settable in Settings → Slack) |
| `AUTO_BACKUP_DIR` | _(off)_ | Enable scheduled encrypted backups to this directory (use a different disk/folder) |
| `AUTO_BACKUP_HOURS` | `24` | Hours between automatic backups |
| `AUTO_BACKUP_KEEP` | `7` | How many recent backups to retain |
| `TLS_CERT` / `TLS_KEY` | _(off)_ | Serve built-in HTTPS from a PEM cert chain + private key |
| `TRUST_PROXY` | `0` | Honor `X-Forwarded-Proto`/`-For` from a trusted TLS proxy |
| `ALLOW_INSECURE` | `0` | Bypass the refuse-to-start guard for non-loopback plain HTTP (not recommended) |
| `MULTIUSER` | `0` | Per-user accounts + separate vaults |
| `REGISTRATION` | `closed` | Who may register (multi-user / E2E): `closed` / `invite` / `open` |
| `E2E` | `0` | Zero-knowledge mode (the server never sees a key or plaintext) |
| `E2E_STORAGE` | `disk` | Where E2E ciphertext lives: `disk` / `drive-server` / `drive-hybrid` |
| `DEVICE_UNLOCK` | `on` | Biometric/PIN cached unlock for E2E; `off` requires the passphrase every time |
| `DRIVE_CLIENT_ID` / `DRIVE_CLIENT_SECRET` / `DRIVE_REDIRECT_URI` | _(off)_ | Google OAuth client for the Drive storage modes ([setup](docs/google-drive-setup.md)) |

See [`docs/server-hosting.md`](docs/server-hosting.md) and
[`docs/zero-knowledge-design.md`](docs/zero-knowledge-design.md) for the full
hosting and zero-knowledge details.

---

## Security model

- **Envelope encryption:** a single random 32-byte **Data Encryption Key (DEK)**
  encrypts every note, workspace blob, and attachment with **AES-256-GCM**
  (authenticated; files carry a `MN1` marker). The DEK is itself wrapped in
  **key slots** — one derived from your passphrase, one from a recovery key —
  via `scrypt` (N=16384, r=8, p=1). Because data is keyed by the DEK, changing
  your passphrase or rotating the recovery key only re-wraps the DEK; data files
  are never re-encrypted.
- **Passphrase change & recovery key:** change your passphrase any time; a
  one-time recovery key (shown at setup, regenerable) is the only way back in if
  you forget it.
- **Key handling:** the DEK lives **only in server memory** while a session is
  unlocked; it is never written to disk.
- **Biometric unlock (optional, per-device):** enroll in **⚙️ Settings** to
  re-unlock with Touch ID / Windows Hello / a device passkey after your session
  times out. It adds a **key slot wrapping the DEK with a secret produced by the
  platform authenticator via the WebAuthn PRF extension** — that secret is only
  released by the authenticator after a biometric check and is never stored, so a
  copied data folder still can't unlock without your device. Your passphrase
  remains primary and is required on any un-enrolled device. Requires a
  PRF-capable browser (recent Chrome/Edge/Safari) served over **`localhost`, a
  `<name>.localhost` domain, or HTTPS** — WebAuthn refuses a bare `127.0.0.1` IP,
  so use `node server.js --set-domain notes` (→ `notes.localhost`) or `localhost`.
- **Auth:** HttpOnly, SameSite=Strict session cookie (`Secure` added
  automatically over TLS — see `COOKIE_SECURE`), **CSRF token** on every
  state-changing request, per-IP login rate-limiting, and **client-side idle
  auto-lock** after 15 minutes.
- **Hardening:** strict Content-Security-Policy, `X-Frame-Options: DENY`,
  `nosniff`, path-traversal-safe IDs, request size limits, and a small HTML
  sanitizer for imported/rendered content.
- **Trash safety:** deletes are recoverable for 30 days rather than immediate.
- **Backups & integrity:** optional scheduled encrypted backups (`AUTO_BACKUP_DIR`),
  and a decrypt-check that finds corrupt files — `node server.js --verify`
  (or the button in Backup & restore). A single damaged note is skipped rather
  than breaking the app.

If the endpoint (or a synced Drive/Box/Dropbox copy) is breached, the attacker
gets only ciphertext.

> This protects **data at rest** for a single vault. Per-user/multi-tenant
> vaults are a planned follow-up; for an internet-facing deployment, front the
> app with TLS (which flips the `Secure` cookie flag on automatically).

## Docker

```bash
docker build -t cove .
docker run -p 3000:3000 -v mn-data:/data cove
```

A `/api/health` endpoint (also used by the image's `HEALTHCHECK`) returns
`{ ok, initialized }` without auth.

---

## Running the checks

```bash
npm run check    # quality: syntax + lightweight static checks
npm test         # functional + security test suites (zero dependencies)
npm run verify   # both of the above
npm run test:e2e # optional headless-browser smoke test (see below)
```

`npm run test:e2e` drives a real headless Chromium through the main flows
(mobile drawer, offline-save queue, modal accessibility, AI summary → task, and
the offline read cache). It adds **no dependency** to the project and
**self-skips** (exit 0) unless you opt in by installing `playwright-core`
(`npm i -D playwright-core`) and providing a Chromium — it looks at
`COVE_CHROMIUM` / `PLAYWRIGHT_CHROMIUM` / `CHROME_PATH`, `playwright-core`'s own
browser, then `$PLAYWRIGHT_BROWSERS_PATH`.

---

## Project layout

```
server.js              zero-dependency HTTP server + router
lib/crypto.js          scrypt KDF + AES-256-GCM helpers
lib/store.js           encrypted file store, note & task logic
lib/tasks.js           recurrence engine + task helpers (pure)
public/js/taskparse.js natural-language quick-add parser (no LLM)
public/                frontend (index.html, css, vanilla JS)
test/                  functional + security suites
scripts/check-quality.js  syntax + static checks
scripts/cove.js        cross-platform engine: detached start / stop / restart + health
scripts/restart.sh     stop + start a fresh detached server (reload after an update)
scripts/_cove-lib.sh   shell helper (node discovery) for the launchers
start.sh / stop.sh     macOS/Linux start (detached) / stop the background server
start.bat / stop.bat   Windows start (detached) / stop the background server
prompt-version.md      how to regenerate this app from a prompt
```

---

## Third-party

On-device OCR is powered by [Tesseract.js](https://github.com/naptha/tesseract.js)
and the Tesseract engine (both Apache-2.0), vendored under
`public/vendor/tesseract/` (~10 MB: library, worker, a SIMD LSTM WASM core, and
the English model). Nothing is fetched from the network — it runs entirely in
your browser. These are the app's only bundled third-party assets; the server
and the rest of the client remain zero-dependency (Node core only).

## License

MIT (Cove's own code). Bundled third-party assets keep their own licenses — see
**Third-party** above.
