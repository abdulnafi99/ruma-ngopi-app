/* =========================================================
   FIREBASE REALTIME DATABASE — segerak data RumaNgopi.
   Dimuatkan oleh firebase-config.js. Struktur data:

     store/menu, store/rewards, store/settings, store/shop   ← admin tulis, semua baca
     (Firestore) images/{pid}, promos/{id}                   ← gambar item & promosi (firebase-media.js)
     users/{uid}            { memberId, phone, name }        ← akaun pelanggan → kad ahli
     members/{memberId}     kad ahli (point, cop, sejarah, ownerUid)
     orders/{no}                                             ← pesanan pickup
     vouchers/{code}                                         ← baucar ganjaran
     counters/orderNo                                        ← nombor pesanan seterusnya
     admins/{uid}: true                                      ← siapa boleh ubah store/* (set di console)
     pushSubs/{uid}/{id}    { sub, role }                    ← langganan Web Push setiap peranti
     proofs/{no}            { img, memberId }                ← bukti bayaran DuitNow

   Akaun pelanggan: no telefon + kata laluan. Di Firebase Auth ia disimpan
   sebagai Email/Password dengan emel "<60xxxxxxxxx>@rumangopi.app".
   ========================================================= */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getDatabase, ref, get, onValue, set, update, remove, query, orderByChild, equalTo, limitToLast, runTransaction }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  EmailAuthProvider, linkWithCredential, signOut }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getAnalytics, isSupported } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-analytics.js";

const RN = window.RN, K = RN.K, ROLE = RN.ROLE;
const app = initializeApp(window.RN_FIREBASE_CONFIG);
isSupported().then(ok => { if(ok) getAnalytics(app); }).catch(() => {});
const db = getDatabase(app);
const auth = getAuth(app);

const STORE = { [K.menu]: "store/menu", [K.rewards]: "store/rewards", [K.settings]: "store/settings", [K.shop]: "store/shop" };
const clean = v => JSON.parse(JSON.stringify(v ?? null));      // buang undefined (Firebase tolak undefined)
const read = k => { try{ return JSON.parse(localStorage.getItem(k)); }catch(e){ return null; } };
const fail = what => err => { console.warn(`[RumaNgopi] ${what}:`, err); RN.emit("error", { what, code: err?.code || String(err) }); };
const arr = v => Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : [];

/* Firebase buang array/objek kosong — pulihkan bentuk yang app jangka */
const NORM = {
  [K.menu]: v => arr(v).map(p => ({ ...p, groups: arr(p.groups).map(g => ({ ...g, options: arr(g.options) })) })),
  [K.rewards]: v => arr(v),
  [K.settings]: v => v,
  [K.shop]: v => ({ ...v, hours: arr(v.hours) }),
};
const normMember = m => ({ points:0, lifetime:0, stamps:0, redeemed:0, ...m, history: arr(m.history) });
const normOrder = o => ({ ...o, items: arr(o.items) });
const byTsDesc = (a, b) => (b.ts || 0) - (a.ts || 0);

/* ---------- No telefon ↔ emel Firebase ---------- */
/* Terima 012-345 6789, 0123456789, +60123456789, 60123456789 → "60123456789" */
function normPhone(raw){
  let d = String(raw || "").replace(/\D/g, "");
  if(d.startsWith("60")) d = d.slice(2);
  if(d.startsWith("0")) d = d.slice(1);
  return /^1\d{8,9}$/.test(d) ? "60" + d : null;
}
const phoneEmail = p => `${p}@rumangopi.app`;
const emailPhone = e => String(e || "").split("@")[0];
function newMemberId(){
  const a = new Uint32Array(3); crypto.getRandomValues(a);
  return Array.from(a, x => String(x % 10000).padStart(4, "0")).join("");
}

