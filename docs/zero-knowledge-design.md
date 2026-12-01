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
server never parses them. This composes cleanly with Google Drive: the blobs are
exactly the files under `DATA_DIR`, so a Drive mount (or `rclone`) stores only
ciphertext — host **and** Google are both blind.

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
- **Phase 2 — server blob-store + zero-knowledge auth.** New `/api/e2e/*`
  endpoints and vault format behind an `E2E=1` server mode; a client storage
  adapter; registration/login/passphrase-change over the new protocol. The
  existing server-side mode stays untouched and default.
- **Phase 3 — move readers into the browser.** Search, tasks/reminders, the
  offline viewer, and export, re-implemented client-side against decrypted data.
- **Phase 4 — migration + cleanup.** A tool that unlocks a server-side vault
  with the passphrase and re-encrypts it into an E2E vault; retire or clearly
  disable the features that can't survive; SRI/pinning for the delivered JS.

Phases 2–4 are each substantial. Recommended next step: Phase 2 behind the flag,
so a zero-knowledge instance exists end-to-end for one vault before the
client-side feature work.
