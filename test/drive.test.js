'use strict';
/* Drive OAuth URL builder (lib/drive.authorizeUrl) — pure, no network. The REST
 * + token + blob-store paths are covered end-to-end by test/e2e-drive.test.js. */
const drive = require('../lib/drive');
const { harness } = require('./helpers');

const t = harness('drive');
try {
  const url = drive.authorizeUrl({ clientId: 'cid.apps.googleusercontent.com', redirectUri: 'https://notes.example.com/api/drive/callback', state: 'xyz' });
  const u = new URL(url);
  t.eq(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth', 'defaults to Google authorize endpoint');
  t.eq(u.searchParams.get('client_id'), 'cid.apps.googleusercontent.com', 'carries the client id');
  t.eq(u.searchParams.get('redirect_uri'), 'https://notes.example.com/api/drive/callback', 'carries the redirect uri');
  t.eq(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.appdata', 'requests ONLY the appdata scope');
  t.eq(u.searchParams.get('response_type'), 'code', 'authorization code flow');
  t.eq(u.searchParams.get('access_type'), 'offline', 'asks for a refresh token');
  t.eq(u.searchParams.get('prompt'), 'consent', 'forces consent so a refresh token is issued');
  t.eq(u.searchParams.get('state'), 'xyz', 'carries the anti-CSRF state');
  t.eq(u.searchParams.get('code_challenge'), null, 'no PKCE challenge unless provided');

  // PKCE (public/browser client) + base override
  const url2 = drive.authorizeUrl({ clientId: 'c', redirectUri: 'https://x/cb', codeChallenge: 'CH', authBase: 'https://example.test/auth' });
  const u2 = new URL(url2);
  t.eq(u2.origin + u2.pathname, 'https://example.test/auth', 'authBase override is honored');
  t.eq(u2.searchParams.get('code_challenge'), 'CH', 'PKCE challenge included when provided');
  t.eq(u2.searchParams.get('code_challenge_method'), 'S256', 'PKCE method is S256');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  t.done();
}