/* ---------- Tulis: localStorage → Firebase ---------- */
let memberId = null, memberReady = false, registering = false;
let unsubs = [];
const storeReady = {};
function pushList(k, path, idField, list){
  if(!Array.isArray(list)) return;
  const prevBase = RN.baseline[k];
  const base = new Map(arr(prevBase).map(x => [x && x[idField], JSON.stringify(x)]));
  const upd = {};
  list.forEach(x => { if(x && x[idField] && base.get(x[idField]) !== JSON.stringify(x)) upd[x[idField]] = clean(x); });
  RN.baseline[k] = list;
  if(Object.keys(upd).length) update(ref(db, path), upd).catch(err => {
    if(RN.baseline[k] === list) RN.baseline[k] = prevBase;
    fail(`Simpan ${path}`)(err);
  });
}
/* Gambar item & promosi di Firestore (modul berasingan; jika gagal, bahagian lain tetap jalan) */
let media = null; const mediaQueue = [];
function local(k, v){
  let val; try{ val = JSON.parse(v); }catch(e){ return; }
  if(k === K.images || k === K.promos){
    if(media) media.local(k, val); else mediaQueue.push([k, val]);
    return;
  }
  if(STORE[k]){
    if(ROLE === "admin" && storeReady[k]) set(ref(db, STORE[k]), clean(val)).catch(fail("Simpan tetapan kedai"));
    return;
  }
  if(ROLE === "customer"){
    if(k === K.loyalty){
      // Hanya kad milik akaun yang sedang log masuk, selepas data dari Firebase diterima
      if(!val || !memberReady || val.memberId !== memberId) return;
      set(ref(db, `members/${memberId}`), clean({ ...val, ownerUid: val.ownerUid || auth.currentUser?.uid, updatedAt: Date.now() })).catch(fail("Simpan kad ahli"));
      return;
    }
    if(!memberId) return;   // belum log masuk: jangan hantar pesanan/baucar
  }
  if(k === K.orders) return pushList(k, "orders", "no", val);
  if(k === K.vouchers) return pushList(k, "vouchers", "code", val);
}

/* ---------- Baca: Firebase → localStorage ---------- */
function watchStore(){
  Object.entries(STORE).forEach(([k, path]) => {
    onValue(ref(db, path), s => {
      const v = s.val();
      storeReady[k] = true;
      if(v == null){
        // DB masih kosong: admin naikkan tetapan sedia ada dari peranti ini
        const loc = read(k);
        if(ROLE === "admin" && loc != null) set(ref(db, path), clean(loc)).catch(fail("Naik tetapan awal"));
        return;
      }
      RN.applyRemote(k, NORM[k](v));
    }, fail(`Baca ${path}`));
  });
}
function applyList(k, s, norm){
  const list = arr(s.val()).map(norm).sort(byTsDesc);
  RN.baseline[k] = list;
  RN.applyRemote(k, list);
}
function stopMember(){
  unsubs.splice(0).forEach(u => { try{ u(); }catch(e){} });
  memberId = null; memberReady = false;
}
function clearLocalCard(){
  RN.baseline[K.orders] = []; RN.baseline[K.vouchers] = [];
  RN.applyRemote(K.loyalty, null); RN.applyRemote(K.orders, []); RN.applyRemote(K.vouchers, []);
}
/* Sambung kad ahli akaun ini (dan pesanan/baucarnya) */
function watchMember(id){
  if(memberId === id) return;
  stopMember();
  const cur = read(K.loyalty);
  if(!cur || cur.memberId !== id) clearLocalCard();      // kad lain dalam peranti: buang dahulu
  memberId = id;
  unsubs.push(onValue(ref(db, `members/${id}`), s => {
    const v = s.val();
    memberReady = true;
    if(v) RN.applyRemote(K.loyalty, normMember({ memberId: id, ...v }));
  }, fail("Baca kad ahli")));
  unsubs.push(onValue(query(ref(db, "orders"), orderByChild("memberId"), equalTo(id)), s => applyList(K.orders, s, normOrder), fail("Baca pesanan")));
  unsubs.push(onValue(query(ref(db, "vouchers"), orderByChild("id"), equalTo(id)), s => applyList(K.vouchers, s, x => x), fail("Baca baucar")));
}
function watchAdmin(){
  onValue(ref(db, "members"), s => {
    const map = {}; Object.entries(s.val() || {}).forEach(([id, m]) => { if(m) map[id] = normMember({ memberId: id, ...m }); });
    RN.applyRemote(K.members, map);
  }, fail("Baca ahli"));
  onValue(query(ref(db, "orders"), orderByChild("ts"), limitToLast(300)), s => applyList(K.orders, s, normOrder), fail("Baca pesanan"));
  onValue(query(ref(db, "vouchers"), orderByChild("ts"), limitToLast(300)), s => applyList(K.vouchers, s, x => x), fail("Baca baucar"));
}

