/* League of Extra-Ordinary Dudes: sync + login backend
   Cloudflare Worker + D1. Single file so it can be pasted into the dashboard editor.
   Bindings needed:  DB (D1 database)
   Variables needed: ADMIN_EMAILS (comma separated emails that are league admins, e.g. Atlas)            */

const COLS = ['config', 'players', 'results', 'signups', 'decks', 'board'];
const SELF_COLS = ['signups', 'decks', 'board'];      // players may write the doc whose id is their own account id
const MAX_DOC = 60000;
const ITERS = 20000;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400'
};
const json = (d, s = 200, extra = {}) => new Response(JSON.stringify(d), { status: s, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const fail = (code, s = 400) => json({ error: code }, s);

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, iters INTEGER NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (col, id))',
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS attempts (k TEXT PRIMARY KEY, n INTEGER NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL)'
];
let ready = false;
async function ensureSchema(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  ready = true;
}

/* ---------- helpers ---------- */
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function pbkdf2(password, saltHex, iters) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: iters }, key, 256));
}
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const cleanEmail = e => String(e || '').trim().toLowerCase();
const okEmail = e => e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);
const isAdminEmail = (env, email) => String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean).includes(email);
async function bump(env) { await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('rev', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1").run(); }
async function rev(env) { const r = await env.DB.prepare("SELECT v FROM meta WHERE k = 'rev'").first(); return r ? r.v : 0; }
async function hit(env, key, limit, windowMs) {            // returns false when the limit is exceeded
  const now = Date.now();
  const r = await env.DB.prepare('SELECT n, ts FROM attempts WHERE k = ?').bind(key).first();
  if (!r || now - r.ts > windowMs) { await env.DB.prepare('INSERT OR REPLACE INTO attempts (k, n, ts) VALUES (?, 1, ?)').bind(key, now).run(); return true; }
  if (r.n >= limit) return false;
  await env.DB.prepare('UPDATE attempts SET n = n + 1 WHERE k = ?').bind(key).run();
  return true;
}
async function clearHits(env, key) { await env.DB.prepare('DELETE FROM attempts WHERE k = ?').bind(key).run(); }
async function body(request) { try { return await request.json(); } catch (e) { return null; } }

async function authUser(request, env) {
  const h = request.headers.get('Authorization') || '';
  const m = /^Bearer ([a-f0-9]{64})$/.exec(h);
  if (!m) return null;
  const th = await sha256(m[1]);
  const row = await env.DB.prepare('SELECT u.id, u.email, u.name, s.exp FROM sessions s JOIN users u ON u.id = s.uid WHERE s.th = ?').bind(th).first();
  if (!row) return null;
  if (row.exp < Date.now()) { await env.DB.prepare('DELETE FROM sessions WHERE th = ?').bind(th).run(); return null; }
  return { id: row.id, email: row.email, name: row.name, admin: isAdminEmail(env, row.email), th };
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email, admin: !!u.admin });
async function newSession(env, uid) {
  const token = rand(32);
  await env.DB.prepare('INSERT INTO sessions (th, uid, exp) VALUES (?, ?, ?)').bind(await sha256(token), uid, Date.now() + SESSION_MS).run();
  return token;
}

/* ---------- document rules ---------- */
function canWrite(user, col, id) {
  if (!user) return false;
  if (user.admin) return true;
  return SELF_COLS.includes(col) && id === user.id;
}
const goodId = id => /^[A-Za-z0-9_-]{1,64}$/.test(id || '');

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      const parts = url.pathname.split('/').filter(Boolean);
      const m = request.method;
      const ip = request.headers.get('CF-Connecting-IP') || 'local';

      if (url.pathname === '/' || url.pathname === '/ping') return json({ ok: true, name: 'league-sync' });

      /* ----- accounts ----- */
      if (parts[0] === 'auth') {
        if (parts[1] === 'register' && m === 'POST') {
          const b = await body(request); if (!b) return fail('bad_request');
          const email = cleanEmail(b.email), name = cleanName(b.name), pw = String(b.password || '');
          if (!okEmail(email)) return fail('Enter a valid email address');
          if (name.length < 2) return fail('Enter your name (at least 2 letters)');
          if (pw.length < 8 || pw.length > 200) return fail('Password must be at least 8 characters');
          if (!(await hit(env, 'reg:' + ip, 20, 3600e3))) return fail('Too many sign-ups from this network. Try again later', 429);
          if (await env.DB.prepare('SELECT 1 AS x FROM users WHERE email = ?').bind(email).first()) return fail('That email already has an account. Sign in instead', 409);
          const id = 'u' + rand(8), salt = rand(16), hash = await pbkdf2(pw, salt, ITERS);
          await env.DB.prepare('INSERT INTO users (id, email, name, salt, hash, iters, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, email, name, salt, hash, ITERS, Date.now()).run();
          const token = await newSession(env, id);
          return json({ token, user: publicUser({ id, email, name, admin: isAdminEmail(env, email) }) });
        }
        if (parts[1] === 'login' && m === 'POST') {
          const b = await body(request); if (!b) return fail('bad_request');
          const email = cleanEmail(b.email), pw = String(b.password || '');
          const key = 'login:' + email;
          if (!(await hit(env, key, 8, 15 * 60e3))) return fail('Too many attempts. Wait 15 minutes or ask Atlas to reset your password', 429);
          const u = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
          const computed = u ? await pbkdf2(pw, u.salt, u.iters) : await pbkdf2(pw, '00'.repeat(16), ITERS);
          if (!u || !same(computed, u.hash)) return fail('Email or password is not right', 401);
          await clearHits(env, key);
          const token = await newSession(env, u.id);
          return json({ token, user: publicUser({ ...u, admin: isAdminEmail(env, u.email) }) });
        }
        const user = await authUser(request, env);
        if (parts[1] === 'me' && m === 'GET') return user ? json({ user: publicUser(user) }) : fail('signed_out', 401);
        if (parts[1] === 'logout' && m === 'POST') { if (user) await env.DB.prepare('DELETE FROM sessions WHERE th = ?').bind(user.th).run(); return json({ ok: true }); }
        if (parts[1] === 'change-password' && m === 'POST') {
          if (!user) return fail('signed_out', 401);
          const b = await body(request); if (!b) return fail('bad_request');
          const nw = String(b.newPassword || '');
          if (nw.length < 8 || nw.length > 200) return fail('New password must be at least 8 characters');
          const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          if (!same(await pbkdf2(String(b.oldPassword || ''), u.salt, u.iters), u.hash)) return fail('Current password is not right', 401);
          const salt = rand(16);
          await env.DB.prepare('UPDATE users SET salt = ?, hash = ?, iters = ? WHERE id = ?').bind(salt, await pbkdf2(nw, salt, ITERS), ITERS, user.id).run();
          await env.DB.prepare('DELETE FROM sessions WHERE uid = ? AND th != ?').bind(user.id, user.th).run();
          return json({ ok: true });
        }
        return fail('not_found', 404);
      }

      /* ----- admin tools ----- */
      if (parts[0] === 'admin') {
        const user = await authUser(request, env);
        if (!user || !user.admin) return fail('forbidden', 403);
        if (parts[1] === 'users' && m === 'GET') {
          const r = await env.DB.prepare('SELECT id, name, email, created FROM users ORDER BY created DESC LIMIT 500').all();
          return json({ users: r.results });
        }
        if (parts[1] === 'reset-password' && m === 'POST') {
          const b = await body(request); if (!b) return fail('bad_request');
          const email = cleanEmail(b.email), pw = String(b.password || '');
          if (pw.length < 8 || pw.length > 200) return fail('Temporary password must be at least 8 characters');
          const u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
          if (!u) return fail('No account with that email', 404);
          const salt = rand(16);
          await env.DB.prepare('UPDATE users SET salt = ?, hash = ?, iters = ? WHERE id = ?').bind(salt, await pbkdf2(pw, salt, ITERS), ITERS, u.id).run();
          await env.DB.prepare('DELETE FROM sessions WHERE uid = ?').bind(u.id).run();
          await clearHits(env, 'login:' + email);
          return json({ ok: true });
        }
        return fail('not_found', 404);
      }

      /* ----- shared league data ----- */
      if (parts[0] === 'state' && m === 'GET') {
        const have = url.searchParams.get('rev');
        const cur = await rev(env);
        if (have !== null && String(cur) === have) return json({ rev: cur, same: true });
        const r = await env.DB.prepare('SELECT col, id, data FROM docs').all();
        const docs = {}; COLS.forEach(c => docs[c] = []);
        for (const row of r.results) if (docs[row.col]) docs[row.col].push({ id: row.id, data: JSON.parse(row.data) });
        return json({ rev: cur, docs });
      }
      if (parts[0] === 'db') {
        const col = parts[1], id = parts[2];
        if (!COLS.includes(col)) return fail('not_found', 404);
        const user = await authUser(request, env);
        if (m === 'POST' && !id) {
          if (!user || !user.admin) return fail('forbidden', 403);
          const b = await body(request);
          if (!b || typeof b.data !== 'object' || b.data === null || Array.isArray(b.data)) return fail('bad_request');
          const s = JSON.stringify(b.data); if (s.length > MAX_DOC) return fail('too_large', 413);
          const nid = rand(8);
          await env.DB.prepare('INSERT INTO docs (col, id, data, ts) VALUES (?, ?, ?, ?)').bind(col, nid, s, Date.now()).run();
          await bump(env);
          return json({ id: nid });
        }
        if (!goodId(id)) return fail('bad_request');
        if (col === 'config' && id !== 'main') return fail('bad_request');
        if (m === 'PUT' || m === 'PATCH' || m === 'DELETE') {
          if (!user) return fail('Sign in first', 401);
          if (!canWrite(user, col, id)) return fail('forbidden', 403);
          if (m === 'DELETE') {
            await env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind(col, id).run();
            await bump(env);
            return json({ ok: true });
          }
          const b = await body(request);
          if (!b || typeof b.data !== 'object' || b.data === null || Array.isArray(b.data)) return fail('bad_request');
          let data = b.data;
          if (m === 'PATCH') {
            const cur = await env.DB.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
            if (!cur) return fail('not_found', 404);
            data = { ...JSON.parse(cur.data), ...data };
          }
          const s = JSON.stringify(data); if (s.length > MAX_DOC) return fail('too_large', 413);
          await env.DB.prepare('INSERT OR REPLACE INTO docs (col, id, data, ts) VALUES (?, ?, ?, ?)').bind(col, id, s, Date.now()).run();
          await bump(env);
          return json({ ok: true });
        }
        return fail('not_found', 404);
      }

      /* ----- uploaded images (hero art) ----- */
      if (parts[0] === 'assets') {
        if (m === 'POST' && !parts[1]) {
          const user = await authUser(request, env);
          if (!user || !user.admin) return fail('forbidden', 403);
          const b = await body(request);
          if (!b || !['image/jpeg', 'image/png', 'image/webp'].includes(b.type) || typeof b.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(b.data)) return fail('bad_request');
          if (b.data.length > 700000) return fail('Image is too large (about 500 KB max)', 413);
          const id = rand(10);
          await env.DB.prepare('INSERT INTO assets (id, type, data, ts) VALUES (?, ?, ?, ?)').bind(id, b.type, b.data, Date.now()).run();
          return json({ id });
        }
        if (m === 'GET' && parts[1] && /^[a-f0-9]{20}$/.test(parts[1])) {
          const a = await env.DB.prepare('SELECT type, data FROM assets WHERE id = ?').bind(parts[1]).first();
          if (!a) return fail('not_found', 404);
          const bin = atob(a.data); const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new Response(bytes, { headers: { ...CORS, 'Content-Type': a.type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
        }
        return fail('not_found', 404);
      }
      return fail('not_found', 404);
    } catch (err) {
      return json({ error: 'server_error', detail: String(err && err.message || err) }, 500);
    }
  }
};
