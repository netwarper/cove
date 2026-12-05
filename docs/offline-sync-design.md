# Offline sync + safe offline unlock — design / scoped plan

Status: **proposed** (not yet built). This is the plan for making the
zero-knowledge (E2E) build usable on a phone with full offline
create/edit/sync, and for unlocking offline without re-typing the passphrase
every time — safely.

It builds on the existing zero-knowledge design
([`zero-knowledge-design.md`](zero-knowledge-design.md)) and the classic→E2E
importer ([`migration.md` § B](migration.md)).

## Goals (what was asked for)

1. **The server must never be able to read the data** — hard requirement
   (corporate). Zero-knowledge, no exceptions. This rules out the classic
   server-decrypt mode; the whole feature lives in the E2E build.
2. **Multiple storage modalities** — work across `disk`, `drive-server` and
   `drive-hybrid`. The offline layer must be backend-agnostic.
3. **Full offline** — read, create and edit with no connection, syncing when the
   device comes back online.
4. **Offline unlock caches the key safely** — no re-typing the passphrase on
   every launch, but a lost/stolen device must not yield the key, and the server
   still never sees it.

## Why this is the zero-knowledge *client*, restated

Offline hinges on one question: *who can decrypt when the server is unreachable?*
Only the device that **holds the key** can. In the E2E build the key is derived
from the passphrase **in the browser** and the server only ever holds ciphertext
— so the device can decrypt a local copy with no network. Every storage mode
below is "zero-knowledge server" (ciphertext only); the client does all crypto.
Offline is a **client-side layer** added on top of any of them.

| Mode | Ciphertext lives | Moved by | Server can read? | Corporate fit |
|---|---|---|---|---|
| `disk` | server disk | server relays | **no** (ciphertext only) | ok |
| `drive-server` | user's Google Drive | server relays | **no** | ok |
| `drive-hybrid` | user's Google Drive | **browser**, direct | **no** (only brokers a token) | **best** — server is out of the data path entirely |

All three satisfy goal 1. For the strictest "server never even touches the
bytes," `drive-hybrid` is the recommendation; `disk` is the simplest to operate.
The offline cache works the same for all, because it caches opaque `{iv,ct}`
blobs regardless of where the canonical copy lives.

## Architecture

### Data model (unchanged)
Already in place (`public/js/e2e-*.js`): blobs are opaque
`{ iv, ct, version }`. `index` lists workspaces + notes; `note-<id>` holds a
note; `tasks` holds the task list; `att-<id>` holds an attachment. Every blob
carries a monotonic `version` for optimistic concurrency.

### 1. Local encrypted cache (IndexedDB)
A per-account IndexedDB database mirrors the blobs the client fetches:

- `blobs` store: `{ id, iv, ct, version }` — **ciphertext at rest**, same bytes
  the server/Drive hold. Safe to persist as-is; no key is involved to cache.
- `meta` store: last-synced manifest (id → version) for reconciliation.

Reads decrypt from this cache with the in-memory DEK, so the app renders with
**zero network**. Online, the client refreshes the cache in the background.

### 2. Offline writes + the outbox
An edit with no connection:

1. mutates the in-memory decrypted model,
2. re-encrypts to a new blob and writes it to the IndexedDB `blobs` cache
   (so the UI is correct immediately — optimistic),
3. appends to a durable **`outbox`** store: `{ seq, op: put|delete, id, blob,
   baseVersion }`.

The queued blob is itself `{iv,ct}` ciphertext, so **nothing sensitive is ever
written to IndexedDB in plaintext** — not the note, not the key.

