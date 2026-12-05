'use strict';
/*
 * Cove — zero-knowledge client (thin). Runs only when the server is in E2E mode.
 * All crypto happens here via CoveE2E (public/js/e2e-crypto.js); the server sees
 * only opaque ciphertext blobs. Data model, all client-side and DEK-encrypted:
 *   blob "index"      → { v, workspaces:[{id,name}], notes:[{id,wsId,title,updatedAt}] }
 *   blob "note-<id>"  → { id, wsId, title, body, updatedAt }
 *
 * Deliberately minimal (notes + workspaces). Search / tasks / reminders / export
 * are a later client slice (see docs/zero-knowledge-design.md).
 */
(function () {
  var E2E = window.CoveE2E;
  var T = window.CoveE2ETasks;
  var X = window.CoveE2EExport;
  var Cache = window.CoveE2ECache;
  var Merge = window.CoveE2EMerge;
  var WebAuthn = window.CoveE2EWebAuthn;
  var $ = function (id) { return document.getElementById(id); };
  var randHex = function () { var u = new Uint8Array(8); crypto.getRandomValues(u); return Array.prototype.map.call(u, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); };
  var MAX_ATT = 5 * 1024 * 1024; // 5 MB per attachment
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  // ---- styled dialogs (no native alert/confirm/prompt) ----
  // open(opts) returns a Promise. opts:
  //   { title, message, fields:[{name,label,type,placeholder,value,autocomplete}],
  //     buttons:[{label,value,collect,primary,danger}], validate(values)->errString|null }
  // A button with collect:true resolves to the field-values object (after validate);
  // any other button resolves to its `value`. Esc → cancel button's value (else null);
  // Enter → the primary button.
  var dlg = (function () {
    var keyHandler = null;
    function open(opts) {
      var layer = $('dlgLayer'), titleEl = $('dlgTitle'), msgEl = $('dlgMsg'), fieldsEl = $('dlgFields'), btnsEl = $('dlgBtns');
      return new Promise(function (resolve) {
        titleEl.textContent = opts.title || ''; titleEl.classList.toggle('hidden', !opts.title);
        if (opts.message) { msgEl.textContent = opts.message; msgEl.classList.remove('hidden'); } else { msgEl.textContent = ''; msgEl.classList.add('hidden'); }
        fieldsEl.innerHTML = ''; btnsEl.innerHTML = '';
        var inputs = {};
        (opts.fields || []).forEach(function (f, i) {
          if (f.label) { var lb = document.createElement('label'); lb.textContent = f.label; lb.htmlFor = 'dlgf-' + i; fieldsEl.appendChild(lb); }
          var inp = document.createElement('input'); inp.id = 'dlgf-' + i; inp.type = f.type || 'text';
          if (f.placeholder) inp.placeholder = f.placeholder;
          if (f.value != null) inp.value = f.value;
          inp.autocapitalize = 'none'; inp.spellcheck = false;
          if (f.autocomplete) inp.autocomplete = f.autocomplete;
          fieldsEl.appendChild(inp); inputs[f.name] = inp;
        });
        var errEl = document.createElement('div'); errEl.className = 'dlg-err'; fieldsEl.appendChild(errEl);
        function values() { var o = {}; Object.keys(inputs).forEach(function (k) { o[k] = inputs[k].value; }); return o; }
        function done(val) { layer.classList.add('hidden'); if (keyHandler) { document.removeEventListener('keydown', keyHandler, true); keyHandler = null; } resolve(val); }
        function submit(b) {
          if (b.collect && opts.validate) { var msg = opts.validate(values()); if (msg) { errEl.textContent = msg; return; } }
          done(b.collect ? values() : b.value);
        }
        (opts.buttons || []).forEach(function (b) {
          var el = document.createElement('button'); el.textContent = b.label;
          el.className = (b.primary ? 'primary' : '') + (b.danger ? ' danger' : '');
          el.addEventListener('click', function () { submit(b); });
          btnsEl.appendChild(el);
        });
        keyHandler = function (e) {
          if (e.key === 'Escape') { e.preventDefault(); var c = (opts.buttons || []).filter(function (b) { return !b.primary; })[0]; done(c ? c.value : null); }
          else if (e.key === 'Enter') { var p = (opts.buttons || []).filter(function (b) { return b.primary; })[0]; if (p) { e.preventDefault(); submit(p); } }
        };
        document.addEventListener('keydown', keyHandler, true);
        layer.classList.remove('hidden');
        var first = fieldsEl.querySelector('input');
        var focusEl = first || btnsEl.querySelector('.primary') || btnsEl.querySelector('button');
        setTimeout(function () { if (focusEl) focusEl.focus(); if (first && first.select) first.select(); }, 30);
      });
    }
    return {
      alert: function (message, title) { return open({ title: title, message: message, buttons: [{ label: 'OK', value: true, primary: true }] }); },
      confirm: function (message, opts) {
        opts = opts || {};
        return open({ title: opts.title, message: message, buttons: [{ label: opts.cancelText || 'Cancel', value: false }, { label: opts.okText || 'OK', value: true, primary: true, danger: opts.danger }] }).then(function (v) { return v === true; });
      },
      prompt: function (message, opts) {
        opts = opts || {};
        return open({ title: opts.title, message: message, fields: [{ name: 'v', type: opts.inputType || 'text', placeholder: opts.placeholder, value: opts.default }], buttons: [{ label: opts.cancelText || 'Cancel', value: null }, { label: opts.okText || 'OK', collect: true, primary: true }] }).then(function (v) { return v == null ? null : v.v; });
      },
      form: open,
    };
  })();

  var state = { csrf: null, dek: null, username: null, index: null, indexVersion: 0, wsId: null, noteId: null, note: null, multiuser: true, registration: 'closed', initialized: false, registerMode: false, tasks: null, tasksVersion: 0, viewTasks: false, bodyCache: {}, storage: 'disk', drive: null,
    online: (typeof navigator !== 'undefined' ? navigator.onLine !== false : true), kv: null, cstore: null, authHash: null, syncing: false, deviceUnlock: true };
  var saveTimer = null;

  // ---- HTTP ----
  function req(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (state.csrf && method !== 'GET') headers['x-csrf-token'] = state.csrf;
    return fetch(path, { method: method, headers: headers, body: body != null ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (_e) {} return { status: r.status, json: j }; }); });
  }
  function must(r) { if (r.status < 200 || r.status >= 300) throw new Error((r.json && r.json.error) || ('HTTP ' + r.status)); return r.json; }

  // ---- blobs (backend chosen by storage mode) ----
  // null → the server's /api/e2e/blob routes (disk / drive-server, where the
  // server relays ciphertext). Set → a browser-direct Drive store (drive-hybrid),
  // so blobs go straight from here to the user's Drive and the server is out of
  // the data path. Both speak the same {iv,ct,version} contract.
  var blobStore = null;
  var driveTok = { value: null, exp: 0 };
  async function getDriveToken() {
    if (driveTok.value && driveTok.exp > Date.now() + 15000) return driveTok.value;
    var r = must(await req('GET', '/api/drive/token'));
    driveTok.value = r.access_token; driveTok.exp = Date.now() + ((r.expires_in || 3000) * 1000);
    return driveTok.value;
  }
  // Raw blob backend — the clean blobstore contract (get→blob|null, put→{version}
  // or throws {status:409,current}, del→bool, manifest→[{id,version}]), dispatching
  // to the browser-direct Drive store (drive-hybrid) or the server routes.
  var rawBackend = {
    async get(id) {
      if (blobStore) return blobStore.get(id);
      var r = await req('GET', '/api/e2e/blob/' + encodeURIComponent(id));
      if (r.status === 404) return null;
      return must(r);
    },
    async put(id, blob, ifVersion) {
      if (blobStore) return blobStore.put(id, { iv: blob.iv, ct: blob.ct }, ifVersion); // throws 409 w/ .current
      var b = { iv: blob.iv, ct: blob.ct }; if (ifVersion != null) b.ifVersion = ifVersion;
      var r = await req('PUT', '/api/e2e/blob/' + encodeURIComponent(id), b);
      if (r.status === 409) throw Object.assign(new Error('version conflict'), { status: 409, current: r.json && r.json.current });
      return must(r);
    },
    async del(id) {
      if (blobStore) return blobStore.del(id);
      var r = await req('DELETE', '/api/e2e/blob/' + encodeURIComponent(id));
      return r.status >= 200 && r.status < 300;
    },
    async manifest() {
      if (blobStore) return blobStore.manifest();
      return must(await req('GET', '/api/e2e/manifest')).blobs || [];
    },
  };
  // Per-account offline cache wrapping the backend. Built at sign-in once we know
  // the username (so accounts don't share a local cache).
  function initCache(username) {
    state.kv = Cache.openKV('cove-e2e:' + String(username || '').toLowerCase());
    state.cstore = Cache.makeCachingStore({ backend: rawBackend, kv: state.kv, online: function () { return state.online; } });
  }
  function store() { return state.cstore || rawBackend; }
  function getBlob(id) { return store().get(id); }
  function putBlob(id, blob, ifVersion) { return store().put(id, blob, ifVersion); }
  function delBlob(id) { return store().del(id); }

  // Encrypt + write the index with optimistic concurrency; on a conflict reload
  // the latest and re-apply the mutation once.
  async function mutateIndex(fn) {
    fn(state.index);
    var enc = await E2E.encryptJSON(state.dek, state.index);
    try {
      state.indexVersion = (await putBlob('index', enc, state.indexVersion)).version;
    } catch (e) {
      if (!(e && e.status === 409)) throw e;
      var fresh = await getBlob('index');
      state.index = await E2E.decryptJSON(state.dek, fresh);
      state.indexVersion = fresh.version;
      fn(state.index);
      enc = await E2E.encryptJSON(state.dek, state.index);
      state.indexVersion = (await putBlob('index', enc, state.indexVersion)).version;
    }
    refreshNet();
  }

  async function loadIndex() {
    var b = await getBlob('index');
    if (b) {
      state.index = await E2E.decryptJSON(state.dek, b);
      state.indexVersion = b.version;
    } else {
      // No index: a fresh vault. Create it; offline this queues in the outbox and
      // syncs later (a merge protects a server index the local cache had lost).
      state.index = { v: 1, workspaces: [{ id: 'general', name: 'General' }], notes: [] };
      var enc = await E2E.encryptJSON(state.dek, state.index);
      state.indexVersion = (await putBlob('index', enc)).version || 0;
    }
    if (!state.wsId && state.index.workspaces[0]) state.wsId = state.index.workspaces[0].id;
  }

  // ---- auth ----
  async function boot() {
    try {
      var st = (await req('GET', '/api/status')).json || {};
      state.online = true;
      state.multiuser = true; state.registration = st.registration || 'closed'; state.initialized = !!st.initialized;
      state.deviceUnlock = st.deviceUnlock !== false;
      showAuth();
    } catch (_e) {
      // Server unreachable → offline. Allow unlocking cached data (read-only).
      state.online = false;
      showAuth();
      $('authErr').textContent = 'You’re offline — sign in to read your cached notes (read-only).';
    }
    updateNetUI();
  }
  function showAuth() {
    $('authGate').classList.remove('hidden'); $('app').classList.add('hidden');
    $('authForm').classList.remove('hidden'); $('recoverForm').classList.add('hidden');
    // Offline you can only sign in (unlock the cached vault), never register.
    var offline = !state.online;
    var firstRun = !offline && !state.initialized;
    var reg = !offline && (firstRun || state.registerMode);
    // "Forgot passphrase?" only makes sense when signing in to an existing vault.
    $('forgotLink').classList.toggle('hidden', reg || firstRun || offline);
    $('authTitle').textContent = offline ? 'Sign in (offline)' : (firstRun ? 'Create the first account (admin)' : (reg ? 'Create an account' : 'Sign in'));
    $('confirmPass').classList.toggle('hidden', !reg);
    var needInvite = reg && !firstRun && state.registration === 'invite';
    $('inviteCode').classList.toggle('hidden', !needInvite);
    // Algorithm choice (shown only when creating an account). AES-256-GCM is
    // constant (already post-quantum-sound); the hash suite is the agile knob.
    var sel = $('suiteSel');
    if (sel && !sel.dataset.filled) {
      (E2E.listSuites ? E2E.listSuites() : []).forEach(function (s) { var o = document.createElement('option'); o.value = s.id; o.textContent = s.label; if (s.default) o.selected = true; sel.appendChild(o); });
      sel.dataset.filled = '1';
    }
    $('suiteSel').classList.toggle('hidden', !reg);
    $('suiteLabel').classList.toggle('hidden', !reg);
    $('authSubmit').textContent = reg ? 'Create account' : 'Sign in';
    var canToggle = !offline && !firstRun && (state.registration === 'open' || state.registration === 'invite');
    $('toggleMode').classList.toggle('hidden', !canToggle);
    // Biometric unlock: offered when signing in (not registering), the policy
    // allows it, and the platform supports WebAuthn. The per-user device slot is
    // checked on click (we don't know the username yet).
    // Quick-unlock (biometric or PIN) is offered whenever signing in and the
    // policy allows it; the per-user slot + method are resolved on click.
    var canQuick = !reg && state.deviceUnlock !== false;
    $('bioUnlockBtn').classList.toggle('hidden', !canQuick);
    $('toggleMode').textContent = state.registerMode ? 'Have an account? Sign in' : 'Create an account';
    $('authErr').textContent = '';
  }
  async function doAuth() {
    $('authErr').textContent = '';
    var username = $('username').value.trim();
    var pass = $('passphrase').value;
    var firstRun = !state.initialized;
    var reg = firstRun || state.registerMode;
    try {
      if (!username) throw new Error('Enter a username.');
      if (!state.online) { // offline: unlock the cached vault, read-only (never register)
        if (state.registerMode) throw new Error('You can’t create an account while offline.');
        await offlineUnlock(username, pass);
        return;
      }
      if (reg) {
        if (pass.length < 8) throw new Error('Passphrase must be at least 8 characters.');
        if (pass !== $('confirmPass').value) throw new Error('Passphrases do not match.');
        var made = await E2E.createVault(pass, { hash: ($('suiteSel') && $('suiteSel').value) || undefined });
        var rr = must(await req('POST', '/api/e2e/register', { username: username, vault: made.vault, authHash: made.authHash, recoveryAuthHash: made.recoveryAuthHash, invite: $('inviteCode').value.trim() }));
        state.csrf = rr.csrf; state.dek = made.dek; state.authHash = made.authHash; state.username = username;
        initCache(username); await Cache.saveVault(state.kv, made.vault); // cache the (non-secret) descriptor for offline unlock
        showRecovery(made.recoveryKey);
      } else {
        var pre = must(await req('POST', '/api/e2e/prelogin', { username: username }));
        var authHash = await E2E.deriveAuthHash(pass, pre.kdf);
        var lr = must(await req('POST', '/api/e2e/login', { username: username, authHash: authHash }));
        state.csrf = lr.csrf; state.username = username;
        var u = await E2E.unlock(lr.vault, pass); state.dek = u.dek; state.authHash = u.authHash;
        initCache(username); await Cache.saveVault(state.kv, lr.vault);
      }
      await enterApp();
    } catch (e) { $('authErr').textContent = e.message; }
  }
  // Offline sign-in: derive the DEK from the cached vault descriptor + passphrase,
  // with no server, and enter a read-only app backed by the local blob cache.
  async function offlineUnlock(username, pass) {
    initCache(username);
    var vault = await Cache.loadVault(state.kv);
    if (!vault) throw new Error('No cached data for “' + username + '” on this device — sign in once while online first.');
    try { var u = await E2E.unlock(vault, pass); state.dek = u.dek; state.authHash = u.authHash; }
    catch (_e) { throw new Error('Incorrect passphrase.'); }
    state.username = username;
    await enterAppOffline();
  }
  function showRecovery(key) {
    $('recoveryKey').textContent = key;
    $('recoveryModal').classList.remove('hidden');
  }
  // Forgot-passphrase recovery: prove the recovery key → fetch the descriptor →
  // re-wrap the DEK under a new passphrase → commit + sign in.
  async function doRecover() {
    $('recErr').textContent = '';
    var username = $('recUsername').value.trim();
    var key = $('recKey').value.trim();
    var np = $('recNewPass').value;
    try {
      if (!username || !key) throw new Error('Enter your username and recovery key.');
      if (np.length < 8) throw new Error('New passphrase must be at least 8 characters.');
      if (np !== $('recConfirm').value) throw new Error('Passphrases do not match.');
      var recoveryAuthHash = await E2E.deriveRecoveryAuth(key);
      var begin = must(await req('POST', '/api/e2e/recover/begin', { username: username, recoveryAuthHash: recoveryAuthHash }));
      var rewrapped = await E2E.recoverAndRewrap(begin.vault, key, np); // throws on a wrong recovery key
      var commit = must(await req('POST', '/api/e2e/recover/commit', { username: username, recoveryAuthHash: recoveryAuthHash, vault: rewrapped.vault, authHash: rewrapped.authHash }));
      state.csrf = commit.csrf; state.username = username; state.dek = rewrapped.dek; state.authHash = rewrapped.authHash;
      initCache(username); await Cache.saveVault(state.kv, rewrapped.vault);
      await enterApp();
    } catch (e) { $('recErr').textContent = e.message; }
  }

  async function enterApp() {
    // Learn the storage mode now that we're authenticated.
    var st = (await req('GET', '/api/status')).json || {};
    state.storage = st.storage || 'disk'; state.drive = st.drive || null;
    if (state.storage === 'drive-hybrid') {
      var ds = (await req('GET', '/api/drive/status')).json || {};
      if (!ds.connected) { $('connectModal').classList.remove('hidden'); return; } // finish after OAuth
      blobStore = window.CoveE2EDrive.makeDriveStore({ getToken: getDriveToken, apiBase: (state.drive && state.drive.apiBase) || undefined, uploadBase: (state.drive && state.drive.uploadBase) || undefined });
    }
    $('connectModal').classList.add('hidden');
    $('authGate').classList.add('hidden'); $('app').classList.remove('hidden');
    $('whoami').textContent = state.username;
    if (!state.cstore) initCache(state.username);
    await loadIndex();
    await loadTasks();
    renderWorkspaces(); renderNotes(); clearEditor(); updateBadge(); updateNetUI(); updateDeviceEnroll(); requestPersistence();
    // Push anything queued from a prior offline session, then warm the cache so
    // everything is readable offline later (syncOutbox does both).
    if (state.online) syncOutbox();
  }
  // Offline entry: no server session, read-only, backed entirely by the cache.
  async function enterAppOffline() {
    $('connectModal').classList.add('hidden');
    $('authGate').classList.add('hidden'); $('app').classList.remove('hidden');
    $('whoami').textContent = state.username;
    await loadIndex();
    await loadTasks();
    renderWorkspaces(); renderNotes(); clearEditor(); updateBadge(); updateNetUI(); updateDeviceEnroll(); requestPersistence();
  }
  // Ask the browser to keep our storage (the offline cache + device slot) from
  // being evicted — notably Safari, which clears PWA storage after ~7 idle days.
  function requestPersistence() { try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_e) { /* best effort */ } }
  // Show the enroll actions the policy allows: biometric (needs WebAuthn) and/or
  // a PIN (works anywhere).
  function updateDeviceEnroll() {
    var policy = state.deviceUnlock !== false && !!state.kv;
    var bioEl = $('bioEnrollBtn'); if (bioEl) bioEl.classList.toggle('hidden', !(policy && WebAuthn && WebAuthn.supported()));
    var pinEl = $('pinEnrollBtn'); if (pinEl) pinEl.classList.toggle('hidden', !policy);
  }
  async function enrolledVault() { var v = await Cache.loadVault(state.kv); if (!v) v = must(await req('GET', '/api/e2e/vault')).vault; return v; }

  // Enable biometric (Face ID / Touch ID) unlock: confirm the passphrase, get a
  // biometric-held secret, wrap the DEK + authHash into a local device slot.
  async function bioEnroll() {
    if (!(WebAuthn && WebAuthn.supported())) { await dlg.alert('This device or browser doesn’t support biometric unlock.', 'Face ID unlock'); return; }
    var pass = await dlg.prompt('Confirm your passphrase to enable biometric unlock on this device:', { title: 'Enable Face ID unlock', inputType: 'password', okText: 'Enable' });
    if (pass == null) return;
    try {
      var vault = await enrolledVault();
      var enr = await WebAuthn.enroll(state.username);
      var slot = await E2E.createDeviceSlot(vault, pass, enr.prfSecret); // throws if the passphrase is wrong
      await Cache.saveDeviceSlot(state.kv, { kind: 'bio', credentialId: enr.credentialId, slot: slot });
      await dlg.alert('Biometric unlock is on for this device. Next time, unlock with Face ID / Touch ID — your passphrase still works too.', 'Face ID unlock');
    } catch (e) { await dlg.alert('Could not enable biometric unlock: ' + e.message, 'Face ID unlock'); }
  }
  // Set a numeric PIN for quick unlock (weaker than biometric: stretched + salted,
  // guarded by the slot's TTL + wipe-after-N).
  async function pinEnroll() {
    var vals = await dlg.form({
      title: 'Set a device PIN',
      message: 'A PIN unlocks this device without your full passphrase. At least 4 digits. It’s weaker than Face ID — your passphrase still works.',
      fields: [
        { name: 'pass', label: 'Your passphrase', type: 'password' },
        { name: 'pin', label: 'New PIN (digits)', type: 'password' },
        { name: 'pin2', label: 'Confirm PIN', type: 'password' },
      ],
      validate: function (v) {
        if (!v.pass) return 'Enter your passphrase.';
        if (!/^[0-9]{4,}$/.test(v.pin)) return 'PIN must be at least 4 digits.';
        if (v.pin !== v.pin2) return 'PINs do not match.';
        return null;
      },
      buttons: [{ label: 'Cancel', value: null }, { label: 'Set PIN', collect: true, primary: true }],
    });
    if (!vals) return;
    try {
      var vault = await enrolledVault();
      var salt = E2E.randomSaltB64();
      var secret = await E2E.deviceSecretFromPin(vals.pin, salt);
      var slot = await E2E.createDeviceSlot(vault, vals.pass, secret); // throws if the passphrase is wrong
      await Cache.saveDeviceSlot(state.kv, { kind: 'pin', salt: salt, slot: slot });
      await dlg.alert('PIN unlock is on for this device.', 'Device PIN');
    } catch (e) { await dlg.alert('Could not set a PIN: ' + e.message, 'Device PIN'); }
  }

  // Gate: unlock with the enrolled device method (biometric or PIN). Works online
  // and offline. A cancelled prompt doesn't count as a failure; a wrong secret does.
  async function deviceUnlock() {
    $('authErr').textContent = '';
    var username = $('username').value.trim();
    if (!username) { $('authErr').textContent = 'Enter your username first.'; return; }
    initCache(username);
    var rec = await Cache.loadDeviceSlot(state.kv); // null if none, or expired past the TTL
    if (!rec) { $('authErr').textContent = 'No active quick unlock for “' + username + '” on this device — use your passphrase.'; return; }
    var secret;
    try {
      if (rec.kind === 'pin') {
        var pin = await dlg.prompt('Enter your device PIN:', { title: 'Unlock', inputType: 'password', okText: 'Unlock' });
        if (pin == null) return;
        secret = await E2E.deviceSecretFromPin(pin, rec.salt);
      } else {
        if (!(WebAuthn && WebAuthn.supported())) { $('authErr').textContent = 'Biometric unlock isn’t available here — use your passphrase.'; return; }
        secret = (await WebAuthn.authenticate(rec.credentialId)).prfSecret;
      }
    } catch (e) { $('authErr').textContent = 'Unlock cancelled or unavailable: ' + e.message; return; }
    try {
      var opened = await E2E.openDeviceSlot(rec.slot, secret); // { dek, authHash } — throws on a wrong secret/PIN
      await Cache.recordDeviceSuccess(state.kv);
      state.username = username; state.dek = opened.dek; state.authHash = opened.authHash;
      if (state.online) { await ensureSession(); await enterApp(); }
      else { await enterAppOffline(); }
    } catch (e) {
      var r = await Cache.recordDeviceFailure(state.kv);
      $('authErr').textContent = r.wiped
        ? 'Too many failed attempts — quick unlock was removed on this device. Use your passphrase.'
        : ('Unlock failed (' + r.remaining + ' attempts left).');
    }
  }
  // Connectivity badge. Nothing is disabled offline — edits queue locally and
  // sync on reconnect. Shows "Offline · N pending", "Syncing…", or "N pending".
  async function refreshNet() {
    var badge = $('netBadge'); if (!badge) return;
    var n = state.cstore ? await state.cstore.queued() : 0;
    var show = !state.online || n > 0 || state.syncing;
    badge.classList.toggle('hidden', !show);
    badge.textContent = !state.online
      ? ('Offline' + (n ? ' · ' + n + ' pending' : ''))
      : (state.syncing ? 'Syncing…' : (n ? n + ' pending' : ''));
  }
  function updateNetUI() { refreshNet(); }
  async function logout() { try { await req('POST', '/api/logout'); } catch (_e) {} location.reload(); }

  // ---- offline sync (phase B) ----
  // Re-establish a server session from the stored authHash (a cold offline unlock
  // has no csrf), so queued writes can be pushed.
  async function ensureSession() {
    if (state.csrf) return true;
    if (!state.online || !state.authHash) return false;
    try { state.csrf = must(await req('POST', '/api/e2e/login', { username: state.username, authHash: state.authHash })).csrf; return true; }
    catch (_e) { return false; }
  }
  // drive-hybrid: a cold offline unlock skipped enterApp's Drive setup, so build
  // the browser-direct store before pushing. Returns false if Drive isn't connected.
  async function ensureBackend() {
    if (blobStore) return true;
    var st = (await req('GET', '/api/status')).json || {};
    state.storage = st.storage || 'disk'; state.drive = st.drive || null;
    if (state.storage === 'drive-hybrid') {
      var ds = (await req('GET', '/api/drive/status')).json || {};
      if (!ds.connected) return false;
      blobStore = window.CoveE2EDrive.makeDriveStore({ getToken: getDriveToken, apiBase: (state.drive && state.drive.apiBase) || undefined, uploadBase: (state.drive && state.drive.uploadBase) || undefined });
    }
    return true;
  }
  // Drain the outbox to the server, resolving conflicts, then refresh from server.
  async function syncOutbox() {
    if (!state.online || !state.cstore || state.syncing) return;
    state.syncing = true; refreshNet(); // set synchronously (before any await) so two 'online' events can't both run
    var merged = false;
    try {
      if (!(await ensureSession())) return;
      if (!(await ensureBackend())) return;
      var forks = [];
      var ops = await state.cstore.pending();
      for (var i = 0; i < ops.length; i++) {
        var op = ops[i];
        try {
          if (op.op === 'del') { await rawBackend.del(op.id); }
          else {
            try {
              var r = await rawBackend.put(op.id, op.blob, op.baseVersion);
              // keep our in-memory version counters current so a later edit of the
              // same shared blob doesn't needlessly 409 against the just-synced one.
              if (op.id === 'index' && r && r.version != null) state.indexVersion = r.version;
              else if (op.id === 'tasks' && r && r.version != null) state.tasksVersion = r.version;
            } catch (e) {
              if (e && e.status === 409) { var f = await resolveConflict(op); if (f) forks.push(f); merged = true; }
              else throw e;
            }
          }
          await state.cstore.dequeue(op.seq);
        } catch (_e) { break; } // transient failure → leave the rest queued, retry later
      }
      if (forks.length) { await loadIndex(); await mutateIndex(function (ix) { forks.forEach(function (f) { ix.notes.push(f); }); }); }
      await state.cstore.warm().catch(function () {});
      // Only re-sync in-memory state from the server when a merge/fork actually
      // changed it — a clean push leaves local state already authoritative, and
      // reloading it would race with whatever the user is doing right now.
      if (merged) {
        await loadIndex(); await loadTasks();
        if (state.noteId && !state.index.notes.some(function (n) { return n.id === state.noteId; })) clearEditor();
        renderWorkspaces(); renderNotes(); updateBadge();
      }
    } finally { state.syncing = false; refreshNet(); }
  }
  // A 409 on push: the shared blob changed on the server while we were offline.
  async function resolveConflict(op) {
    var server = await rawBackend.get(op.id);
    if (op.id === 'index' || op.id === 'tasks') {
      var mine = await E2E.decryptJSON(state.dek, op.blob);
      var theirs = server ? await E2E.decryptJSON(state.dek, server) : (op.id === 'index' ? { workspaces: [], notes: [] } : { items: [] });
      var merged = op.id === 'index' ? Merge.mergeIndex(mine, theirs) : Merge.mergeTasks(mine, theirs);
      await rawBackend.put(op.id, await E2E.encryptJSON(state.dek, merged), server ? server.version : undefined);
      return null;
    }
    if (op.id.indexOf('note-') === 0) { // keep both: save my edit as a "(offline copy)"
      var mineNote = await E2E.decryptJSON(state.dek, op.blob);
      var newId = randHex();
      var fork = { id: newId, wsId: mineNote.wsId, title: (mineNote.title || 'Untitled') + ' (offline copy)', body: mineNote.body || '', updatedAt: Date.now(), attachments: mineNote.attachments || [] };
      await rawBackend.put('note-' + newId, await E2E.encryptJSON(state.dek, fork));
      return { id: newId, wsId: fork.wsId, title: fork.title, updatedAt: fork.updatedAt };
    }
    await rawBackend.put(op.id, op.blob, server ? server.version : undefined); // attachments: last-writer-wins
    return null;
  }

  // ---- rendering ----
  function renderWorkspaces() {
    var el = $('wsList'); el.innerHTML = '';
    state.index.workspaces.forEach(function (w) {
      var b = document.createElement('button'); b.className = 'ws' + (w.id === state.wsId ? ' active' : ''); b.textContent = w.name;
      b.onclick = function () { state.wsId = w.id; state.noteId = null; renderWorkspaces(); renderNotes(); clearEditor(); };
      el.appendChild(b);
    });
  }
  function renderNotes() {
    var el = $('noteList'); el.innerHTML = '';
    var q = (state.search || '').trim().toLowerCase();
    var notes = state.index.notes
      .filter(function (n) { return n.wsId === state.wsId; })
      .filter(function (n) {
        if (!q) return true;
        if (String(n.title || '').toLowerCase().indexOf(q) >= 0) return true;
        var body = state.bodyCache[n.id]; // populated by a body search (ensureBodies)
        return body != null && body.toLowerCase().indexOf(q) >= 0;
      })
      .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
    if (!notes.length) { el.innerHTML = '<div class="empty">' + (q ? 'No notes match “' + esc(q) + '”.' : 'No notes yet.') + '</div>'; return; }
    notes.forEach(function (n) {
      var b = document.createElement('button'); b.className = 'note' + (n.id === state.noteId ? ' active' : '');
      b.innerHTML = '<span class="nt">' + esc(n.title || 'Untitled') + '</span>';
      b.onclick = function () { openNote(n.id); };
      el.appendChild(b);
    });
  }
  function clearEditor() { state.noteId = null; state.note = null; $('noteTitle').value = ''; $('noteBody').value = ''; $('attList').innerHTML = ''; $('editor').classList.add('hidden'); if (!state.viewTasks) $('noDoc').classList.remove('hidden'); }

  async function openNote(id) {
    var b = await getBlob('note-' + id);
    if (!b) { renderNotes(); return; }
    state.note = await E2E.decryptJSON(state.dek, b);
    state.bodyCache[id] = state.note.body || '';
    state.noteId = id;
    $('tasksView').classList.add('hidden'); state.viewTasks = false;
    $('noDoc').classList.add('hidden'); $('editor').classList.remove('hidden');
    $('noteTitle').value = state.note.title || ''; $('noteBody').value = state.note.body || '';
    if (!Array.isArray(state.note.attachments)) state.note.attachments = [];
    renderAttachments();
    renderNotes();
  }
  async function createNote() {
    var id = randHex();
    var note = { id: id, wsId: state.wsId, title: 'Untitled', body: '', updatedAt: Date.now(), attachments: [] };
    var enc = await E2E.encryptJSON(state.dek, note);
    await putBlob('note-' + id, enc);
    state.bodyCache[id] = '';
    await mutateIndex(function (ix) { ix.notes.push({ id: id, wsId: note.wsId, title: note.title, updatedAt: note.updatedAt }); });
    state.note = note; state.noteId = id;
    $('tasksView').classList.add('hidden'); state.viewTasks = false;
    $('noDoc').classList.add('hidden'); $('editor').classList.remove('hidden');
    $('noteTitle').value = note.title; $('noteBody').value = ''; $('noteTitle').focus(); $('noteTitle').select();
    renderAttachments();
    renderNotes();
  }
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNote, 600); $('saveState').textContent = 'saving…'; }
  async function saveNote() {
    if (!state.note) return;
    state.note.title = $('noteTitle').value; state.note.body = $('noteBody').value; state.note.updatedAt = Date.now();
    var enc = await E2E.encryptJSON(state.dek, state.note);
    try {
      var r = await putBlob('note-' + state.note.id, enc); // last-writer-wins for note bodies
      state.bodyCache[state.note.id] = state.note.body;
      await mutateIndex(function (ix) { var e = ix.notes.find(function (n) { return n.id === state.note.id; }); if (e) { e.title = state.note.title; e.updatedAt = state.note.updatedAt; } });
      $('saveState').textContent = (r && r.queued) ? 'saved offline ⏳' : 'saved ✓'; renderNotes(); refreshNet();
    } catch (e) { $('saveState').textContent = 'save failed: ' + e.message; }
  }
  async function deleteNote() {
    if (!state.noteId) return;
    if (!(await dlg.confirm('This permanently deletes the note and its attachments. This cannot be undone.', { title: 'Delete note', okText: 'Delete', danger: true }))) return;
    var id = state.noteId;
    // remove the note's attachment blobs too, so they aren't orphaned in storage
    var atts = (state.note && state.note.attachments) || [];
    for (var i = 0; i < atts.length; i++) { try { await delBlob('att-' + atts[i].id); } catch (_e) { /* best effort */ } }
    await delBlob('note-' + id);
    delete state.bodyCache[id];
    await mutateIndex(function (ix) { ix.notes = ix.notes.filter(function (n) { return n.id !== id; }); });
    clearEditor(); renderNotes();
  }
  // ---- attachments (each file is its own DEK-encrypted blob; the note keeps
  //      only { id, name, type, size } metadata) ----
  function readFileBytes(file) { return new Promise(function (res, rej) { var fr = new FileReader(); fr.onload = function () { res(new Uint8Array(fr.result)); }; fr.onerror = function () { rej(new Error('could not read the file')); }; fr.readAsArrayBuffer(file); }); }
  async function handleAttach(file) {
    if (!file || !state.note) return;
    if (file.size > MAX_ATT) { $('saveState').textContent = 'file too large (max 5 MB)'; return; }
    $('saveState').textContent = 'encrypting…';
    try {
      var bytes = await readFileBytes(file);
      var id = randHex();
      await putBlob('att-' + id, await E2E.encryptBytes(state.dek, bytes));
      state.note.attachments.push({ id: id, name: file.name || 'file', type: file.type || 'application/octet-stream', size: file.size });
      await saveNote();
      renderAttachments();
      $('saveState').textContent = 'saved ✓';
    } catch (e) { $('saveState').textContent = 'attach failed: ' + e.message; }
  }
  async function fetchAttBytes(att) { var b = await getBlob('att-' + att.id); if (!b) throw new Error('attachment is missing'); return E2E.decryptBytes(state.dek, b); }
  async function loadImage(att, img) { try { var url = URL.createObjectURL(new Blob([await fetchAttBytes(att)], { type: att.type })); img.src = url; } catch (_e) { img.alt = '(unavailable)'; } }
  async function downloadAttachment(att) {
    try {
      var url = URL.createObjectURL(new Blob([await fetchAttBytes(att)], { type: att.type || 'application/octet-stream' }));
      var a = document.createElement('a'); a.href = url; a.download = att.name || 'attachment'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    } catch (e) { await dlg.alert('Could not open attachment: ' + e.message, 'Attachment'); }
  }
  async function deleteAttachment(id) {
    if (!(await dlg.confirm('Remove this attachment?', { title: 'Remove attachment', okText: 'Remove', danger: true }))) return;
    try { await delBlob('att-' + id); state.note.attachments = state.note.attachments.filter(function (a) { return a.id !== id; }); await saveNote(); renderAttachments(); }
    catch (e) { await dlg.alert('Could not remove the attachment: ' + e.message, 'Attachment'); }
  }
  function renderAttachments() {
    var el = $('attList'); el.innerHTML = '';
    var list = (state.note && state.note.attachments) || [];
    list.forEach(function (att) {
      var del = document.createElement('button'); del.className = 'attdel'; del.textContent = '×'; del.title = 'Remove'; del.onclick = function (ev) { ev.stopPropagation(); deleteAttachment(att.id); };
      var wrap = document.createElement('div');
      if (att.type && att.type.indexOf('image/') === 0) {
        wrap.className = 'att';
        var img = document.createElement('img'); img.alt = att.name; img.title = att.name + ' — click to open';
        img.onclick = function () { downloadAttachment(att); };
        wrap.appendChild(img); wrap.appendChild(del); el.appendChild(wrap);
        loadImage(att, img);
      } else {
        wrap.className = 'att file'; wrap.title = att.name + ' — click to download';
        var fn = document.createElement('span'); fn.className = 'fn'; fn.textContent = '📄 ' + att.name;
        fn.onclick = function () { downloadAttachment(att); };
        wrap.appendChild(fn); wrap.appendChild(del); el.appendChild(wrap);
      }
    });
  }

  async function addWorkspace() {
    var name = await dlg.prompt('Name for the new workspace:', { title: 'New workspace', placeholder: 'e.g. Project X', okText: 'Create' });
    if (name == null) return;
    name = name.trim(); if (!name) return;
    var id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
    await mutateIndex(function (ix) { ix.workspaces.push({ id: id, name: name }); });
    state.wsId = id; renderWorkspaces(); renderNotes(); clearEditor();
  }
  // ---- tasks (own encrypted blob) ----
  async function loadTasks() {
    var b = await getBlob('tasks');
    if (b) { state.tasks = await E2E.decryptJSON(state.dek, b); state.tasksVersion = b.version; if (!Array.isArray(state.tasks.items)) state.tasks.items = []; }
    else {
      state.tasks = { v: 1, items: [] };
      state.tasksVersion = (await putBlob('tasks', await E2E.encryptJSON(state.dek, state.tasks))).version || 0;
    }
  }
  async function mutateTasks(fn) {
    fn(state.tasks);
    var enc = await E2E.encryptJSON(state.dek, state.tasks);
    try {
      state.tasksVersion = (await putBlob('tasks', enc, state.tasksVersion)).version;
    } catch (e) {
      if (!(e && e.status === 409)) throw e;
      var fresh = await getBlob('tasks');
      state.tasks = await E2E.decryptJSON(state.dek, fresh); state.tasksVersion = fresh.version;
      fn(state.tasks);
      enc = await E2E.encryptJSON(state.dek, state.tasks);
      state.tasksVersion = (await putBlob('tasks', enc, state.tasksVersion)).version;
    }
    updateBadge(); refreshNet();
  }
  function updateBadge() {
    var n = T.activeCount((state.tasks && state.tasks.items) || [], T.todayStr());
    var el = $('taskBadge');
    if (n > 0) { el.textContent = n; el.classList.remove('hidden'); } else { el.classList.add('hidden'); }
  }
  function taskRow(it) {
    var row = document.createElement('div'); row.className = 'task-row' + (it.done ? ' done' : '');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!it.done; cb.onchange = function () { toggleDone(it.id); };
    var tx = document.createElement('span'); tx.className = 'tx'; tx.textContent = it.text || '(untitled task)';
    row.appendChild(cb); row.appendChild(tx);
    if (it.due) { var d = document.createElement('span'); d.className = 'due'; d.textContent = it.due; row.appendChild(d); }
    if (it.recur) { var rc = document.createElement('span'); rc.className = 'recur'; rc.textContent = '↻ ' + (T.RECUR_LABEL[it.recur] || it.recur); rc.title = 'Repeats ' + (T.RECUR_LABEL[it.recur] || it.recur); row.appendChild(rc); }
    var del = document.createElement('button'); del.className = 'del'; del.textContent = '×'; del.title = 'Delete'; del.onclick = function () { deleteTask(it.id); };
    row.appendChild(del);
    return row;
  }
  function renderTasks() {
    var g = T.groupTasks((state.tasks && state.tasks.items) || [], T.todayStr());
    var order = [['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming'], ['someday', 'Someday'], ['done', 'Done']];
    var box = $('taskGroups'); box.innerHTML = ''; var any = false;
    order.forEach(function (pair) {
      var list = g[pair[0]]; if (!list.length) return; any = true;
      var sec = document.createElement('div'); sec.className = 'tgroup ' + pair[0];
      sec.innerHTML = '<h3>' + pair[1] + ' (' + list.length + ')</h3>';
      list.forEach(function (it) { sec.appendChild(taskRow(it)); });
      box.appendChild(sec);
    });
    if (!any) box.innerHTML = '<div class="empty">No tasks yet. Add one above.</div>';
  }
  function openTasks() { $('editor').classList.add('hidden'); $('noDoc').classList.add('hidden'); $('tasksView').classList.remove('hidden'); state.viewTasks = true; renderTasks(); }
  function closeTasks() { $('tasksView').classList.add('hidden'); state.viewTasks = false; if (state.noteId) $('editor').classList.remove('hidden'); else $('noDoc').classList.remove('hidden'); }
  async function addTask() {
    var text = $('taskText').value.trim(); if (!text) return;
    var due = $('taskDue').value || null;
    var recur = $('taskRecur').value || null;
    var task = T.newTask(text, due, recur);
    await mutateTasks(function (t) { t.items.push(task); });
    $('taskText').value = ''; $('taskDue').value = ''; $('taskRecur').value = ''; renderTasks(); $('taskText').focus();
  }
  async function toggleDone(id) {
    await mutateTasks(function (t) {
      var it = t.items.find(function (x) { return x.id === id; }); if (!it) return;
      // Completing a recurring task with a due date advances it to the next
      // occurrence and keeps it active, instead of marking it done.
      if (!it.done && it.recur && it.due) { it.due = T.nextDue(it.due, it.recur); }
      else { it.done = !it.done; it.completedAt = it.done ? Date.now() : null; }
    });
    renderTasks();
  }
  async function deleteTask(id) {
    await mutateTasks(function (t) { t.items = t.items.filter(function (x) { return x.id !== id; }); });
    renderTasks();
  }

  // Fetch + decrypt every note body into the cache (for body search / export).
  async function ensureBodies() {
    var missing = state.index.notes.filter(function (n) { return state.bodyCache[n.id] === undefined; });
    for (var i = 0; i < missing.length; i++) {
      var n = missing[i];
      try { var b = await getBlob('note-' + n.id); state.bodyCache[n.id] = b ? ((await E2E.decryptJSON(state.dek, b)).body || '') : ''; }
      catch (_e) { state.bodyCache[n.id] = ''; }
    }
  }
  // Export the whole vault as one Markdown file — decrypted here, in the browser.
  async function exportMd() {
    var btn = $('exportBtn'); var prev = btn.textContent; btn.textContent = 'Exporting…'; btn.disabled = true;
    try {
      await ensureBodies();
      var notes = state.index.notes.map(function (n) { return { wsId: n.wsId, title: n.title, body: state.bodyCache[n.id] || '', updatedAt: n.updatedAt }; });
      var md = X.toMarkdown({ username: state.username, exportedAt: new Date().toISOString(), workspaces: state.index.workspaces, notes: notes, tasks: (state.tasks && state.tasks.items) || [] });
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' })); a.download = 'cove-export-' + T.todayStr() + '.md';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    } catch (e) { await dlg.alert('Export failed: ' + e.message, 'Export'); }
    finally { btn.textContent = prev; btn.disabled = false; }
  }

  // Download a standalone, encrypted HTML copy that decrypts in any browser with
  // the passphrase — no server. Embeds the ciphertext blobs + the real crypto.
  async function downloadOffline() {
    var btn = $('offlineBtn'); var prev = btn.textContent; btn.textContent = 'Building…'; btn.disabled = true;
    try {
      var vault = must(await req('GET', '/api/e2e/vault')).vault;
      var blobs = {};
      var ix = await getBlob('index'); if (ix) blobs.index = { iv: ix.iv, ct: ix.ct };
      for (var i = 0; i < state.index.notes.length; i++) { var n = state.index.notes[i]; var nb = await getBlob('note-' + n.id); if (nb) blobs['note-' + n.id] = { iv: nb.iv, ct: nb.ct }; }
      var tb = await getBlob('tasks'); if (tb) blobs.tasks = { iv: tb.iv, ct: tb.ct };
      var cryptoSrc = await (await fetch('/js/e2e-crypto.js')).text();
      var html = window.CoveE2EViewer.buildViewer({ cryptoSrc: cryptoSrc, data: { vault: vault, blobs: blobs }, username: state.username, generatedAt: new Date().toISOString() });
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' })); a.download = 'cove-offline-' + T.todayStr() + '.html';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
    } catch (e) { await dlg.alert('Offline copy failed: ' + e.message, 'Offline copy'); }
    finally { btn.textContent = prev; btn.disabled = false; }
  }

  async function changePassphrase() {
    var vals = await dlg.form({
      title: 'Change passphrase',
      message: 'Enter your current passphrase and a new one (at least 8 characters).',
      fields: [
        { name: 'cur', label: 'Current passphrase', type: 'password', autocomplete: 'current-password' },
        { name: 'np', label: 'New passphrase', type: 'password', autocomplete: 'new-password' },
        { name: 'cf', label: 'Confirm new passphrase', type: 'password', autocomplete: 'new-password' },
      ],
      validate: function (v) {
        if (!v.cur) return 'Enter your current passphrase.';
        if (v.np.length < 8) return 'New passphrase must be at least 8 characters.';
        if (v.np !== v.cf) return 'New passphrases do not match.';
        return null;
      },
      buttons: [{ label: 'Cancel', value: null }, { label: 'Change passphrase', collect: true, primary: true }],
    });
    if (!vals) return;
    try {
      // We hold a session, so fetch the current descriptor directly (no prelogin).
      var v = must(await req('GET', '/api/e2e/vault')).vault;
      var changed = await E2E.changePassphrase(v, vals.cur, vals.np); // throws if the current passphrase is wrong
      must(await req('POST', '/api/e2e/passphrase', { vault: changed.vault, authHash: changed.authHash }));
      await dlg.alert('Your passphrase has been changed.', 'Passphrase changed');
    } catch (e) { await dlg.alert('Could not change passphrase: ' + e.message, 'Change passphrase'); }
  }

  // ---- wire up ----
  window.addEventListener('DOMContentLoaded', function () {
    $('authForm').addEventListener('submit', function (e) { e.preventDefault(); doAuth(); });
    $('toggleMode').addEventListener('click', function () { state.registerMode = !state.registerMode; showAuth(); });
    $('recoveryConfirm').addEventListener('click', function () { $('recoveryModal').classList.add('hidden'); enterApp(); });
    $('logoutBtn').addEventListener('click', logout);
    $('newNoteBtn').addEventListener('click', createNote);
    $('newWsBtn').addEventListener('click', addWorkspace);
    $('deleteNoteBtn').addEventListener('click', deleteNote);
    $('changePassBtn').addEventListener('click', changePassphrase);
    $('bioEnrollBtn').addEventListener('click', bioEnroll);
    $('pinEnrollBtn').addEventListener('click', pinEnroll);
    $('bioUnlockBtn').addEventListener('click', deviceUnlock);
    $('noteTitle').addEventListener('input', scheduleSave);
    $('noteBody').addEventListener('input', scheduleSave);
    $('noteSearch').addEventListener('input', async function () {
      state.search = $('noteSearch').value;
      renderNotes(); // instant title match first
      if (state.search.trim().length >= 2) { await ensureBodies(); renderNotes(); } // then include bodies
    });
    $('exportBtn').addEventListener('click', exportMd);
    $('offlineBtn').addEventListener('click', downloadOffline);
    $('connectDriveBtn').addEventListener('click', async function () {
      try { var r = must(await req('GET', '/api/drive/authorize')); window.location.href = r.url; } // Google → /api/drive/callback → back here
      catch (e) { await dlg.alert('Could not start Google sign-in: ' + e.message, 'Google Drive'); }
    });
    $('attachBtn').addEventListener('click', function () { $('attFile').click(); });
    $('attFile').addEventListener('change', function (e) { var f = e.target.files && e.target.files[0]; if (f) handleAttach(f); e.target.value = ''; });
    $('tasksBtn').addEventListener('click', function () { if (state.viewTasks) closeTasks(); else openTasks(); });
    $('addTaskBtn').addEventListener('click', addTask);
    $('taskText').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addTask(); } });
    $('forgotLink').addEventListener('click', function () { $('authForm').classList.add('hidden'); $('toggleMode').classList.add('hidden'); $('forgotLink').classList.add('hidden'); $('recoverForm').classList.remove('hidden'); });
    $('backToLogin').addEventListener('click', function () { $('recoverForm').classList.add('hidden'); showAuth(); });
    $('recoverForm').addEventListener('submit', function (e) { e.preventDefault(); doRecover(); });
    // React to connectivity changes: flip the badge / read-only lock, and re-warm
    // the cache when we come back online.
    window.addEventListener('online', function () { state.online = true; refreshNet(); syncOutbox(); });
    window.addEventListener('offline', function () { state.online = false; refreshNet(); });
    // Service worker so the app shell loads with no network (offline launch).
    if ('serviceWorker' in navigator) { try { navigator.serviceWorker.register('/e2e-sw.js'); } catch (_e) { /* non-fatal */ } }
    boot();
  });
})();
