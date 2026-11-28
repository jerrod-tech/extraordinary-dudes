/* Connects the league site to its Cloudflare Worker. Provides the same small
   database / user / assets interface the page was written against. */
(function () {
  if (window.claude) return;                       // another runtime already supplied one
  var API = String(window.LEAGUE_API || '').replace(/\/+$/, '');
  var TK = 'fd-league-token';
  var token = null, me = null, authCbs = [];
  try { token = localStorage.getItem(TK); } catch (e) {}
  var state = { rev: null, docs: null };           // docs: {col: Map(id -> data)}
  var listeners = [], loaded = false, polling = null, timer = null, lastErr = null;

  function codeErr(j, status) { var m = (j && j.error) || ('http_' + status); return { code: m, message: m, status: status }; }
  async function call(method, path, bodyObj) {
    if (!API) throw { code: 'not_configured', message: 'The league server address has not been set up yet' };
    var headers = {};
    if (bodyObj !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = 'Bearer ' + token;
    var r;
    try { r = await fetch(API + path, { method: method, headers: headers, body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined }); }
    catch (e) { throw { code: 'unavailable', message: 'Cannot reach the league server', status: 0 }; }
    var j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw codeErr(j, r.status);
    return j;
  }

  /* ----- polled snapshot of all league data ----- */
  function applyState(j) {
    var d = {};
    Object.keys(j.docs).forEach(function (c) { d[c] = new Map(j.docs[c].map(function (x) { return [x.id, x.data]; })); });
    state.docs = d; state.rev = j.rev; loaded = true;
  }
  function colSnap(col) {
    var m = (state.docs && state.docs[col]) || new Map();
    var docs = [...m.entries()].sort(function (a, b) { return a[0] < b[0] ? -1 : 1; }).map(function (e) { return mkSnap(e[0], e[1]); });
    return { docs: docs, size: docs.length, empty: !docs.length };
  }
  function mkSnap(id, data) { return { id: id, exists: data !== undefined, data: function () { return data === undefined ? undefined : JSON.parse(JSON.stringify(data)); } }; }
  function docSnap(col, id) { var m = state.docs && state.docs[col]; return mkSnap(id, m ? m.get(id) : undefined); }
  function fire() {
    listeners.slice().forEach(function (l) {
      try { l.kind === 'col' ? l.fn(colSnap(l.col)) : l.fn(docSnap(l.col, l.id)); } catch (e) { console.error(e); }
    });
  }
  function fireErr(e) { listeners.slice().forEach(function (l) { if (l.err) try { l.err(e); } catch (x) {} }); }
  function poll(force) {
    if (polling) return polling;
    polling = (async function () {
      try {
        var j = await call('GET', '/state' + (state.rev !== null ? '?rev=' + state.rev : ''));
        if (!j.same) { applyState(j); fire(); } else if (lastErr) { fire(); }
        lastErr = null;
      } catch (e) { lastErr = e; fireErr(e); }
      finally { polling = null; }
    })();
    return polling;
  }
  function startTimer() {
    if (timer) return;
    timer = setInterval(function () { if (document.visibilityState === 'visible') poll(); }, 20000);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') poll(); });
  }
  function listen(l) {
    listeners.push(l); startTimer();
    if (loaded) setTimeout(function () { l.kind === 'col' ? l.fn(colSnap(l.col)) : l.fn(docSnap(l.col, l.id)); }, 0); else poll();
    return function () { listeners = listeners.filter(function (x) { return x !== l; }); };
  }
  async function write(method, path, data) { var j = await call(method, path, data === undefined ? undefined : { data: data }); await poll(true); return j; }
  function docRef(col, id) {
    return {
      id: id, path: col + '/' + id,
      get: async function () { if (!loaded) await poll(); return docSnap(col, id); },
      set: function (d) { return write('PUT', '/db/' + col + '/' + id, d); },
      update: function (d) { return write('PATCH', '/db/' + col + '/' + id, d); },
      delete: function () { return write('DELETE', '/db/' + col + '/' + id); },
      onSnapshot: function (fn, err) { return listen({ kind: 'doc', col: col, id: id, fn: fn, err: err }); }
    };
  }
  var db = {
    doc: function (p) { var a = p.split('/'); return docRef(a[0], a[1]); },
    collection: function (col) {
      return {
        path: col,
        doc: function (id) { return docRef(col, id); },
        add: async function (d) { var j = await write('POST', '/db/' + col, d); return docRef(col, j.id); },
        onSnapshot: function (fn, err) { return listen({ kind: 'col', col: col, fn: fn, err: err }); }
      };
    }
  };

  /* ----- accounts ----- */
  function setMe(u, t) {
    me = u || null; token = u ? t : null;
    try { u ? localStorage.setItem(TK, t) : localStorage.removeItem(TK); } catch (e) {}
    authCbs.forEach(function (cb) { try { cb(me); } catch (e) { console.error(e); } });
  }
  var auth = {
    login: async function (email, password) { var j = await call('POST', '/auth/login', { email: email, password: password }); setMe(j.user, j.token); poll(true); return j.user; },
    register: async function (name, email, password) { var j = await call('POST', '/auth/register', { name: name, email: email, password: password }); setMe(j.user, j.token); poll(true); return j.user; },
    logout: async function () { try { await call('POST', '/auth/logout', {}); } catch (e) {} setMe(null); },
    changePassword: function (oldPassword, newPassword) { return call('POST', '/auth/change-password', { oldPassword: oldPassword, newPassword: newPassword }); },
    listUsers: async function () { return (await call('GET', '/admin/users')).users; },
    resetPassword: function (email, password) { return call('POST', '/admin/reset-password', { email: email, password: password }); },
    onChange: function (cb) { authCbs.push(cb); },
    current: function () { return me; },
    configured: !!API
  };
  var ready = (async function () {
    if (token && API) {
      try { me = (await call('GET', '/auth/me')).user; }
      catch (e) { if (e.status === 401) { token = null; try { localStorage.removeItem(TK); } catch (x) {} } }
    }
  })();

  /* ----- images (hero art) ----- */
  function shrink(file) {
    return new Promise(function (res, rej) {
      var img = new Image(), u = URL.createObjectURL(file);
      img.onload = function () {
        var s = Math.min(1, 1600 / img.width), c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(u);
        var q = 0.82, out = c.toDataURL('image/jpeg', q);
        while (out.length > 680000 && q > 0.3) { q -= 0.1; out = c.toDataURL('image/jpeg', q); }
        if (out.length > 680000) return rej({ code: 'Image is too large, try a smaller one' });
        res(out.split(',')[1]);
      };
      img.onerror = function () { rej({ code: 'That file is not an image' }); };
      img.src = u;
    });
  }
  var assets = {
    url: function (id) { return API + '/assets/' + encodeURIComponent(id); },
    upload: async function (file) { var b64 = await shrink(file); var j = await call('POST', '/assets', { type: 'image/jpeg', data: b64 }); return { id: j.id, url: assets.url(j.id) }; }
  };

  var user = {
    id: async function () { await ready; return me ? me.id : null; },
    canEdit: function () { return !!(me && me.admin); },
    isOwner: function () { return !!(me && me.admin); },
    can: function () { return true; },
    auth: auth
  };
  window.claude = { use: async function (name) { await ready; if (name === 'db') return db; if (name === 'user') return user; if (name === 'assets') return assets; return null; } };
})();
