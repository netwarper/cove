# Zero-knowledge Cove (host can't read your notes) — design

**Goal.** A hosted Cove where the server — and therefore Google Drive, or any
place the server keeps its files — only ever holds **ciphertext it cannot
decrypt**. The passphrase, the data-encryption key (DEK), and all plaintext stay
in the browser. Someone who fully controls the server still cannot read a note.

This is the strongest option, and it is a real re-architecture, not a setting.
Cove today unlocks and decrypts **on the server**, and most of its features run
there on plaintext. Zero-knowledge turns the server into a dumb, authenticated
**encrypted-blob store**; everything that needs to read content moves into the
browser. This doc is the plan; Phase 1 (the crypto core) is already built.

> If what you actually want is "Google can't read it, and a stolen disk can't
> read it" — but you still trust the machine you run Cove on — you do **not**
> need this. Point a normal hosted Cove's `DATA_DIR` at a Google Drive mount
> (docs/server-hosting.md §3); the files in Drive are already AES-256-GCM
> ciphertext. Zero-knowledge is specifically about *not trusting the host*.

## Threat model

| Protected against | Today (server-side unlock) | Zero-knowledge |
|---|---|---|
| Google / Drive reading your notes | ✅ (ciphertext at rest) | ✅ |
| Stolen disk / data folder | ✅ | ✅ |
| A compromised or curious **server host** | ❌ (host decrypts in RAM) | ✅ |
| Network attacker | ✅ (TLS) | ✅ (TLS) |
| Weak passphrase (offline brute force of a leaked vault) | ⚠️ scrypt | ⚠️ PBKDF2 600k — still only as strong as the passphrase |

Not covered by either: a compromised *browser/device*, or a malicious server
serving you backdoored JavaScript (an inherent limit of browser-delivered E2E —
mitigated by SRI/pinning, never fully solved).

## Crypto core (Phase 1 — implemented in `public/js/e2e-crypto.js`)

Browser-only Web Crypto, zero dependencies; mirrors Cove's envelope model but
entirely client-side:

```
passphrase --PBKDF2(SHA-256, 600k, per-vault salt)--> masterBits   (never sent)
    masterBits --HKDF "cove/enc/v1"--> encKey    (wraps the DEK; stays in browser)
    masterBits --HKDF "cove/auth/v1"--> authHash (the ONLY value sent to the server)
DEK = 32 random bytes (browser) --AES-256-GCM wrapped by encKey--> vault.slots.pass
                               --wrapped by a recovery key------> vault.slots.recovery
notes / index / attachments = AES-256-GCM(DEK)  →  opaque {iv, ct} blobs
```

- `authHash` and `encKey` are independent HKDF outputs of `masterBits`, so a
  server holding `authHash` cannot derive `encKey` or the DEK → it cannot read
  data. (Verified by tests: a wrong passphrase fails GCM; a different vault's DEK
  can't read another's blobs; changing the passphrase re-wraps the same DEK
  without re-encrypting data; recovery key opens an independent slot.)
- The **vault descriptor** (KDF params + wrapped DEK per slot) is non-secret and
  is what the server stores — and what safely lives in Google Drive.

### Algorithm choice & post-quantum

- **Crypto-agility.** Each vault records its suite in `kdf.hash`, and
  `createVault`/`unlock`/`changePassphrase`/`recover`/device-slot all derive from
  that — so suites can coexist and migrate without a flag day. The registration
  screen offers the choice (`E2E.listSuites()`): **SHA-256** (default) or
  **SHA-512**, both PBKDF2 + AES-256-GCM, both Web-Crypto-native (zero deps). The
  prelogin response carries the hash so the login `authHash` derivation matches;
  the recovery slot uses a **fixed** hash (it's reproduced from the high-entropy
  recovery key before the client has the vault). Legacy vaults with no `kdf.hash`
  default to SHA-256 unchanged. (Minor caveat: a non-default-suite account is
  distinguishable at prelogin by its hash; the default suite is indistinguishable.)
- **Post-quantum.** The data is protected **only by symmetric + hash-based**
  primitives — AES-256-GCM, PBKDF2/HKDF/scrypt over SHA-256/512. There is **no
  RSA/ECDH key-exchange anywhere in the data path**, so the "harvest-now,
  decrypt-later" quantum risk that breaks public-key E2E systems does **not**
  apply to the blobs: Grover only halves symmetric strength (AES-256 ≈ 128-bit
  PQ), and the hashes are PQ-resistant. A dedicated PQ KEM (ML-KEM) would only be
  needed if cross-user **sharing via public keys** were added — it isn't (multi-
  user = independent, password-derived vaults). The non-PQ surfaces are
  peripheral: TLS in transit (a proxy/server concern, where hybrid PQ-TLS is
  arriving independently) and WebAuthn device unlock (ECDSA, which only gates an
  already-trusted device and yields a symmetric secret — it doesn't guard data
  confidentiality against a harvester).