### 3. Sync engine (on reconnect)
Triggered by the `online` event, app foreground, or a manual "Sync now" (iOS has
no reliable Background Sync API, so we don't depend on it).

- **Push:** drain the `outbox` in order. For each op call
  `putBlob(id, blob, baseVersion)`.
  - server `version === baseVersion` → accepted, bump version, update cache,
    drop the outbox entry.
  - **409 conflict** (server moved ahead) → resolve (below), then retry.
- **Pull:** fetch the server/Drive manifest, download new/changed blobs into the
  cache, decrypt lazily on open.

### 4. Conflict handling
Built on the existing `version` field. Two classes:

- **Structured blobs (`index`, `tasks`)** — small and mergeable. On conflict,
  fetch latest, **merge** (union note/workspace/task lists by id; last-writer
  wins per scalar field), re-encrypt, retry. These rarely truly conflict.
- **Note bodies** — today they're last-writer-wins, which loses data across an
  offline gap. New rule: **never lose an edit.** On a body conflict the incoming
  offline version is saved as a **forked note** (`"<title>" (offline copy)`) and
  surfaced, instead of overwriting the newer server copy. (Mirrors the classic
  app's "keep both" fork on a save conflict.) A later phase can offer a real
  diff/merge; "keep both" is the safe default.

### 5. Safe offline unlock (the key-caching design)
The E2E vault is already a **slot** model — the DEK is wrapped once per slot:

```
vault.slots = { pass: wrap(encKey, DEK), recovery: wrap(recKey, DEK) }
```

Offline unlock adds a **device slot** that wraps the *same* DEK with a key the
device can reproduce without the passphrase and without the server. The raw DEK
is **never stored** — only wrapped. Three modalities, admin-gatable:

- **Biometric (recommended default).** A platform authenticator (Face ID / Touch
  ID / Windows Hello) via the **WebAuthn PRF extension** reproduces a
  high-entropy secret that never leaves the secure element; that secret wraps the
  DEK into `slots.device_<id>`. Launching offline → one biometric check unwraps
  the DEK locally. This is the same proven mechanism the *classic* crypto lib
  already implements (`addBioSlot`/`openBioSlot`); we port it to the E2E vault.
- **PIN.** A short PIN → PBKDF2 → wraps a device slot. Weaker (offline
  brute-force if the device is imaged), so: high iteration count, **wipe the
  slot after N failed tries**, and a short TTL. For lower-sensitivity use.
- **Passphrase every launch.** No cached slot at all — most secure, most
  friction. The mandatory fallback, and the recommended setting for the most
  sensitive corporate deployments.

Properties:
- The device slot is a wrapped DEK, so it's **safe to sync in the vault
  descriptor** (server still can't use it) *and* cached locally for offline use.
- A locked, lost phone yields nothing: no raw key, no passphrase; the attacker
  must pass the biometric / PIN (rate-limited, wiping) or know the passphrase.
- **Policy knob** (per instance / per admin): cap the allowed tier (e.g.
  "biometric only" or "passphrase only — no caching"), and a **cache TTL** after
  which the device slot expires and the passphrase is required again.
- Clear the cache + device slot on sign-out and after repeated failures.

### 6. iOS / PWA reality checks
- **Storage eviction:** Safari may evict IndexedDB for a PWA after ~7 days
  unused. So the local cache and the device slot are **convenience, not source of
  truth** — the server/Drive copy and the passphrase are. The app must degrade
  gracefully: empty cache → behave like a first run (re-sync, re-enroll), never
  error out, never lose unsynced writes silently (warn if the outbox is
  non-empty and about to be lost).
- **WebAuthn PRF availability** varies by OS/browser version; feature-detect and
  fall back PIN → passphrase.
- **Quota:** cap attachment caching with a size budget / opt-in, so a big vault
  doesn't blow the PWA quota.

## Threat model (corporate framing)
- **Server / DB / Drive compromise:** sees only ciphertext + login verifiers.
  No passphrase, no key, no plaintext. (Goal 1.) `drive-hybrid` additionally
  keeps the bytes off the server entirely.
- **Device at rest (locked):** IndexedDB holds ciphertext blobs + wrapped device
  slot + ciphertext outbox. The DEK exists in plaintext only in memory while
  unlocked. No biometric/PIN/passphrase → no decryption.
- **In transit:** TLS (already required; server refuses non-loopback plaintext).
- **Malicious/served JS (the standing E2E caveat):** the server delivers the
  client code, so a hostile server could serve bad JS that exfiltrates the key.
  Note that **same-origin SRI does not help** here: a server that can alter the
  scripts can alter their integrity hashes in the HTML too. The honest controls
  are (a) **out-of-band verification** — `scripts/client-fingerprint.js` prints
  SHA-384 hashes of every delivered client file; record them from a trusted build
  and compare what a browser is actually served — and (b) for the strongest
  posture, shipping the client as a **packaged app / browser extension** so the
  code isn't server-delivered at all. This is the honest limit of browser-
  delivered E2E; stated plainly for corporate review.

## Phasing (each phase: mock-tested in Node + verified in a real browser)
- **A — Offline read. ✅ Done.** IndexedDB blob cache (`e2e-cache.js`), read path
  from cache, online/offline detection, PWA shell service worker (`e2e-sw.js`),
  offline unlock from the cached vault.
- **B — Offline writes + sync + conflicts. ✅ Done.** Durable outbox + optimistic
  local writes; sync-on-reconnect; index/tasks merge (`e2e-merge.js`) and note
  "keep both"; pending/syncing badge.
- **D — Safe offline unlock. ✅ Done (biometric path device-verified).** A device
  slot on the E2E vault (`e2e-crypto` createDeviceSlot/openDeviceSlot) wraps the
  DEK + login credential under a WebAuthn-PRF secret (`e2e-webauthn.js`), stored
  locally only; passphrase remains the fallback; `DEVICE_UNLOCK=off` policy knob.
  Verified end-to-end against a CDP virtual authenticator (enroll → unlock with no
  passphrase → note decrypts); the real Face ID / Touch ID tap is confirmed on a
  device. The device slot has a 14-day TTL and a wipe-after-5-failures guard, and
  a **PIN fallback** (for devices without biometrics) opens the same slot via a
  stretched + salted PIN-derived secret. Passphrase remains the always-on fallback.
- **E — Hardening. ✅ Done.** Device slot TTL (14 days) + wipe after 5 failed
  unlocks; the PIN fallback (above); attachments cached offline under a size
  budget (essentials always cached); `navigator.storage.persist()` requested to
  resist eviction; and out-of-band client verification via
  `scripts/client-fingerprint.js` (same-origin SRI is not a real control here —
  see the threat model). **Still open (optional):** shipping the client as a
  packaged app / browser extension for the strongest anti-tamper posture.

## How this reconciles with the in-progress hosting migration
The migration target **changes**: not classic→hosted-classic, but **classic→E2E**
(server-can't-read), via `scripts/import-classic-to-e2e.js`
([`migration.md` § B](migration.md)), then enable this offline layer. Because
classic→E2E carries note text but not attachments/tasks/history, that call should
be made **before** standing up the classic hosted server — otherwise you migrate
twice. If immediate phone access matters in the meantime, the classic hosted
server still works as an online-only PWA, but the durable home should be the E2E
instance.

## Open decisions to confirm before building
- **Default storage mode** for the hosted E2E instance: `drive-hybrid` (max
  privacy, needs a Google OAuth client) vs `disk` (simplest to run).
- **Default unlock tier + policy**: biometric-with-passphrase-fallback (smooth)
  vs passphrase-only (strictest). Per-account override allowed?
- **Conflict UX**: ship "keep both" only (safe, simple) first, or invest in a
  merge view in Phase C?