/* ---------- Akaun pelanggan ---------- */
/* Cipta kad ahli + profil untuk akaun baru. Kad dalam peranti (jika ada) dikekalkan. */
async function createProfile(user, phone, name){
  const card = read(K.loyalty);
  const id = card && /^\d{12}$/.test(card.memberId) ? card.memberId : newMemberId();
  const base = card && card.memberId === id ? card : {};
  const rec = normMember({ notif:true, offline:true, ...base, memberId:id, name: name || base.name || "", phone, ownerUid:user.uid,
    joined: base.joined || Date.now(), updatedAt: Date.now() });
  await set(ref(db, `members/${id}`), clean(rec));
  const prof = { memberId:id, phone, name: rec.name, createdAt: Date.now() };
  await set(ref(db, `users/${user.uid}`), prof);
  return prof;
}
RN.normPhone = normPhone;
RN.register = async (rawPhone, pass, name) => {
  const phone = normPhone(rawPhone);
  if(!phone) throw { code: "app/invalid-phone" };
  const email = phoneEmail(phone);
  registering = true;
  try{
    let user = auth.currentUser;
    if(user && user.isAnonymous) user = (await linkWithCredential(user, EmailAuthProvider.credential(email, pass))).user;  // kekalkan kad lama peranti
    else user = (await createUserWithEmailAndPassword(auth, email, pass)).user;
    const prof = await createProfile(user, phone, name);
    RN.profile = prof; watchMember(prof.memberId); RN.emit("auth", user);
    return prof;
  }finally{ registering = false; }
};
RN.login = async (rawPhone, pass) => {
  const phone = normPhone(rawPhone);
  if(!phone) throw { code: "app/invalid-phone" };
  return signInWithEmailAndPassword(auth, phoneEmail(phone), pass);
};
RN.logoutUser = async () => { await RN.push?.disable(true).catch(() => {}); stopMember(); clearLocalCard(); await signOut(auth); };