## Auth protocol (Phase 2)

No passphrase ever reaches the server.

- **Register:** browser `createVault(passphrase)` → sends `{ username,
  vaultDescriptor, authHash }`. Server stores the descriptor and a server-side
  slow hash of `authHash` (its own salt) as the login verifier.
- **Login:** client asks for the username's `kdf.salt` + vault descriptor →
  derives `authHash` locally → sends it → server compares to the stored verifier
  (constant-time), issues a session cookie **carrying no key**. The browser
  unlocks the DEK locally and keeps it in memory only.
- Sessions, CSRF, `Secure`/`HttpOnly`/`SameSite` cookies, and the per-(ip,
  username)+per-IP rate limiting all carry over unchanged — they gate blob
  access; they never touch a key.

## Data model (Phase 2)

The server becomes an opaque per-user blob store:

```
GET/PUT /api/e2e/blob/:id     ciphertext {iv,ct}, with an ETag/version for
                              optimistic concurrency (same guard Cove uses now)
GET     /api/e2e/manifest     list of blob ids + versions the client owns
POST    /api/e2e/vault        the vault descriptor (register / passphrase change)
```

Blob ids: the index, one per workspace, one per note, one per attachment. The
server never parses them. The blob store is a **pluggable adapter** behind this
contract (`get(id)`, `put(id, blob, version)`, `list()`, `delete(id)`), so the
same client works regardless of where the ciphertext physically lives.

## Storage backend — without mounting Drive

Mounting Drive as a filesystem (rclone / Drive for desktop) is the simplest
"files in Drive," but it's fiddly on a server and not required. The blob
contract above has three Drive backends (all selectable via `E2E_STORAGE`, all
first-class) plus plain server disk; every one stores **only ciphertext**. The
Google Cloud OAuth client they need is set up once — see
`docs/google-drive-setup.md`.

1. **Server disk.** Blobs live under the server's `DATA_DIR`. Plainest; "in
   Drive" only if that path happens to be a Drive mount.
