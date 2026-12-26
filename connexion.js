/* Collectothèque hors Claude. Deux fonctionnements, selon config.js :
   - adresse et clé remplies : connexion par mot de passe, données dans une base Supabase, communes à tous les appareils ;
   - vides : pas de compte, données gardées dans ce navigateur (IndexedDB), échange entre appareils par fichier.
   Ce fichier fournit à index.html la même interface de base que la page d'origine :
   db.collection(c).get / onSnapshot / doc(id).set, db.doc(chemin).get / set / onSnapshot. */
(function(){
'use strict';
const cfg = window.COLLECTO_CONFIG || {};
const RL = window.__RL_IMG = {};            // miniatures de figurines : rangées dans la base, pas dans le code public
window.__COLLECTO = true;
const SEUL = window.__COLLECTO_SEUL = !cfg.url && !cfg.key;
const PAGE = 500, OVERLAP = 5 * 60e3, POLL = 60e3;
let sb = null, user = null, docs = new Map(), since = '', idb = null;
let resolveDb; const dbReady = new Promise(r => resolveDb = r);

/* ---------- Écran de connexion ---------- */
const css = `#cx{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;overflow:auto;padding:20px;background:var(--paper,#F6F1E7);color:var(--ink,#231F1A)}
#cx .cx-c{width:min(380px,100%)}
#cx h1{font:600 38px/1.1 var(--serif,Georgia,serif);margin:0 0 22px}#cx h1 em{color:var(--accent,#B4462F)}
#cx h2{font:600 20px/1.3 var(--serif,Georgia,serif);margin:0 0 8px}
#cx form{display:grid;gap:14px}#cx label{display:grid;gap:5px;font-size:13px;color:var(--ink2,#5E564B)}
#cx input:not([type=file]){font-size:16px;padding:11px 12px;border:1px solid var(--line,#DDD3C1);border-radius:8px;background:var(--card,#FFFDF8);color:inherit;width:100%}
#cx .cx-b{display:block;text-align:center;font:600 15px var(--sans,sans-serif);padding:12px;border:0;border-radius:8px;background:var(--ink,#231F1A);color:var(--card,#fff);cursor:pointer}
#cx .cx-b[disabled]{opacity:.55;cursor:wait}#cx .cx-l{background:none;border:0;padding:6px 0;color:var(--ink2,#5E564B);text-decoration:underline;font-size:13px;cursor:pointer;justify-self:start}
#cx p{margin:0 0 14px;color:var(--ink2,#5E564B)}#cx .cx-m{min-height:20px;font-size:14px;margin:0;color:var(--accent2,#8F3522)}#cx .cx-m.ok{color:var(--ok,#3F7A4A)}
#cx :focus-visible{outline:2px solid var(--accent,#B4462F);outline-offset:2px}`;
const titre = '<h1>Collecto<em>thèque</em></h1>';
function screen(html){
  let el = document.getElementById('cx');
  if (!el){ const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); el = document.createElement('div'); el.id = 'cx'; document.body.appendChild(el); }
  const app = document.getElementById('app'); if (app) app.inert = true;
  el.innerHTML = '<div class="cx-c">' + titre + html + '<p class="cx-m" role="status" aria-live="polite"></p></div>';
  return el;
}
function closeScreen(){ const el = document.getElementById('cx'); if (el) el.remove(); const app = document.getElementById('app'); if (app) app.inert = false; }
function say(t, ok){ const m = document.querySelector('#cx .cx-m'); if (m){ m.textContent = t || ''; m.classList.toggle('ok', !!ok); } }
function frErr(e){
  const c = e && e.code || '', m = String(e && e.message || e || '');
  if (c === 'invalid_credentials' || /invalid login/i.test(m)) return 'Adresse ou mot de passe incorrect.';
  if (c === 'over_request_rate_limit' || (e && e.status === 429)) return 'Trop d’essais. Attends quelques minutes puis recommence.';
  if (c === 'weak_password') return 'Mot de passe trop faible : allonge-le.';
  if (c === 'same_password') return 'Choisis un mot de passe différent de l’actuel.';
  if (/fetch|network|load failed/i.test(m)) return 'La base ne répond pas. Vérifie ta connexion ; si elle est bonne, le projet Supabase est peut-être en pause.';
  return m || 'Erreur inconnue.';
}
function loginScreen(){
  return new Promise(done => {
    const el = screen(`<form><label>Adresse e-mail<input name="email" type="email" autocomplete="username" required></label>
      <label>Mot de passe<input name="pw" type="password" autocomplete="current-password" required></label>
      <button class="cx-b">Se connecter</button><button type="button" class="cx-l">Mot de passe oublié</button></form>`);
    const f = el.querySelector('form'), b = el.querySelector('.cx-b');
    f.email.focus();
    f.onsubmit = async e => { e.preventDefault(); b.disabled = true; say('');
      const {data, error} = await sb.auth.signInWithPassword({email:f.email.value.trim(), password:f.pw.value});
      b.disabled = false; if (error){ say(frErr(error)); return; } done(data.session); };
    el.querySelector('.cx-l').onclick = async () => { const mail = f.email.value.trim(); if (!mail){ say('Saisis d’abord ton adresse e-mail.'); f.email.focus(); return; }
      const {error} = await sb.auth.resetPasswordForEmail(mail, {redirectTo:location.origin + location.pathname});
      if (error) say(frErr(error)); else say('Si cette adresse a un compte, un lien vient de lui être envoyé.', true); };
  });
}
function passwordScreen(cancel){
  return new Promise(done => {
    const el = screen(`<form><label>Nouveau mot de passe (12 caractères au moins)<input name="pw" type="password" autocomplete="new-password" minlength="12" required></label>
      <button class="cx-b">Enregistrer</button>${cancel ? '<button type="button" class="cx-l">Annuler</button>' : ''}</form>`);
    const f = el.querySelector('form'), b = el.querySelector('.cx-b'); f.pw.focus();
    f.onsubmit = async e => { e.preventDefault(); b.disabled = true; const {error} = await sb.auth.updateUser({password:f.pw.value}); b.disabled = false;
      if (error) say(frErr(error)); else { closeScreen(); done(true); } };
    if (cancel) el.querySelector('.cx-l').onclick = () => { closeScreen(); done(false); };
  });
}

/* ---------- Copie locale (IndexedDB) : évite de retélécharger toute la collection à chaque ouverture ---------- */
const rq = r => new Promise((ok, ko) => { r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
const DB_NAME = SEUL ? 'collectotheque-donnees' : 'collectotheque-cache'; // séparées : passer à Supabase n'efface pas les données du navigateur
async function openCache(){
  try { const r = indexedDB.open(DB_NAME, 1); r.onupgradeneeded = () => { r.result.createObjectStore('docs'); r.result.createObjectStore('etat'); }; idb = await rq(r); } catch(e){ idb = null; }
}
async function readCache(){
  if (!idb) return;
  try { const t = idb.transaction(['docs', 'etat']), d = t.objectStore('docs'), s = t.objectStore('etat');
    const [keys, vals, who, at] = await Promise.all([rq(d.getAllKeys()), rq(d.getAll()), rq(s.get('user')), rq(s.get('since'))]);
    if (who !== user.id || !at){ await wipeCache(); return; }
    docs = new Map(keys.map((k, i) => [k, vals[i]])); since = at;
  } catch(e){ docs = new Map(); since = ''; }
}
async function writeCache(entries, at){
  if (!idb){ if (SEUL) throw new Error('ce navigateur refuse le stockage local.'); return; }
  try { const t = idb.transaction(['docs', 'etat'], 'readwrite'), d = t.objectStore('docs'), s = t.objectStore('etat');
    entries.forEach(([k, v]) => d.put(v, k)); s.put(user.id, 'user'); if (at) s.put(at, 'since');
    await new Promise((ok, ko) => { t.oncomplete = ok; t.onerror = t.onabort = () => ko(t.error); });
  } catch(e){ if (SEUL) throw e; /* sinon, simple copie facultative */ }
}
async function wipeCache(){ if (!idb) return; try { const t = idb.transaction(['docs', 'etat'], 'readwrite'); t.objectStore('docs').clear(); t.objectStore('etat').clear(); await new Promise(ok => { t.oncomplete = t.onerror = t.onabort = ok; }); } catch(e){} }

/* ---------- Lecture et écriture ---------- */
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const writes = new Map();                   // chemin → numéro de la dernière écriture locale, pour ne pas la recouvrir par une lecture plus ancienne
let writeSeq = 0, pending = 0, syncing = null, fresh = false;
function fail(error){ const e = new Error(frErr(error)); e.code = error.code || 'erreur'; return e; }
async function pull(onProgress){
  if (SEUL){ // un autre onglet a pu écrire : on relit le navigateur
    if (pending) return; const avant = docs, seq = writeSeq; await readCache(); if (pending || writeSeq !== seq){ docs = avant; return; }
    const first = !fresh; fresh = true; if (first) listeners.forEach(l => l.fire()); return; }
  const from = since ? new Date(Date.parse(since) - OVERLAP).toISOString() : '', seq0 = writeSeq, busy = pending > 0 ? new Set(writes.keys()) : new Set();
  let last = '', max = since, n = 0; const changed = [];
  for (;;){
    let q = sb.from('documents').select('path,data,updated_at').order('path').limit(PAGE);
    if (last) q = q.gt('path', last); if (from) q = q.gte('updated_at', from);
    const {data, error} = await q; if (error) throw fail(error);
    for (const r of data){ last = r.path; if (!max || Date.parse(r.updated_at) > Date.parse(max)) max = r.updated_at;
      if (busy.has(r.path) || (writes.get(r.path) || 0) > seq0) continue;
      if (JSON.stringify(docs.get(r.path)) !== JSON.stringify(r.data)){ docs.set(r.path, r.data); changed.push([r.path, r.data]); } }
    n += data.length; if (onProgress) onProgress(n);
    if (data.length < PAGE) break;
  }
  since = max; const first = !fresh; fresh = true;
  await writeCache(changed, since);
  changed.forEach(([p]) => touch(p));
  if (first) listeners.forEach(l => l.fire());
}
function sync(onProgress){ if (!syncing) syncing = pull(onProgress).finally(() => { syncing = null; }); return syncing; }
async function write(path, value){
  value = clone(value); const before = docs.get(path), had = docs.has(path), seq = ++writeSeq;
  docs.set(path, value); writes.set(path, seq); pending++;
  try {
    if (!SEUL){ const {error} = await sb.from('documents').upsert({owner:user.id, path, data:value}, {onConflict:'owner,path'});
      if (error) throw fail(error); }
    await writeCache([[path, value]], SEUL ? 'local' : '');
  } catch(e){ if (writes.get(path) === seq){ if (had) docs.set(path, before); else docs.delete(path); } throw e; }
  finally { pending--; touch(path); }
}
async function bulk(list, onProgress){
  if (SEUL){ await writeCache(list, 'local'); return; }
  let i = 0;
  while (i < list.length){
    const lot = []; let size = 0;
    while (i < list.length && lot.length < 200 && (size < 1e6 || !lot.length)){ const [path, data] = list[i++]; lot.push({owner:user.id, path, data}); size += JSON.stringify(data).length; }
    const {error} = await sb.from('documents').upsert(lot, {onConflict:'owner,path'}); if (error) throw fail(error);
    onProgress(i, list.length);
  }
}

/* ---------- Interface attendue par l'application ---------- */
const listeners = new Set();
const ds = p => ({id:p.slice(p.indexOf('/') + 1), exists:docs.has(p), data:() => clone(docs.get(p)), metadata:{fromCache:!fresh}});
const cs = c => ({docs:Array.from(docs.keys()).filter(k => k.startsWith(c + '/')).map(ds), metadata:{fromCache:!fresh}});
function listen(match, snap, cb){
  let t = null; const l = {match, fire(){ clearTimeout(t); t = setTimeout(() => cb(snap()), 60); }};
  listeners.add(l); l.fire(); return () => { clearTimeout(t); listeners.delete(l); };
}
function touch(path){ if (path === 'prive/miniatures' && docs.has(path)) Object.assign(RL, docs.get(path)); listeners.forEach(l => { if (l.match(path)) l.fire(); }); }
const docRef = p => ({get:async () => { await sync(); return ds(p); }, set:v => write(p, v), onSnapshot:cb => listen(x => x === p, () => ds(p), cb)});
const db = {doc:docRef, collection:c => ({doc:id => docRef(c + '/' + id), get:async () => { await sync(); return cs(c); }, onSnapshot:cb => listen(x => x.startsWith(c + '/'), () => cs(c), cb)})};
const downloads = {save:async ({filename, data}) => {
  const type = /\.html$/.test(filename) ? 'text/html' : /\.json$/.test(filename) ? 'application/json' : '';
  const a = document.createElement('a'); a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], {type})); a.download = filename;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }};