/* ---------- Push notification (Web Push + /api/push) ---------- */
const PUSH_ROLE = ROLE === "admin" ? "admin" : "user";
const PUSH_API = "/api/push";
const PUSH_OFF_KEY = `rumangopi-push-off-${PUSH_ROLE}`;
const pushOK = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && location.protocol.startsWith("http");
const b64key = s => { const p = "=".repeat((4 - s.length % 4) % 4), b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, c => c.charCodeAt(0)); };
const withTimeout = (promise, ms, code = "push/timeout") => Promise.race([
  promise,
  new Promise((_, rej) => setTimeout(() => rej({ code }), ms)),
]);
const isPushOff = () => { try{ return localStorage.getItem(PUSH_OFF_KEY) === "1"; }catch(e){ return false; } };
const setPushOff = off => { try{ if(off) localStorage.setItem(PUSH_OFF_KEY, "1"); else localStorage.removeItem(PUSH_OFF_KEY); }catch(e){} };
let cachedVapidKey = null;
let pushQueue = Promise.resolve();
const runPushTask = fn => {
  const next = pushQueue.then(fn, fn);
  pushQueue = next.catch(() => {});
  return next;
};
async function subId(endpoint){
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(h).slice(0, 12), x => x.toString(16).padStart(2, "0")).join("");
}
const roleSubKey = id => `${PUSH_ROLE}-${id}`;
async function getSwReg(registerIfMissing = false){
  let r = (await navigator.serviceWorker.getRegistration("./").catch(() => null))
    || (await navigator.serviceWorker.getRegistration().catch(() => null));
  if(!r && registerIfMissing){
    r = await navigator.serviceWorker.register("sw.js");
  }
  if(!r) return null;
  if(r.active) return r;
  return withTimeout(navigator.serviceWorker.ready, 8000);
}
async function getVapidKey(){
  if(cachedVapidKey) return cachedVapidKey;
  const k = await withTimeout(fetch(`${PUSH_API}?key=1`, { cache: "no-store" }), 8000)
    .then(r => r.ok ? r.json() : {})
    .catch(() => ({}));
  if(!k.publicKey) throw { code: "push/server" };
  cachedVapidKey = k.publicKey;
  return cachedVapidKey;
}
async function removeLegacyRoleSub(uid, id){
  try{
    const legacyRef = ref(db, `pushSubs/${uid}/${id}`);
    const snap = await get(legacyRef);
    const val = snap.val();
    if(val && val.role === PUSH_ROLE) await remove(legacyRef);
  }catch(e){}
}
async function saveSub(sub){
  const u = auth.currentUser;
  if(!u || u.isAnonymous || !sub) return false;
  const id = await subId(sub.endpoint);
  await withTimeout(
    set(ref(db, `pushSubs/${u.uid}/${roleSubKey(id)}`), {
      sub: clean(sub.toJSON()), role: PUSH_ROLE, ua: navigator.userAgent.slice(0, 140), ts: Date.now()
    }),
    8000,
    "push/db"
  );
  // Bersihkan kunci lama tanpa prefix peranan jika ia milik peranan sama
  removeLegacyRoleSub(u.uid, id);
  return true;
}
async function ensureBrowserSub(reg){
  let sub = await reg.pushManager.getSubscription();
  if(sub) return sub;
  const key = b64key(await getVapidKey());
  try{
    return await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }catch(err){
    // Jika pelayar masih menyimpan langganan lama/terganggu semasa toggle pantas, cuba sekali lagi
    if(err?.name === "InvalidStateError" || err?.name === "AbortError"){
      const existing = await reg.pushManager.getSubscription().catch(() => null);
      if(existing) return existing;
      await new Promise(r => setTimeout(r, 300));
      try{
        return await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }catch(retryErr){
        cachedVapidKey = null;
        throw { code: "push/service", cause: retryErr?.message || String(retryErr) };
      }
    }
    throw { code: "push/service", cause: err?.message || String(err) };
  }
}
RN.push = {
  supported: pushOK,
  /* iPhone: push hanya bila app dipasang ke skrin utama (iOS 16.4+) */
  needsInstall: /iphone|ipad|ipod/i.test(navigator.userAgent) && !(matchMedia("(display-mode: standalone)").matches || navigator.standalone),
  permission: () => ("Notification" in window ? Notification.permission : "unsupported"),
  async isOn(){
    if(!pushOK || Notification.permission !== "granted" || isPushOff()) return false;
    const r = await getSwReg(false);
    const sub = r && await r.pushManager.getSubscription().catch(() => null);
    if(!sub) return false;
    const u = auth.currentUser;
    if(!u || u.isAnonymous) return false;
    try{
      const id = await subId(sub.endpoint);
      const [scoped, legacy] = await withTimeout(Promise.all([
        get(ref(db, `pushSubs/${u.uid}/${roleSubKey(id)}`)),
        get(ref(db, `pushSubs/${u.uid}/${id}`)),
      ]), 6000);
      const sv = scoped.val(), lv = legacy.val();
      return (!!sv && sv.role === PUSH_ROLE) || (!!lv && lv.role === PUSH_ROLE);
    }catch(e){
      // Jika sambungan DB terganggu sementara, anggap aktif berdasarkan status lokal
      return true;
    }
  },
  async enable(){
    if(!pushOK) throw { code: RN.push.needsInstall ? "push/install" : "push/unsupported" };
    if(!auth.currentUser || auth.currentUser.isAnonymous) throw { code: "push/login" };
    // Minta kebenaran segera dalam user gesture hanya jika belum granted
    let p = Notification.permission;
    if(p !== "granted"){
      p = await Notification.requestPermission();
    }
    if(p !== "granted") throw { code: "push/denied" };
    return runPushTask(async () => {
      const reg = await getSwReg(true);
      if(!reg) throw { code: "push/service" };
      const sub = await ensureBrowserSub(reg);
      await saveSub(sub);
      setPushOff(false);
      return true;
    });
  },
  /* forget=true: hanya buang dari akaun (cth. log keluar), tanpa tandakan off pilihan peranti */
  async disable(forget){
    if(!forget) setPushOff(true);
    if(!pushOK) return false;
    return runPushTask(async () => {
      const r = await getSwReg(false);
      const sub = r && await r.pushManager.getSubscription().catch(() => null);
      const u = auth.currentUser;
      if(sub && u && !u.isAnonymous){
        const id = await subId(sub.endpoint);
        await withTimeout(remove(ref(db, `pushSubs/${u.uid}/${roleSubKey(id)}`)), 8000, "push/db").catch(() => {});
        await removeLegacyRoleSub(u.uid, id);
      }
      // Jangan panggil sub.unsubscribe() supaya hidupkan semula sentiasa pantas & tidak rosakkan peranan lain pada pelayar sama
      return true;
    });
  },
  test: () => RN.notify("test", { role: PUSH_ROLE }, true),
};
/* Minta server hantar notifikasi. Tidak menyekat app; ralat diabaikan kecuali wait=true. */
RN.notify = async (event, data = {}, wait = false) => {
  try{
    const u = auth.currentUser; if(!u || u.isAnonymous) return null;
    const res = await fetch(PUSH_API, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await u.getIdToken() },
      body: JSON.stringify({ event, ...data }) });
    const out = await res.json().catch(() => ({}));
    if(!res.ok && wait) throw { code: "push/server", status: res.status, detail: out.error };
    return out;
  }catch(e){ if(wait) throw e; return null; }
};
/* Bila log masuk: jika telefon ini sudah benarkan notifikasi & tidak dimatikan pengguna, pautkan ke akaun semasa */
async function resyncPush(){
  try{
    if(!pushOK || Notification.permission !== "granted" || isPushOff()) return;
    const r = await getSwReg(false);
    const sub = r && await r.pushManager.getSubscription().catch(() => null);
    if(sub) await saveSub(sub);
  }catch(e){}
}

