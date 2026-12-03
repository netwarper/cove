# Migrating Cove

Start here when you want to **move an existing Cove vault somewhere new** — onto
a server, into a multi-user instance, into the zero-knowledge build, or over to a
different host or storage backend.

Nothing here re-encrypts your data unless you explicitly re-register a new vault:
a move is a copy of ciphertext, and you unlock the copy with the **same
passphrase and recovery key** as before.

> ⚠️ **One writer per vault.** Never run two Cove instances against the same live
> data at once (especially a Drive/Dropbox/Box-synced folder) — concurrent writes
> become "conflicted copy" files and can corrupt the vault. Pick one home as the
> single source of truth; keep anything else as a backup only.

---

## Which path am I on?

First, which build are you running?

- **Classic** (the default local app, and single/multi-user servers): the server
  can decrypt your notes with your passphrase *while you're unlocked*. On disk a
  vault is `vault.json` + `index.json.enc` + `ws/`.
- **Zero-knowledge / E2E** (`E2E=1`): all crypto happens in the browser; the
  server only ever stores ciphertext it can't read. On disk a vault is
  `zk-vault.json` + a `blobs/` folder (or the blobs live in your Google Drive).

Then pick your move:

| You want to… | Go to |
|---|---|
| Put a local / Drive-synced **classic** vault on an always-on **server** (yourself, or shared with others) | [§ A](#a-classic-local-or-drive-install--hosted-server) |
| Switch from **classic** to the **zero-knowledge** build | [§ B](#b-classic--zero-knowledge-e2e) |
| Move a **zero-knowledge** instance to a new host, or change where it keeps blobs | [§ C](#c-moving-or-re-homing-a-zero-knowledge-instance) |
| Just keep good **backups** | [§ D](#d-backups) |

---

## A. Classic local (or Drive) install → hosted server

This is the common one and it's fully scripted. You're copying the vault to a box
that's always on, so one URL works from any device while the data stays encrypted
exactly as it was.

**One command** (stages a clean copy without the transient files, then registers
it as a multi-user account — the first account imported becomes the admin):

```sh
scripts/migrate-from-drive.sh \
  --from "/path/to/Google Drive/Cove" \
  --user me --base /var/lib/cove --admin
```

Then start the server with `MULTIUSER=1` and sign in as that username with your
original passphrase. Everyone else registers their own, separately-encrypted
account.

Prefer to keep it a **single vault** (just you, no accounts)? Copy the folder and
point the server at it — no import step. Both variants, the exact `rsync` exclude
list, the two-writers safety notes, and how to actually run the server over TLS
or behind a reverse proxy are in **[`server-hosting.md` § 3](server-hosting.md)**.

---

## B. Classic → zero-knowledge (E2E)

There is **no automatic converter yet** (this is the unbuilt "Phase 4" in
[`zero-knowledge-design.md`](zero-knowledge-design.md)). The two builds encrypt
differently — classic wraps a server-side data key; zero-knowledge derives the
key in your browser and the server never sees it — so converting means decrypting
everything and re-encrypting client-side, which no tool does today.

The reliable path is **export → re-enter**:

1. **Export from the classic app.** Use *Export* on a workspace (ZIP) or the
   "Export for LLM" Markdown export to get your notes out as plain files.
2. **Stand up the zero-knowledge instance** (see
   [`zero-knowledge-design.md`](zero-knowledge-design.md) /
   [`google-drive-setup.md`](google-drive-setup.md) for storage options):
   ```sh
   E2E=1 E2E_STORAGE=disk MULTIUSER=1 TLS_CERT=… TLS_KEY=… node server.js
   ```
3. **Register a new account.** A zero-knowledge vault is independent of your old
   one, so you'll get a **new passphrase and a new recovery key** — save the
   recovery key when it's shown; it's the only way back in.
4. **Recreate the notes** by pasting the exported Markdown into new notes.

What carries over: the **note text**. What you'll re-add by hand: attachments,
tasks/reminders, tags, and version history — those aren't in the Markdown export.
If a one-shot importer would help here, it's a small, well-scoped tool to add —
ask and it can be built.

---

## C. Moving or re-homing a zero-knowledge instance

The key fact: your **vault descriptor and passphrase don't depend on the storage
mode.** The only thing that differs between modes is *where the ciphertext blobs
live.*

On disk (`E2E_STORAGE=disk`) a server holds:

```
DATA_DIR/users.json                       # account registry
DATA_DIR/users/<id>/zk-vault.json         # one account's descriptor (never plaintext)
DATA_DIR/users/<id>/blobs/<blob>.json     # that account's ciphertext blobs
```

In the Drive modes (`drive-server`, `drive-hybrid`) the server keeps `users.json`
and each `zk-vault.json`, but the **blobs live in the user's own Google Drive**
(the app's private `appDataFolder`, as files named `cove-blob-<id>.json`), not on
the server disk.

### C1 — Same mode, new server (`disk` → `disk`)

A plain folder copy. Stop the old server, copy `DATA_DIR` (its `users.json` and
`users/` tree) to the new host, start Cove there. Every account unlocks with its
same passphrase. Only rule: don't copy mid-write — stop the server first.

### C2 — `drive-server` ↔ `drive-hybrid` (drop-in)

These two store blobs the **same way** — identical filenames in the same Drive
`appDataFolder` — so switching is just a config change, no data move:

1. Keep the **same Google OAuth client** ([`google-drive-setup.md`](google-drive-setup.md))
   and the same `DATA_DIR` (so `zk-vault.json` and accounts stay put).
2. Change `E2E_STORAGE` between `drive-server` and `drive-hybrid` and restart.
3. Each user reconnects Google once if prompted. Their blobs are untouched.

(`drive-server` = the server relays blobs to/from Drive; `drive-hybrid` = the
browser talks to Drive directly and the server only brokers a short-lived token.
The app already opens the browser's CSP to Drive in hybrid mode.)

### C3 — `disk` ↔ Drive (not a drop-in)

Here the blobs change both location and naming (`<id>.json` on disk vs
`cove-blob-<id>.json` in Drive), and Drive isn't a plain folder you can `cp` into,
so there's **no copy and no mover tool yet.** Treat the destination as a fresh
instance and use the **export → re-enter** path from [§ B](#b-classic--zero-knowledge-e2e)
(step 1 uses the E2E app's own *Export* / *Offline copy* buttons). This is the
natural spot for a small "re-upload my blobs to the other backend" utility — it
can be built if you need it.

---

## D. Backups

Everything at rest is ciphertext, so a backup is just a copy of the right files —
plus your recovery key, which is the real backup of *access*.

- **Classic:** back up `DATA_DIR` (or let a Drive/Dropbox/Box client sync it).
- **Zero-knowledge on disk:** back up `DATA_DIR/users/` (each `zk-vault.json` +
  its `blobs/`), and `users.json`.
- **Zero-knowledge on Drive:** Google holds the blobs; make sure the server's
  `DATA_DIR` (the descriptors) is backed up too.
- **Always:** keep each account's **recovery key** somewhere safe. Without the
  passphrase or the recovery key, encrypted data is unrecoverable by design — no
  one, including whoever runs the server, can decrypt it for you.

---

## See also

- [`server-hosting.md`](server-hosting.md) — running a server (TLS, reverse
  proxy, multi-user), and the full detail for [§ A](#a-classic-local-or-drive-install--hosted-server).
- [`zero-knowledge-design.md`](zero-knowledge-design.md) — how the E2E build works
  and what each storage mode means.
- [`google-drive-setup.md`](google-drive-setup.md) — creating the Google OAuth
  client the Drive modes need.