window.claude = {use:n => n === 'db' ? dbReady : n === 'downloads' ? Promise.resolve(downloads) : Promise.reject(new Error('indisponible'))};

/* ---------- Première ouverture : import de la collection de départ ---------- */
function docsOf(p){
  if (p && p.format === 'collectotheque-base' && Array.isArray(p.docs)) return p.docs.map(d => [d.path, d.data]);
  if (p && p.format === 'collectotheque' && Array.isArray(p.items)){
    const c = p.config || {}, logos = Array.isArray(c.logos) ? Object.fromEntries(c.logos.map(l => [l.id, l])) : c.logos || {};
    return p.items.filter(i => i && i.id).map(i => ['items/' + i.id, i]).concat(Object.entries(logos).map(([id, l]) => ['logos/' + id, l]),
      [['meta/config', Object.assign({}, c, {logos:{}, logosSplit:true})]]);
  }
  throw new Error('Ce fichier n’est pas une sauvegarde de la Collectothèque.');
}
function firstImport(){
  return new Promise(done => {
    const el = screen(`<h2>${SEUL ? 'Aucune collection dans ce navigateur' : 'Ta base est vide'}</h2><p>Choisis le fichier de départ de ta collection (.json). Tu peux aussi commencer sans rien importer.</p>
      <form><label class="cx-b" style="color:var(--card,#fff)">Choisir le fichier<input type="file" accept=".json,application/json" hidden></label><button type="button" class="cx-l">Commencer avec une collection vide</button></form>`);
    el.querySelector('input').onchange = async e => { const file = e.target.files[0]; if (!file) return;
      try { const list = docsOf(JSON.parse(await file.text())); el.querySelector('form').inert = true; say('Envoi…', true);
        await bulk(list, (i, n) => say('Envoi : ' + i + ' / ' + n, true)); await sync(); done(); }
      catch(err){ el.querySelector('form').inert = false; e.target.value = ''; say(err instanceof SyntaxError ? 'Fichier illisible.' : err.message); } };
    el.querySelector('.cx-l').onclick = done;
  });
}

