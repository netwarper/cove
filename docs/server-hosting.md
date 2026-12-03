# Hosting Cove on a server

Cove normally runs on your own machine, bound to `127.0.0.1`, so nothing is
reachable from the network. You can also run it on a server so you (and, in
multi-user mode, other people) can reach it from anywhere.

The golden rule: **never expose Cove on a network without TLS.** Unlock is
server-side — your passphrase is sent to the server to derive the key — so over
plain HTTP the passphrase and every note would travel in clear text. Cove
**refuses to start** when it's bound to a non-loopback address without TLS
unless you explicitly set `ALLOW_INSECURE=1` (don't, except on a trusted private
link you fully control).

Everything stays encrypted at rest exactly as on the desktop: a per-vault random
Data Encryption Key (AES-256-GCM) wrapped by a scrypt key derived from the
passphrase. The key only lives in server memory while a session is unlocked, and
a copied data directory is unreadable without a secret.

---

## 1. TLS — pick one

### A. Built-in HTTPS (no proxy)

Point Cove at a PEM certificate chain and its private key:

```sh
TLS_CERT=/etc/cove/fullchain.pem \
TLS_KEY=/etc/cove/privkey.pem \
HOST=0.0.0.0 PORT=443 \
node server.js
```

Cove serves HTTPS directly and sends HSTS. You manage the certificate yourself
(there is no automatic renewal). Good for an internal CA, a corporate cert, or a
cert you renew with your own tooling. A quick **self-signed** cert for testing:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout privkey.pem -out fullchain.pem -subj "/CN=notes.example.com"
```

(Browsers will warn on a self-signed cert — fine for a LAN test, not for real use.)

### B. Reverse proxy terminates TLS (recommended for public hosts)

Keep Cove on loopback and let a proxy handle TLS and auto-renewing certificates.
Tell Cove it's behind a trusted proxy so it treats the connection as secure and
marks cookies `Secure`:

```sh
HOST=127.0.0.1 PORT=3000 \
TRUST_PROXY=1 COOKIE_SECURE=always \
node server.js
```

> `TRUST_PROXY=1` makes Cove honor `X-Forwarded-Proto` (for Secure cookies) and
> `X-Forwarded-For` (for the login rate limit). Only enable it when a proxy you
> control actually sets those headers — otherwise a direct client could spoof
> them.

**Caddy** (automatic Let's Encrypt certificates):

```
notes.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

**nginx:**

```nginx
server {
    listen 443 ssl;
    server_name notes.example.com;
    ssl_certificate     /etc/letsencrypt/live/notes.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/notes.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

---

## 2. Single user vs multiple users

### Single vault (default)

One passphrase, one vault at `DATA_DIR`. Just add TLS (above) and reach it
remotely. This is right for "my own notes, available from anywhere."

### Multiple users (`MULTIUSER=1`)

Each person gets their own username and a **separate, independently encrypted
vault** under `DATA_DIR/users/<id>/`. Vaults are cryptographically isolated: a
signed-in session only ever holds that one user's key, so no user — and not the
server itself at rest — can read another user's notes.

```sh
MULTIUSER=1 REGISTRATION=invite \
HOST=127.0.0.1 PORT=3000 TRUST_PROXY=1 COOKIE_SECURE=always \
DATA_DIR=/var/lib/cove \
node server.js
```

- **The first account you create is the administrator.** Open the site and
  register it immediately, before anyone else can.
- `REGISTRATION` controls who may create accounts after that:
  - `closed` (default) — nobody self-registers; the admin creates invite links.
  - `invite` — a valid invite link/code is required to register.
  - `open` — anyone who can reach the server can self-register. Only use this on
    a trusted private network.
- Admins manage accounts in **⚙ Settings → Accounts**: create invite links
  (share `https://your-host/#invite=CODE`), disable or remove users. Removing a
  user keeps their encrypted folder by default; you can also delete it.

What's different in multi-user mode: the shared HTTP inbox, restore-into-empty-
vault, and changing the data location from the UI are disabled (they assume a
single global vault), and only an admin can run the in-app software update.

---

## 3. Migrating a Google Drive (or Dropbox/Box) instance to a server

> For *other* moves — into the zero-knowledge build, or between storage
> backends — start at [`migration.md`](migration.md), the start-here guide that
> links back here for this (the most common) path.

