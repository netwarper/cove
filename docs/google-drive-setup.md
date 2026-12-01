# Google Drive setup for zero-knowledge Cove

To store Cove's encrypted blobs in **your own** Google Drive, you create a Google
Cloud OAuth client once and give Cove its id (and, for two of the three modes, a
secret). Cove only ever asks for the narrow **`drive.appdata`** scope — a hidden
per-app folder in your Drive. With it Cove can read and write **only its own
files**; it cannot see the rest of your Drive, and everything it writes is
AES-256-GCM ciphertext.

This guide is model-agnostic; where a step differs between the three storage
modes (see `docs/zero-knowledge-design.md`), it's called out:

- **drive-browser** — browser talks to Drive directly (public PKCE client, no secret).
- **drive-hybrid** — server brokers OAuth tokens, browser does blob I/O (confidential client, has a secret). *Recommended.*
- **drive-server** — server does all Drive I/O (confidential client, has a secret).

> Google renames these console pages from time to time (the OAuth settings now
> live under **"Google Auth Platform"**, formerly **"APIs & Services → OAuth
> consent screen"**). Names below may shift slightly; the things to find won't.

---

## 1. Create a project and enable the Drive API

1. Go to <https://console.cloud.google.com/> and create a project (top bar →
   project picker → **New project**). Name it e.g. `cove`.
2. **APIs & Services → Library** → search **"Google Drive API"** → **Enable**.

## 2. Configure the consent screen

1. **Google Auth Platform** (or **APIs & Services → OAuth consent screen**).
2. **User type: External** (works with any personal `@gmail.com`). Create.
3. Fill the app name, your support email, and developer contact email. No logo or
   homepage is required for the unverified/self-host case.
4. **Scopes → Add or remove scopes →** add exactly:
   `https://www.googleapis.com/auth/drive.appdata`
   Add nothing else — broader Drive scopes would require Google verification and
   would let Cove see files it has no business seeing.
5. **Test users:** add your own Google address (and anyone else who'll use this
   instance). In *Testing* status only listed test users can sign in.

### ⚠ Publishing status decides whether you re-consent every week

- **Testing** (the default): refresh tokens **expire after 7 days**. For
  **drive-hybrid / drive-server** that means re-authorizing weekly — fine for a
  quick trial, annoying long-term.
- **In production** (**Publish app** on the consent screen): refresh tokens are
  stable. With only `drive.appdata` you can usually publish and self-consent; you
  (and your test users) may see an **"unverified app"** warning — click
  **Advanced → Go to Cove (unsafe)** to proceed. Full Google verification is only
  needed to drop that screen for the general public. For a personal/small
  self-host, **publish to production and accept the unverified screen.**
- **drive-browser** uses short-lived access tokens and re-consents on its own
  cadence regardless, so the 7-day rule bites it less — but still publish to
  production for a smoother prompt.

## 3. Create the OAuth client

**APIs & Services → Credentials → Create credentials → OAuth client ID →
Application type: Web application.** Name it `cove-web`.

Set **Authorized redirect URIs** / **JavaScript origins** to *your Cove URL*
exactly (scheme + host + port; Google allows `http://localhost[:port]` but
otherwise requires **https**):

| Mode | Authorized JavaScript origins | Authorized redirect URIs | Client secret |
|---|---|---|---|
| drive-browser | `https://notes.example.com` | `https://notes.example.com/` (the app origin) | **not used** (PKCE) |
| drive-hybrid | — | `https://notes.example.com/api/drive/callback` | **yes** |
| drive-server | — | `https://notes.example.com/api/drive/callback` | **yes** |

Create, then copy the **Client ID** (and **Client secret** for hybrid/server).
The client id is not a secret; the secret is — treat it like a password.

> A **service account is not an option here.** A service account has *its own*
> Drive, not yours, and can't reach a normal account's `appDataFolder` without
> Workspace domain-wide delegation. "Data in *your* Google Drive" requires the
> user-consent OAuth flow above.

## 4. Give the values to Cove

Phase 2 will read these (env or `.env`); set only what your chosen mode needs:

```sh
E2E=1                                   # enable zero-knowledge mode
E2E_STORAGE=drive-hybrid                # disk | drive-browser | drive-hybrid | drive-server
DRIVE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
DRIVE_CLIENT_SECRET=...                 # drive-hybrid / drive-server only
DRIVE_REDIRECT_URI=https://notes.example.com/api/drive/callback   # hybrid/server
# drive-browser instead uses the app origin as its redirect; no secret.
```

The **Cove passphrase is separate from Google sign-in**: Google only authorizes
*storage*; your passphrase derives the key that actually encrypts/decrypts the
data, and never leaves the browser. Losing the Google account loses access to
the blobs; losing the passphrase loses the ability to decrypt them (that's what
the recovery key is for).

## 5. What Google / the server can and can't see

| | Google | Cove server (hybrid/server) | Cove server (browser mode) |
|---|---|---|---|
| Note content | ciphertext only | ciphertext only | never touches it |
| Your passphrase / key | never | never | never |
| Blob metadata (opaque ids, sizes, times) | yes | yes | no |
| Your other Drive files | no (scope is appData) | no | no |

## 6. Quick sanity check (optional, before Cove supports it)

Once you have a client id, you can confirm the consent + scope work using
Google's OAuth Playground (<https://developers.google.com/oauthplayground>, gear
icon → *Use your own OAuth credentials*, scope `drive.appdata`). If it lets you
authorize and list `appDataFolder`, Cove will too.
