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

## 3. Hardening checklist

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

## 4. Environment variables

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
