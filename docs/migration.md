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
| Put a local / Drive-synced **classic** vault on an always-on **server** (yourself, or shared with others) | [§ A](#a-classic-desktop-install--hosted-server) |
| Switch from **classic** to the **zero-knowledge** build | [§ B](#b-classic--zero-knowledge-e2e) |
| Move a **zero-knowledge** instance to a new host, or change where it keeps blobs | [§ C](#c-moving-or-re-homing-a-zero-knowledge-instance) |
| Just keep good **backups** | [§ D](#d-backups) |

---

## A. Classic desktop install → hosted server

This is the common one and it's fully scripted. You're moving the vault to a box
that's always on, so one URL works from any device while the data stays encrypted
exactly as it was — **same passphrase, nothing re-encrypted.** It works the same
whether your desktop `DATA_DIR` is a plain local folder or a Google-Drive/Dropbox/
Box-synced one — the helper takes any folder (the "`-from-drive`" in its name is
just history).

**One command** (stages a clean copy without the transient files, then registers
it as a multi-user account — the first account imported becomes the admin):

```sh
# point --from at your desktop's data folder (plain local path is fine):
scripts/migrate-from-drive.sh \
  --from "/path/to/your/Cove/data" \
  --user me --base /var/lib/cove --admin
```

Then start the server with `MULTIUSER=1` and sign in as that username with your
**original passphrase**. Everyone else registers their own, separately-encrypted
account. (Verified end-to-end: a desktop vault imported this way is created as the
admin account and unlocks with the original passphrase, workspaces and notes
intact.)

Prefer to keep it a **single vault** (just you, no accounts)? Copy the folder and
point the server at it — no import step. Both variants, the exact `rsync` exclude
list, the two-writers safety notes, and how to actually run the server over TLS
or behind a reverse proxy are in **[`server-hosting.md` § 3](server-hosting.md)**.

### Prefer to export/import a backup bundle instead of copying the folder?

If you'd rather move an **encrypted backup bundle** than the data directory (e.g.
the desktop and server have no shared filesystem), Cove's bundle is the same
ciphertext as the vault:

- **On the desktop:** ⋮ menu → *Backup / offline viewer* → **Export** an encrypted
  backup (`.json`). It's ciphertext — safe to email/transfer; no passphrase needed
  to produce it. (Or grab the rolling bundle from `AUTO_BACKUP_DIR` if you set one.)
- **Into a single-vault hosted instance:** stand it up empty, open it, and use the
  in-app **restore into an empty vault**, then unlock with your original passphrase.
- **Into a multi-user hosted instance:** the in-app restore is single-user only, so
  instead unpack the bundle to a folder and import it with the helper above (point
  `--from` at the unpacked folder). A bundle is just `vault.json` + the `.enc`
  files, so unpacking is: write each `files[path]` entry (base64-decoded) back to
  its path.

Either way the result is identical to the folder copy — same vault, same passphrase.

---

## B. Classic → zero-knowledge (E2E)

There's no *in-place* conversion: the two builds encrypt differently — classic
wraps a server-side data key; zero-knowledge derives the key in your browser and
the server never sees it. So moving across means decrypting the old vault and
re-encrypting into a **new** E2E vault with its own passphrase and recovery key.

A script does exactly that, offline: **`scripts/import-classic-to-e2e.js`**.

1. **Stop both servers** (don't read a live, mid-write vault).
2. **Run the importer**, pointing `--from` at the classic data folder and
   `--base` at the E2E server's `DATA_DIR`. Pass the passphrases in the
   environment (never on the command line — they'd show up in the process list);
   leave them unset to be prompted instead:
   ```sh
   CLASSIC_PASSPHRASE='old passphrase' E2E_PASSPHRASE='new passphrase' \
   node scripts/import-classic-to-e2e.js \
     --from /path/to/classic-data --base /var/lib/cove-e2e --user me --admin
   ```
   It unlocks the classic vault, creates the E2E account under a **new**
   passphrase, writes the notes as encrypted blobs, and prints a **recovery key
   once** — save it; it's the only way back in if you forget the passphrase.
3. **Start the E2E server** and sign in with the new passphrase:
   ```sh
   E2E=1 E2E_STORAGE=disk MULTIUSER=1 TLS_CERT=… TLS_KEY=… node server.js
   ```

Notes:

- **Disk storage only.** The target instance must use `E2E_STORAGE=disk`; the
  Drive backends keep blobs in your Google Drive, which needs a live OAuth token
  this offline tool doesn't have. (Already on Drive? Import to `disk` first, then
  switch the instance to a Drive mode per [§ C](#c-moving-or-re-homing-a-zero-knowledge-instance).)
- **What carries over:** every workspace, and each note's title + text (To-Do,
  Ongoing Notes, Meeting Notes and Transcript, flattened to Markdown). The
  classic vault is read **only** — the importer never writes to it.
- **What doesn't:** attachments, the task list, tags as structured data, version
  history and reminders — a zero-knowledge note is just `{ title, body }`. Export
  those separately from the classic app (workspace ZIP) if you need them.
- Re-running onto an existing account is refused unless you pass `--force`.

Prefer to do it by hand instead? Export each workspace from the classic app and
paste the Markdown into new notes in the E2E app — same result, more clicks.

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

### C3 — `disk` ↔ Drive (use the blob mover)

Here the blobs change both location and naming (`<id>.json` on disk vs
`cove-blob-<id>.json` in Drive), so it isn't a folder copy — but the ciphertext
format is identical, so **`scripts/move-e2e-blobs.js`** just shuttles the blobs
between the two backends. It needs no passphrase and never sees plaintext (it
moves opaque ciphertext only); your `zk-vault.json`, passphrase and recovery key
are untouched.

1. The account must already have **connected Google** (so its encrypted refresh
   token is on disk). Set the same `DRIVE_CLIENT_ID` / `DRIVE_CLIENT_SECRET` /
   `DRIVE_REDIRECT_URI` the server uses.
2. **Stop the server**, then copy the blobs (non-destructive by default):
   ```sh
   node scripts/move-e2e-blobs.js --base /var/lib/cove-e2e --user me \
     --from disk --to drive          # or: --from drive --to disk
   ```
   Add `--dry-run` to preview, and `--delete-source` to clear the old backend
   **after** you've confirmed the move.
3. Restart with the destination's `E2E_STORAGE` (`disk`, or `drive-server` /
   `drive-hybrid`). Sign in — same passphrase, same notes.

(Can't connect Google for the `disk → drive` direction without a running
instance first? Start the instance in a Drive mode so the account connects once,
then run the mover to seed its blobs.)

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
  proxy, multi-user), and the full detail for [§ A](#a-classic-desktop-install--hosted-server).
- [`zero-knowledge-design.md`](zero-knowledge-design.md) — how the E2E build works
  and what each storage mode means.
- [`google-drive-setup.md`](google-drive-setup.md) — creating the Google OAuth
  client the Drive modes need.