/* ---------- Compte (carte ajoutée dans Admin › Synchronisation) ---------- */
document.addEventListener('click', async e => {
  const b = e.target.closest && e.target.closest('[data-cx]'); if (!b) return;
  if (b.dataset.cx === 'mdp') await passwordScreen(true);
  if (b.dataset.cx === 'sortir'){ b.disabled = true; await wipeCache(); await sb.auth.signOut({scope:'local'}); location.reload(); }
});

/* ---------- Démarrage ---------- */
async function boot(){
  if (SEUL){
    user = {id:'local'}; await openCache(); await readCache(); fresh = true;
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch(e){}
    if (!docs.size) await firstImport();
    touch('prive/miniatures'); closeScreen(); resolveDb(db); return;
  }
  if (!/^https?:\/\//.test(cfg.url || '') || !cfg.key){ screen('<p>Cette page n’est pas encore reliée à sa base de données : l’adresse et la clé publique manquent dans <code>config.js</code>.</p>'); return; }
  const recovery = /type=recovery/.test(location.hash);
  sb = window.supabase.createClient(cfg.url, cfg.key, {auth:{persistSession:true, autoRefreshToken:true, detectSessionInUrl:true}});
  let {data:{session}} = await sb.auth.getSession();
  if (session && recovery) await passwordScreen(false);
  if (!session) session = await loginScreen();
  user = session.user;
  sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT' && user){ user = null; location.reload(); } });
  await openCache(); await readCache();
  if (docs.has('prive/miniatures')) Object.assign(RL, docs.get('prive/miniatures'));
  if (!docs.size){
    screen('<p>Chargement de la collection…</p>');
    for (;;){
      try { await sync(n => say(n ? n + ' éléments reçus' : '', true)); break; }
      catch(e){ screen('<p>La collection n’a pas pu être chargée.</p><button class="cx-b" style="width:100%">Réessayer</button>'); say(e.message);
        await new Promise(r => { document.querySelector('#cx .cx-b').onclick = r; }); screen('<p>Chargement de la collection…</p>'); }
    }
    if (!docs.size) await firstImport();
  }
  closeScreen(); resolveDb(db);
  const quiet = () => { if (document.visibilityState === 'visible' && user) sync().catch(() => {}); };
  quiet(); setInterval(quiet, POLL); document.addEventListener('visibilitychange', quiet); window.addEventListener('online', quiet);
}
const go = () => boot().catch(e => { screen('<p>Démarrage impossible.</p>'); say(frErr(e)); });
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();