2. **Server → Drive REST API (no mount).** The server is a Drive OAuth client and
   stores each blob as a file in the user's Drive via `https://www.googleapis.com/
   drive/v3/files` (HTTPS `fetch`, no FUSE). The server holds Drive *tokens* and
   can fetch the blobs — but they're ciphertext, so content stays private.
3. **Browser → the user's own Drive (recommended for zero-knowledge).** The
   browser encrypts, then reads/writes the ciphertext blobs **directly** to the
   user's Google Drive, into the hidden per-app **`appDataFolder`** (scope
   `drive.appdata` — Cove can touch only its own files, never the rest of your
   Drive). Cove's server then stores **nothing**: it just serves the app (and,
   in the hybrid below, brokers Drive tokens). Data lives in *your* Drive, on
   *your* Google quota, encrypted with a key the server never sees.

**OAuth without a Google SDK (keeps `script-src 'self'` and zero runtime deps).**
Use OAuth 2.0 Authorization Code + PKCE against `accounts.google.com` /
`oauth2.googleapis.com` with plain redirects and `fetch` — no `gsi/client`
script. The only CSP change is `connect-src` (and `form-action`) for the Google
endpoints; no third-party JavaScript runs. You supply a Google Cloud OAuth
client id (public; no secret needed for a PKCE public client).

**Token-refresh wrinkle → the hybrid.** Pure in-browser SPAs get short-lived
access tokens and awkward refresh. Cleanest fix: the **server brokers OAuth**
(confidential client: holds the client secret + refresh token, encrypted at
rest; hands the browser short-lived access tokens), while the **browser does all
blob I/O and all crypto** directly against Drive. The server sees Drive tokens
and blob metadata (opaque ids, sizes, timestamps) but never a key or any
plaintext — content zero-knowledge holds, and token refresh "just works."
Backend (3)+hybrid is the recommendation; pure-browser (3) is the purist option
if you accept periodic re-consent.

## What changes — feature-impact matrix (the honest part)

Everything the server does on plaintext today must move to the browser or go
away:

| Feature | Today | Under zero-knowledge |
|---|---|---|
| Notes / workspaces / attachments CRUD | server | **client-side encrypt/decrypt** (works) |
| Multi-device sync | ciphertext files | **unchanged** (ciphertext blobs sync) |
| Biometric unlock (WebAuthn PRF) | wraps DEK | **works** (wraps the client key) |
| Full-text search | server index | **moves to browser** (decrypt index, search locally) |
| Task parsing + due dates + recurrence | server | **moves to browser** |
| Reminders / daily nudge (while app open) | server | **moves to browser** |
| Server-pushed reminders / **Slack agenda** (while app closed) | server | **lost** — the server can't read due dates |
| HTTP **inbox** push (add a to-do via URL) | server writes plaintext | **lost / redesigned** (server can't encrypt for you) |
| AI summarize / transcribe | server calls the API | **browser calls the API** (provider still sees that content; Cove's server never does) |
| Offline viewer HTML generation | server | **moves to browser** |
| Export / "export for AI" zip | server | **moves to browser** |
| Encrypted backup bundle | server (already ciphertext) | **works** (client assembles, or server copies blobs) |

Net: the single-vault local app and multi-device sync get *stronger* (host-proof);
the server-side conveniences that depend on reading your content are the price.

## Roadmap

- **Phase 1 — crypto core. ✅ Done.** `public/js/e2e-crypto.js` +
  `test/e2e-crypto.test.js` (19 checks). Not yet wired into the app.
- **Phase 2a — zero-knowledge server core. ✅ Done.** `E2E=1` mode: the
  `/api/e2e/*` protocol (prelogin → derive `authHash` → register/login send only
  `authHash`, never the passphrase; passphrase-change pushes a re-wrapped
  descriptor), server-side vault storage (`lib/zkvault.js`) and a pluggable
  opaque blob store (`lib/blobstore.js`, disk backend). The server never
  constructs a key or decrypts. Tests: `blobstore` (22), `zkvault` (13), and
  `e2e-server` (27) — the last boots the real server, runs the whole flow with
  `e2e-crypto` as the browser, and asserts **no plaintext (note body, title, or
  authHash) appears anywhere on the server's disk.** The existing server-side
  modes stay default and untouched.
- **Phase 2b — Google Drive backend (`drive-server`). ✅ Done.** `lib/drive.js`
  (OAuth + Drive REST over `fetch`, endpoint-overridable) and a `DriveBlobStore`
  implementing the blob contract against the user's own Drive `appDataFolder` —
  no mount. The server holds the user's Drive refresh token (encrypted at rest),
  connects via `/api/drive/authorize` → cookie-less `/api/drive/callback`, and
  reads/writes ciphertext blobs; it still never sees a key or plaintext. Tests:
  `drive` (12) + `e2e-drive` (18) run the whole flow against a mock Google and
  assert only ciphertext reaches Drive. Live use just needs the OAuth client
  from `docs/google-drive-setup.md`.
  The **`drive-browser`** and **`drive-hybrid`** backends do their blob I/O in
  the browser (the same `lib/drive.js` logic ports to the client), so they land
  with the client wiring in Phase 3; `lib/drive.js` is the shared core.
- **Phase 3 — zero-knowledge client (thin). ✅ Done.** A self-contained browser
  app the server serves only in E2E mode (`public/e2e.html` + `public/js/
  e2e-app.js`); the default `index.html`/`app.js` are untouched. It unlocks with
  `e2e-crypto`, then creates/reads/edits/deletes notes in workspaces, all
  encrypted client-side and synced as opaque blobs (an encrypted `index` blob +
  one blob per note, with optimistic concurrency on the index). Verified in a
  real headless browser: register → note → **reload re-prompts for the
  passphrase** (the DEK is memory-only — correct for zero-knowledge) → login →
  decrypts; wrong passphrase rejected; and the note body/title appear **only as
  ciphertext** on the server's disk.
  - *`drive-browser` / `drive-hybrid`:* their browser-side blob I/O (and the
    server token-broker for hybrid) build on this client + `lib/drive.js`; still
    pending. `drive-server` already works with this client unchanged.
- **Phase 3b (part 1) — recovery + search. ✅ Done.**
  - **Forgot-passphrase recovery.** `e2e-crypto` adds a recovery credential
    (`deriveRecoveryAuth`) and `recoverAndRewrap` (unwrap via the recovery slot,
    re-wrap the same DEK under a new passphrase). The server stores a recovery
    verifier and gates descriptor release: `POST /api/e2e/recover/begin` proves
    the recovery key and returns the descriptor; `/recover/commit` stores the
    re-wrapped descriptor and signs in — so the descriptor is never exposed to
    an anonymous caller. Verified in-browser: recover with the key → new
    passphrase → notes decrypt; old passphrase rejected.
  - **Title search** in the client note list.
  - Mode isolation is pinned by `test/mode-isolation.test.js`: a default server
    exposes no `/api/e2e` surface and keeps its normal flow; an E2E server
    disables the legacy routes and serves the ZK client shell.
- **Phase 3b (part 2) — tasks + reminders. ✅ Done.** A client Tasks panel
  backed by its own DEK-encrypted `tasks` blob: add/complete/delete tasks with
  optional due dates, grouped Overdue / Today / Upcoming / Someday / Done, with
  a header badge counting what's due now (the "reminder"). Pure grouping/sort
  logic lives in `public/js/e2e-tasks.js` and is unit-tested (`e2e-tasks`, 17);
  the flow is verified in a real browser (grouping, badge, complete, and
  persistence across reload+login). Recurrence and OS push notifications are not
  in this slice.
- **Phase 3b (part 3) — full-text search + export. ✅ Done.** The client note
  search now matches note **bodies** as well as titles (bodies are fetched +
  decrypted into an in-memory cache on demand), and an **Export** button writes
  the whole decrypted vault (workspaces + notes + tasks) to a single Markdown
  file in the browser. The Markdown formatter is a pure module
  (`public/js/e2e-export.js`), unit-tested (`e2e-export`, 12); body search +
  export verified in a real browser.
- **Phase 3b (part 4) — attachments. ✅ Done.** Attach files to a note from the
  editor: each file is encrypted client-side (`encryptBytes`) into its own
  `att-<id>` blob; the note keeps only `{id,name,type,size}` metadata. Images
  show as thumbnails (decrypted to an object URL), other files download on
  click; a 5 MB per-file cap. Binary round-trip is unit-tested (`e2e-crypto`);
  verified in a real browser: attach → persist across reload+login → download
  with exact bytes → and the file content never appears on the server's disk.
- **Phase 3b (part 5) — task recurrence. ✅ Done.** Tasks can repeat daily /
  weekly / monthly / yearly; completing a recurring task advances its due date
  to the next occurrence (monthly/yearly clamp the day to the month length) and
  keeps it active instead of marking it done. `nextDue` lives in the pure
  `e2e-tasks` module and is unit-tested (incl. year/month rollover and Feb-29
  clamps); verified in a real browser.
- **Phase 3b (part 6) — offline viewer. ✅ Done.** "Offline copy" downloads a
  single self-contained HTML file embedding the ciphertext blobs + a copy of the
  real `e2e-crypto`; it prompts for the passphrase and decrypts notes + tasks
  entirely in the browser, with no server and no network (open it from
  `file://`). The generator (`public/js/e2e-viewer.js`) is pure and unit-tested
  (safe embedding / script-escaping); verified end-to-end by generating a copy,
  **killing the server**, opening the file and decrypting it. Attachments are
  omitted to keep the file small.
- **Phase 3b (part 7) — browser Drive backend (`drive-hybrid`). ✅ Done.** The
  server brokers OAuth tokens (`GET /api/drive/token` from the stored refresh
  token) and the browser does its blob I/O **straight to the user's Drive** via
  `public/js/e2e-drive-client.js` — the server is out of the data path. The
  client's blob layer is pluggable (server routes vs browser-direct Drive,
  chosen by `storage` in `/api/status`), a connect modal runs the one-time OAuth,
  and the page's CSP gains `connect-src` for the Drive host only in this mode.
  Unit-tested against a mock Drive (`e2e-drive-client`, 12); verified end-to-end
  in a real browser against a CORS mock Google (connect → note stored
  browser-direct in Drive as ciphertext → reload decrypts). Live use needs the
  OAuth client in `docs/google-drive-setup.md`.
- **Phase 3b (part 8) — optional remaining.** `drive-browser` (pure in-browser
  OAuth, no server broker) — needs Google's token endpoint reachable from the
  browser (the GIS SDK, or accepting periodic re-consent); deferred as the one
  piece that can't be SDK-free + mock-verified here. Everything else is done.
- **Phase 4 — migration + cleanup.** The migration tool is **done**:
  `scripts/import-classic-to-e2e.js` unlocks a classic (server-readable) vault
  with its passphrase and re-encrypts its notes into a new E2E vault (disk
  storage; see [`migration.md` § B](migration.md)). Still open: retiring or
  clearly disabling the classic features that can't survive the move
  (attachments, tasks, history), and SRI/pinning for the delivered JS.

- **Phase 5 — offline + safe offline unlock (proposed).** Make the E2E client
  usable on a phone with full offline read/create/edit and sync-on-reconnect, and
  cache the key safely for offline unlock (a device slot wrapped by a biometric /
  PIN, never stored raw). Design + phasing in
  [`offline-sync-design.md`](offline-sync-design.md).

Phases 2–4 are each substantial. Recommended next step: Phase 2 behind the flag,
so a zero-knowledge instance exists end-to-end for one vault before the
client-side feature work.
