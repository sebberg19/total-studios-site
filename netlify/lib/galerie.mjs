// Banque d'images privée : codes clients, dossiers, URL signées vers le stockage R2 (compatible S3).
// Les fichiers ne sont jamais publics : chaque lien est signé, valide quelques heures, et n'est remis
// qu'après vérification du code côté serveur.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { ingest } from './stats.mjs';

/* ---------- Stockage des métadonnées (Netlify Blobs) ---------- */
let MEM = null;
function memStore() {
  const m = (MEM ||= new Map());
  return {
    async get(k, o) { const v = m.get(k); if (v === undefined) return null; return o && o.type === 'json' ? JSON.parse(v) : v; },
    async setJSON(k, v) { m.set(k, JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { blobs: [...m.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
  };
}
export const db = () => process.env.GALERIE_MEM ? memStore() : getStore({ name: 'galerie', consistency: 'strong' });

/* ---------- Signature SigV4 (URL pré-signées) ---------- */
const sha256 = d => createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => createHmac('sha256', k).update(d).digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function sigv4Query({ method, host, path, region = 'auto', ak, sk, now = new Date(), expires = 3600, query = {}, proto = 'https' }) {
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amz.slice(0, 8), scope = `${day}/${region}/s3/aws4_request`;
  const q = { ...query, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${ak}/${scope}`, 'X-Amz-Date': amz, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host' };
  const cq = Object.keys(q).sort().map(k => `${enc(k)}=${enc(q[k])}`).join('&');
  const canon = [method, path, cq, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amz, scope, sha256(canon)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + sk, day), region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', key).update(sts).digest('hex');
  return `${proto}://${host}${path}?${cq}&X-Amz-Signature=${sig}`;
}

export const r2Ready = () => !!(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET && (process.env.R2_ACCOUNT_ID || process.env.R2_ENDPOINT));
function r2Url(method, key, { expires = 3600, query = {} } = {}) {
  const ep = process.env.R2_ENDPOINT ? new URL(process.env.R2_ENDPOINT) : new URL(`https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  const path = '/' + [process.env.R2_BUCKET, ...key.split('/')].map(enc).join('/');
  return sigv4Query({ method, host: ep.host, path, ak: process.env.R2_ACCESS_KEY_ID, sk: process.env.R2_SECRET_ACCESS_KEY, expires, query, proto: ep.protocol.replace(':', '') });
}
const disp = name => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${enc(name)}`;

/* ---------- Utilitaires ---------- */
const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', ...headers } });
const H = v => createHash('sha256').update(String(v)).digest();
const same = (a, b) => timingSafeEqual(H(a), H(b));
const b64u = b => Buffer.from(b).toString('base64url');
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 9 }, () => ALPHA[randomInt(ALPHA.length)]).join('');
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmtCode = c => `${c.slice(0, 3)}-${c.slice(3, 6)}-${c.slice(6)}`;
const codeKey = c => 'code/' + sha256('c:' + c);
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
export function normPath(p) {
  const seg = String(p || '').split('/').map(s => clean(s, 60)).filter(Boolean);
  if (!seg.length || seg.length > 4 || seg.some(s => s === '.' || s === '..')) return '';
  return seg.join('/');
}
const mKey = (cid, path) => `m/${cid}/${sha256('p:' + path).slice(0, 20)}`;
const extOf = n => (String(n).match(/\.([A-Za-z0-9]{1,5})$/) || [, 'bin'])[1].toLowerCase();
const typeOf = (mime, name) => /^image\//.test(mime) || /\.(jpe?g|png|webp|gif|heic|heif|tiff?)$/i.test(name) ? 'image' : /^video\//.test(mime) || /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(name) ? 'video' : 'file';

async function secret(d) {
  let s = await d.get('sys/secret', { type: 'json' });
  if (!s) { s = { k: randomBytes(32).toString('hex') }; await d.setJSON('sys/secret', s); s = (await d.get('sys/secret', { type: 'json' })) || s; }
  return s.k;
}
const sign = (k, body) => b64u(createHmac('sha256', k).update(body).digest());
async function makeToken(d, cid) { const k = await secret(d); const body = b64u(JSON.stringify({ c: cid, e: Date.now() + 12 * 3600e3 })); return `${body}.${sign(k, body)}`; }
async function readToken(d, req) {
  const m = /(?:^|;\s*)tsg=([^;]+)/.exec(req.headers.get('cookie') || '');
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  const k = await secret(d);
  if (!same(sig, sign(k, body))) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (_) { return null; }
  if (!p || !p.c || p.e < Date.now()) return null;
  const c = await d.get('client/' + p.c, { type: 'json' });
  return c && c.active ? c : null;
}
const cookie = (v, age) => `tsg=${v}; Path=/api/galerie; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;

// Limite d'essais : 8 erreurs par 15 minutes et par appareil.
async function limited(d, ip, scope, max = 8) {
  const k = `rl/${scope}/${sha256('ip:' + ip).slice(0, 20)}`;
  const r = await d.get(k, { type: 'json' });
  return !!(r && Date.now() - r.t < 15 * 60e3 && r.n >= max);
}
async function fail(d, ip, scope) {
  const k = `rl/${scope}/${sha256('ip:' + ip).slice(0, 20)}`;
  const r = await d.get(k, { type: 'json' });
  const fresh = !r || Date.now() - r.t >= 15 * 60e3;
  await d.setJSON(k, { n: fresh ? 1 : r.n + 1, t: fresh ? Date.now() : r.t });
  await new Promise(r => setTimeout(r, 400));
}

/* ---------- Dossiers ---------- */
const getIndex = async (d, cid) => (await d.get('i/' + cid, { type: 'json' })) || { f: {} };
const getFolder = async (d, cid, path) => (await d.get(mKey(cid, path), { type: 'json' })) || { path, items: [] };
const pub = (it, withThumb) => ({ id: it.id, n: it.n, ty: it.ty, sz: it.sz, w: it.w, h: it.h, ts: it.ts, ...(withThumb && it.t ? { t: r2Url('GET', `c/${withThumb}/${it.id}/t.jpg`, { expires: 6 * 3600 }) } : {}) });
const keysOf = (cid, it) => [`c/${cid}/${it.id}/o.${it.x}`, ...(it.t ? [`c/${cid}/${it.id}/t.jpg`] : []), ...(it.p ? [`c/${cid}/${it.id}/p.jpg`] : [])];
const itemUrls = (cid, it) => ({ o: r2Url('GET', `c/${cid}/${it.id}/o.${it.x}`, { expires: 6 * 3600, query: { 'response-content-disposition': disp(it.n) } }), ...(it.p ? { p: r2Url('GET', `c/${cid}/${it.id}/p.jpg`, { expires: 6 * 3600 }) } : {}), ...(it.ty === 'video' ? { s: r2Url('GET', `c/${cid}/${it.id}/o.${it.x}`, { expires: 6 * 3600 }) } : {}) });

async function deleteObjects(keys) {
  await Promise.all(keys.map(async k => { try { await fetch(r2Url('DELETE', k, { expires: 300 }), { method: 'DELETE' }); } catch (e) { console.error('suppression', k, e && e.message); } }));
}

/* ---------- Mesure (rapport du dimanche) ---------- */
async function track(name, req, context) {
  if (process.env.GALERIE_MEM) return;
  try { await ingest(getStore({ name: 'stats', consistency: 'strong' }), { k: 'e', n: name, p: '/archive/' }, { ip: context && context.ip, ua: req.headers.get('user-agent'), geo: context && context.geo }); } catch (e) { console.error('track', e && e.message); }
}

/* ---------- Gestionnaire ---------- */
export async function handle(req, context) {
  const d = db();
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/galerie\/?/, '').replace(/\/$/, '');
  const ip = (context && context.ip) || 'inconnu';
  const body = async () => { try { const t = await req.text(); return t.length > 400000 ? {} : JSON.parse(t || '{}'); } catch (_) { return {}; } };

  // ----- Administration -----
  if (route.startsWith('admin/')) {
    const k = process.env.REPORT_KEY;
    if (!k) return J({ error: 'Introuvable' }, 404);
    if (await limited(d, ip, 'admin', 10)) return J({ error: 'Trop d’essais. Réessayez plus tard.' }, 429);
    if (!same(req.headers.get('x-admin-key') || '', k)) { await fail(d, ip, 'admin'); return J({ error: 'Clé invalide' }, 401); }
    const r = route.slice(6);
    const b = req.method === 'POST' ? await body() : {};
    const clients = async () => {
      const l = await d.list({ prefix: 'client/' });
      const out = [];
      for (const { key } of l.blobs) {
        const c = await d.get(key, { type: 'json' }); if (!c) continue;
        const ix = await getIndex(d, c.id); const fs = Object.values(ix.f);
        out.push({ id: c.id, name: c.name, code: fmtCode(c.code), active: c.active, created: c.created, folders: fs.length, files: fs.reduce((a, f) => a + f.n, 0), bytes: fs.reduce((a, f) => a + f.b, 0) });
      }
      return out.sort((a, b) => b.created - a.created);
    };
    if (r === 'state') return J({ ready: r2Ready(), clients: await clients() });
    if (r === 'leads') {
      const l = await d.list({ prefix: 'lead/' }), names = {};
      for (const { key } of (await d.list({ prefix: 'client/' })).blobs) { const c = await d.get(key, { type: 'json' }); if (c) names[c.id] = c.name; }
      const out = [];
      for (const { key } of l.blobs) { const x = await d.get(key, { type: 'json' }); if (x) out.push({ email: x.email, first: x.first, last: x.last, n: x.n, news: !!x.news, clients: (x.clients || []).map(i => names[i] || '?') }); }
      return J({ leads: out.sort((a, b) => b.last - a.last) });
    }
    if (r === 'client' && req.method === 'POST') {
      const name = clean(b.name, 80); if (!name) return J({ error: 'Nom requis' }, 400);
      const id = randomBytes(6).toString('hex'); let code;
      for (let i = 0; i < 5; i++) { code = newCode(); if (!(await d.get(codeKey(code), { type: 'json' }))) break; }
      await d.setJSON('client/' + id, { id, name, code, active: true, created: Date.now() });
      await d.setJSON(codeKey(code), { id });
      return J({ ok: true, id, code: fmtCode(code) });
    }
    if (r === 'client/update' && req.method === 'POST') {
      const c = await d.get('client/' + clean(b.id, 20), { type: 'json' }); if (!c) return J({ error: 'Client introuvable' }, 404);
      if (b.name !== undefined) c.name = clean(b.name, 80) || c.name;
      if (b.active !== undefined) c.active = !!b.active;
      if (b.regen) { await d.delete(codeKey(c.code)); c.code = newCode(); await d.setJSON(codeKey(c.code), { id: c.id }); }
      await d.setJSON('client/' + c.id, c);
      return J({ ok: true, code: fmtCode(c.code) });
    }
    if (!r2Ready()) return J({ error: 'Le stockage R2 n’est pas encore configuré.' }, 503);
    const cid = clean(b.client || url.searchParams.get('client'), 20);
    const cl = cid && await d.get('client/' + cid, { type: 'json' });
    if (!cl) return J({ error: 'Client introuvable' }, 404);
    if (r === 'folders') return J({ folders: Object.entries((await getIndex(d, cid)).f).map(([path, v]) => ({ path, ...v })) });
    if (r === 'folder') {
      const p = normPath(url.searchParams.get('path')); const f = await getFolder(d, cid, p);
      return J({ path: p, items: f.items.map(it => pub(it, cid)) });
    }
    if (r === 'upload' && req.method === 'POST') {
      const p = normPath(b.folder); if (!p) return J({ error: 'Nom de dossier invalide' }, 400);
      const files = Array.isArray(b.files) ? b.files.slice(0, 60) : [];
      const items = files.map(f => {
        const name = clean(f.name, 150) || 'fichier'; const ty = typeOf(String(f.type || ''), name); const x = extOf(name); const id = randomBytes(8).toString('hex');
        return { id, name, ty, x, put: { o: r2Url('PUT', `c/${cid}/${id}/o.${x}`, { expires: 7200 }), ...(ty !== 'file' ? { t: r2Url('PUT', `c/${cid}/${id}/t.jpg`, { expires: 7200 }) } : {}), ...(ty === 'image' ? { p: r2Url('PUT', `c/${cid}/${id}/p.jpg`, { expires: 7200 }) } : {}) } };
      });
      return J({ folder: p, items });
    }
    if (r === 'finalize' && req.method === 'POST') {
      const p = normPath(b.folder); if (!p) return J({ error: 'Nom de dossier invalide' }, 400);
      const f = await getFolder(d, cid, p); const have = new Set(f.items.map(i => i.id));
      for (const i of (Array.isArray(b.items) ? b.items.slice(0, 60) : [])) {
        const id = String(i.id || ''); if (!/^[a-f0-9]{16}$/.test(id) || have.has(id)) continue;
        const name = clean(i.name, 150) || 'fichier';
        f.items.push({ id, n: name, ty: typeOf(String(i.type || ''), name), x: extOf(name), sz: Math.max(0, +i.size || 0), t: i.t ? 1 : 0, p: i.p ? 1 : 0, w: Math.max(0, +i.w || 0) | 0, h: Math.max(0, +i.h || 0) | 0, ts: Date.now() });
      }
      f.items.sort((a, b) => a.n.localeCompare(b.n, 'fr', { numeric: true }));
      await d.setJSON(mKey(cid, p), f);
      const ix = await getIndex(d, cid);
      ix.f[p] = { n: f.items.length, b: f.items.reduce((a, i) => a + i.sz, 0), ts: Date.now() };
      await d.setJSON('i/' + cid, ix);
      return J({ ok: true, count: f.items.length });
    }
    if (r === 'delete' && req.method === 'POST') {
      const p = normPath(b.folder); if (!p) return J({ error: 'Dossier invalide' }, 400);
      const f = await getFolder(d, cid, p); const ids = Array.isArray(b.ids) ? new Set(b.ids.map(String)) : null;
      const gone = f.items.filter(i => !ids || ids.has(i.id)); f.items = f.items.filter(i => ids && !ids.has(i.id));
      await deleteObjects(gone.flatMap(i => keysOf(cid, i)));
      const ix = await getIndex(d, cid);
      if (!f.items.length) { await d.delete(mKey(cid, p)); delete ix.f[p]; }
      else { await d.setJSON(mKey(cid, p), f); ix.f[p] = { n: f.items.length, b: f.items.reduce((a, i) => a + i.sz, 0), ts: Date.now() }; }
      await d.setJSON('i/' + cid, ix);
      return J({ ok: true, removed: gone.length });
    }
    return J({ error: 'Introuvable' }, 404);
  }

  // ----- Espace client -----
  if (route === 'session' && req.method === 'POST') {
    if (await limited(d, ip, 'code')) return J({ error: 'Trop d’essais. Réessayez dans quelques minutes.' }, 429);
    const sb = await body();
    const code = normCode(sb.code);
    const email = clean(sb.email, 120).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return J({ error: 'Courriel invalide', field: 'email' }, 400);
    const ref = code.length === 9 && await d.get(codeKey(code), { type: 'json' });
    const c = ref && await d.get('client/' + ref.id, { type: 'json' });
    if (!c || !c.active || !same(c.code, code)) { await fail(d, ip, 'code'); return J({ error: 'Code invalide' }, 401); }
    try {
      const lk = 'lead/' + sha256('e:' + email), L = (await d.get(lk, { type: 'json' })) || { email, first: Date.now(), n: 0, news: false, clients: [] };
      L.n++; L.last = Date.now(); L.news = L.news || !!sb.news; if (!L.clients.includes(c.id)) L.clients.push(c.id);
      await d.setJSON(lk, L);
    } catch (e) { console.error('lead', e && e.message); }
    await track('archive_acces', req, context);
    return J({ ok: true, name: c.name }, 200, { 'set-cookie': cookie(await makeToken(d, c.id), 43200) });
  }
  if (route === 'logout') return J({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  const c = await readToken(d, req);
  if (!c) return J({ error: 'Session expirée' }, 401);
  if (!r2Ready()) return J({ error: 'Service indisponible' }, 503);
  if (route === 'tree') { const ix = await getIndex(d, c.id); return J({ name: c.name, folders: Object.entries(ix.f).map(([path, v]) => ({ path, ...v })) }); }
  if (route === 'folder') {
    const p = normPath(url.searchParams.get('path')); const f = await getFolder(d, c.id, p);
    if (f.items.length) await track('archive_dossier', req, context);
    return J({ path: p, items: f.items.map(it => pub(it, c.id)) });
  }
  if (route === 'urls' && req.method === 'POST') {
    const b = await body(); const p = normPath(b.path); const f = await getFolder(d, c.id, p);
    const want = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 500).map(String)); const out = {};
    for (const it of f.items) if (want.has(it.id)) out[it.id] = itemUrls(c.id, it);
    return J({ urls: out });
  }
  return J({ error: 'Introuvable' }, 404);
}