/* ---------- Fungsi lain untuk app ---------- */
RN.nextOrderNo = async () => {
  const fallback = "W" + String(Date.now()).slice(-5);
  try{
    const r = await Promise.race([
      runTransaction(ref(db, "counters/orderNo"), c => (typeof c === "number" ? c : 100) + 1),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000)),
    ]);
    return r.committed ? "A" + r.snapshot.val() : fallback;
  }catch(e){ return fallback; }
};
/* Admin ubah point/cop ahli secara atomik (tidak tindih perubahan dari telefon pelanggan) */
RN.txMember = (id, fn, txEntry) => runTransaction(ref(db, `members/${id}`), m => {
  if(!m) return m;
  m.history = arr(m.history);
  fn(m);
  if(txEntry) m.history.unshift(clean({ ts: txEntry.ts, t: txEntry.t, p: txEntry.p, n: txEntry.n }));
  m.history = m.history.slice(0, 200);
  m.updatedAt = Date.now();
  return m;
}).catch(fail("Kemas kini ahli"));
/* Bukti bayaran DuitNow: proofs/{no} (gambar dalam database, dibaca admin) */
RN.saveProof = (no, img, memberId) => set(ref(db, `proofs/${no}`), { img, memberId, ts: Date.now() });
RN.getProof = async no => { const v = (await get(ref(db, `proofs/${no}`))).val(); return v && v.img || null; };
RN.signInAdmin = (email, pass) => signInWithEmailAndPassword(auth, email, pass);
RN.signOut = () => signOut(auth);

/* ---------- Mula ---------- */
onValue(ref(db, ".info/connected"), s => RN.emit("status", s.val() ? "live" : "offline"));
RN.attach({ local });
watchStore();   // menu, ganjaran, alamat & waktu: boleh dibaca tanpa log masuk
import("./firebase-media.js").then(m => {
  media = m.start({ app, db, RN, K, ROLE, fail });
  mediaQueue.splice(0).forEach(([k, val]) => media.local(k, val));
}).catch(err => console.warn("[RumaNgopi] Firestore (gambar) tidak dapat dimuatkan:", err));

let adminStarted = false;
onAuthStateChanged(auth, async user => {
  RN.uid = user ? user.uid : null;
  const real = user && !user.isAnonymous ? user : null;
  if(ROLE === "admin"){
    RN.emit("auth", real);
    if(real && !adminStarted){ adminStarted = true; watchAdmin(); resyncPush(); }
    return;
  }
  if(registering) return;                    // RN.register uruskan sendiri
  if(!real){ RN.profile = null; stopMember(); RN.emit("auth", null); return; }
  try{
    let prof = (await get(ref(db, `users/${real.uid}`))).val();
    if(!prof || !prof.memberId) prof = await createProfile(real, emailPhone(real.email), "");
    RN.profile = prof; watchMember(prof.memberId); RN.emit("auth", real); resyncPush();
  }catch(err){ fail("Muat akaun")(err); RN.emit("auth", null); }
});