If you've been running Cove locally with `DATA_DIR` pointed at a Google Drive
folder, the encrypted vault already follows you between your own devices — but
each device still needs Cove running to read it, and a phone browser can't.
Hosting it on one always-on server gives you a single URL that works anywhere,
while your data stays encrypted exactly as before (same passphrase, same
recovery key — nothing is re-encrypted; you're just moving the folder).

> ⚠️ **Never run two Cove servers against the same Drive folder at once.** Each
> instance writes to the vault, and cloud sync would turn concurrent writes into
> "conflicted copy" files and possible corruption. Pick one home for the live
> data. Keep Drive as a *backup/sync* of a server you treat as the single
> source of truth, or stop the desktop instance once the server is the home.

### Option A — host it as a single vault (simplest, just you)

Same layout, so migration is a file copy:

1. **Stop** the local Cove instance (`./stop.sh`) so nothing is mid-write.
2. **Copy** the data folder to the server. Bring only the vault — skip the
   transient files (`instance.lock`, `instance.json`, the auto-written
   `meeting-notes-viewer.html`, `inbox/`, any `*.tmp` or Drive "conflicted
   copy" files):
   ```sh
   rsync -a --exclude 'instance.lock' --exclude 'instance.json' \
         --exclude 'meeting-notes-viewer.html' --exclude 'inbox' \
         --exclude '*.tmp' \
         "/path/to/Google Drive/Cove/"  user@server:/var/lib/cove/
   ```
   (`vault.json`, `index.json.enc` and `ws/` are what matter.)
3. **Run** Cove on the server over TLS, pointed at the copied folder:
   ```sh
   DATA_DIR=/var/lib/cove TLS_CERT=… TLS_KEY=… HOST=0.0.0.0 PORT=443 node server.js
   ```
   Open the site and unlock with your **existing passphrase**. Done.

If you want the server's data itself backed up to Drive, install the Drive
client *on the server* and point `DATA_DIR` at that synced folder — but it's
then the **only** instance writing it.

### Option B — import it into a multi-user server (you + others)

A single-user vault and a multi-user account store identical files; they only
live in different folders. `scripts/import-vault.js` registers a username and
copies your vault into that account — it then unlocks with the same passphrase:

1. **Stop** both the server and the local instance.
2. **Copy** your Google Drive data folder to a local path on the server (as in
   Option A — don't import straight from the live synced folder).
3. **Import** it as an account (the first one imported becomes the admin):
   ```sh
   node scripts/import-vault.js --base /var/lib/cove --user alice \
        --from /tmp/cove-from-drive
   ```
   Add `--admin` to force admin, or `--force` to overwrite an existing account.
4. **Start** the server with `MULTIUSER=1` (section 2) and sign in as that
   username with your original passphrase. Everyone else registers their own
   (separate, independently encrypted) account.

Steps 2–3 in one command (stages a clean copy, then imports):

```sh
scripts/migrate-from-drive.sh \
  --from "/Users/me/Library/CloudStorage/GoogleDrive-me@x.com/My Drive/Cove" \
  --user me --base /var/lib/cove --admin
```

### "Can't I just keep it on Google Drive and reach it anywhere?"

Google Drive syncs *files*, not a running server — so it makes your data
available on devices where Cove runs, not to an arbitrary browser. To reach it
from any device you need the server (Option A/B). Two lighter alternatives if
you don't want a dedicated host:

- **Expose your existing desktop** through a tunnel (Tailscale, Cloudflare
  Tunnel, `ssh -R`). Your desktop stays the single writer; the tunnel provides
  the TLS URL. Reachable only while that machine is on.
- **Read-only on the go:** the offline viewer (`meeting-notes-viewer.html`) that
  Cove keeps in `DATA_DIR` opens on your phone straight from the Drive app and
  decrypts on-device with your passphrase — no server needed, but it's
  read-only and omits inline images (download the full one from the app).

## 4. Hardening checklist

- **TLS always** when exposed (section 1). Cove refuses plaintext network binds.
- **Firewall** everything except the TLS port (443). If you use a reverse proxy,
  Cove's own port (e.g. 3000) should listen only on `127.0.0.1`.
- **Strong passphrases.** Unlock is rate-limited (per IP, and per-username in
  multi-user mode): 5 wrong tries → a short lockout. Data is still only as safe
  as the passphrase.
- **Back up `DATA_DIR`.** It holds every (encrypted) vault. A regular encrypted
  backup is worthwhile; see `AUTO_BACKUP_DIR` / in-app Backup.
- **Keep the session short** if the server is shared (`SESSION_TTL`, or per-vault
  in Settings).
- **Updates:** run behind a process manager (systemd, pm2) so the server comes
  back after a reboot or an in-app update/restart.

## 5. Running as a service (systemd)

So Cove comes back after a reboot or a crash, run it under a process manager.
A ready-to-edit unit is in `deploy/cove.service` (and `.env.example` is a
starting point for `/etc/cove/cove.env`). In short:

```sh
sudo useradd --system --home /opt/cove --shell /usr/sbin/nologin cove
sudo cp -r <this repo> /opt/cove/app && sudo chown -R cove:cove /opt/cove
sudo mkdir -p /etc/cove && sudo cp /opt/cove/app/.env.example /etc/cove/cove.env
sudo chown root:cove /etc/cove/cove.env && sudo chmod 640 /etc/cove/cove.env   # edit it
sudo install -d -o cove -g cove /var/lib/cove                                   # DATA_DIR
sudo cp /opt/cove/app/deploy/cove.service /etc/systemd/system/cove.service
sudo systemctl daemon-reload && sudo systemctl enable --now cove
journalctl -u cove -f
```

The unit runs `node server.js` in the foreground (systemd supervises it — not
the detached `./start.sh` launcher), restarts on failure, grants
`CAP_NET_BIND_SERVICE` for port 443, and sandboxes the process so it can only
write its data directory. Under systemd, update with the in-app **Check for
updates** and then `sudo systemctl restart cove` (prefer that over the in-app
**Restart server**, which targets the self-managed launcher).

## 6. Environment variables

| Variable        | Purpose |
|-----------------|---------|
| `HOST`          | Bind address. `127.0.0.1` (default) = this machine only; `0.0.0.0` = all interfaces. |
| `PORT`          | Listening port (default 3000). |
| `TLS_CERT`/`TLS_KEY` | PEM cert chain + private key → serve HTTPS directly. |
| `TRUST_PROXY`   | `1` to honor `X-Forwarded-Proto`/`-For` from a trusted TLS proxy. |
| `COOKIE_SECURE` | `auto` (default), `always` (behind a proxy), or `never`. |
| `ALLOW_INSECURE`| `1` to bypass the plaintext-exposure guard (not recommended). |
| `MULTIUSER`     | `1` to enable per-user accounts and vaults. |
| `REGISTRATION`  | `closed` / `invite` / `open` (multi-user only). |
| `DATA_DIR`      | Where vaults live. |
| `SESSION_TTL`   | Session lifetime in minutes (default 240). |
