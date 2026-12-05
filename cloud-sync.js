// Sincronización con Firestore:
// - Datos personales en users/{uid}: presupuesto (en el propio documento) y las
//   subcolecciones products, recurring y categories (un documento por elemento).
// - Catálogo común en catalog/{id}: lo ven todos, solo quien lo publicó lo edita.
//
// La app sigue trabajando con su objeto "data" de siempre. Cada vez que se
// guarda algo (save() en app-core.js), aquí se comparan los elementos con lo
// último que se sincronizó y solo se suben los que cambiaron.

import * as FB from './firebase-config.js';

const LISTS = ['products', 'recurring', 'categories'];
const OLD_LOCAL_KEY = 'gastoclaro.v1';          // datos de antes de tener cuentas
const MIGRATED_KEY = 'moneytrack_local_migrated';

let uid = null;
let ready = false;          // true cuando ya se cargaron los datos de la cuenta
let unsubs = [];
let catalogUnsub = null;
let synced = emptySynced(); // lo último que hay en Firebase, como texto, por id

function emptySynced() {
    return { products: new Map(), recurring: new Map(), categories: new Map(), settings: '' };
}

// ---------- Utilidades ----------

/** Texto estable de un objeto (claves ordenadas), para comparar cambios. */
function stable(v) {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
}

/** Quita valores undefined (Firestore no los acepta). */
const clean = (o) => JSON.parse(JSON.stringify(o));

const ms = (ts) => ts?.toMillis ? ts.toMillis() : (ts?.seconds ? ts.seconds * 1000 : 0);

const emptyData = () => ({ version: 1, settings: { budget: 0 }, categories: [], products: [], recurring: [] });

const listRef = (name) => FB.collection(FB.db, 'users', uid, name);
const userRef = () => FB.doc(FB.db, 'users', uid);

/** Elemento tal como se guarda: sus datos + posición en la lista. */
function toDoc(item, index) {
    return clean(Object.assign({}, item, { _order: index }));
}

function fromDocs(docs) {
    return docs
        .map(d => Object.assign({}, d.data(), { id: d.id }))
        .sort((a, b) => (a._order ?? 0) - (b._order ?? 0))
        .map(x => { const y = Object.assign({}, x); delete y._order; return y; });
}

// ---------- Guardar ----------

/** Sube a Firebase solo lo que cambió desde la última vez. */
export async function saveChanges() {
    if (!ready || !uid) return;
    const data = window.getAppData();
    const writes = [];   // [{ type: 'set'|'delete', ref, value, list, id, text }]

    for (const name of LISTS) {
        const current = new Map();
        (data[name] || []).forEach((item, i) => {
            if (!item || !item.id) return;
            const value = toDoc(item, i);
            current.set(item.id, { value, text: stable(value) });
        });
        current.forEach((c, id) => {
            if (synced[name].get(id) !== c.text) writes.push({ type: 'set', ref: FB.doc(FB.db, 'users', uid, name, id), value: c.value, list: name, id, text: c.text });
        });
        synced[name].forEach((text, id) => {
            if (!current.has(id)) writes.push({ type: 'delete', ref: FB.doc(FB.db, 'users', uid, name, id), list: name, id, text });
        });
    }

    const settingsText = stable(data.settings || {});
    const settingsChanged = settingsText !== synced.settings;
    if (!writes.length && !settingsChanged) return;

    // Se marca como sincronizado ya, para que el eco del propio cambio no redibuje la app
    const previous = writes.map(w => ({ list: w.list, id: w.id, old: synced[w.list].get(w.id) }));
    writes.forEach(w => { if (w.type === 'set') synced[w.list].set(w.id, w.text); else synced[w.list].delete(w.id); });
    const oldSettings = synced.settings;
    synced.settings = settingsText;

    try {
        const all = writes.slice();
        if (settingsChanged || !all.length) all.push({ type: 'user' });
        // Firestore admite hasta 500 operaciones por lote
        for (let i = 0; i < all.length; i += 450) {
            const batch = FB.writeBatch(FB.db);
            all.slice(i, i + 450).forEach(w => {
                if (w.type === 'set') batch.set(w.ref, w.value);
                else if (w.type === 'delete') batch.delete(w.ref);
                else batch.set(userRef(), { settings: clean(data.settings || {}), initialized: true, updatedAt: FB.serverTimestamp() }, { merge: true });
            });
            await batch.commit();
        }
    } catch (e) {
        console.error('No se pudo guardar en Firebase:', e);
        // Se deshace la marca para que se reintente en el próximo guardado
        previous.forEach(p => { if (p.old === undefined) synced[p.list].delete(p.id); else synced[p.list].set(p.id, p.old); });
        synced.settings = oldSettings;
        window.notify('No se pudo guardar en tu cuenta. Revisa tu conexión.');
    }
}

// ---------- Cargar y escuchar cambios ----------

function stopUser() {
    unsubs.forEach(u => u());
    unsubs = [];
    if (catalogUnsub) { catalogUnsub(); catalogUnsub = null; }
    ready = false;
    uid = null;
    synced = emptySynced();
}

/** Lee los datos que había en este navegador antes de tener cuentas. */
function oldLocalData() {
    try {
        if (localStorage.getItem(MIGRATED_KEY) === '1') return null;
        const d = JSON.parse(localStorage.getItem(OLD_LOCAL_KEY));
        if (d && Array.isArray(d.products) && Array.isArray(d.categories)) return d;
    } catch (e) { /* nada */ }
    return null;
}

/**
 * Empieza a usar la cuenta: carga sus datos y se queda escuchando cambios
 * hechos desde otros dispositivos. Se resuelve cuando ya hay datos en pantalla.
 */
export function startUser(user) {
    stopUser();
    uid = user.uid;
    const myUid = uid;
    const first = { user: null, products: null, recurring: null, categories: null };
    let resolveFirst, rejectFirst;
    const loaded = new Promise((res, rej) => { resolveFirst = res; rejectFirst = rej; });

    const onError = (err) => {
        console.error('Error leyendo tus datos:', err);
        if (!ready) rejectFirst(err);
    };

    const tryFinishFirstLoad = async () => {
        if (ready || Object.values(first).some(v => v === null)) return;
        const exists = first.user.exists();
        let data = emptyData();

        if (exists) {
            data.settings = Object.assign({ budget: 0 }, first.user.data().settings || {});
            LISTS.forEach(name => {
                data[name] = fromDocs(first[name].docs);
                first[name].docs.forEach(d => synced[name].set(d.id, stable(d.data())));
            });
            synced.settings = stable(data.settings);
        } else {
            // Cuenta nueva: se ofrece subir lo que había en este navegador
            const old = oldLocalData();
            if (old && confirm('Encontramos gastos guardados en este navegador (de antes de tener cuenta).\n\n¿Quieres subirlos a tu cuenta?')) {
                data = Object.assign(emptyData(), old, { settings: Object.assign({ budget: 0 }, old.settings) });
                if (!Array.isArray(data.recurring)) data.recurring = [];
            } else {
                data.categories = window.defaultCategories();
            }
            try { localStorage.setItem(MIGRATED_KEY, '1'); } catch (e) { /* nada */ }
        }

        if (myUid !== uid) return; // cambió de cuenta mientras tanto
        ready = true;
        window.setAppData(data);
        if (!exists) await saveChanges();
        resolveFirst();
    };

    // Cambios en una lista (gastos, recurrentes o categorías)
    LISTS.forEach(name => {
        unsubs.push(FB.onSnapshot(listRef(name), (snap) => {
            if (myUid !== uid) return;
            if (!ready) { first[name] = snap; tryFinishFirstLoad(); return; }
            const remote = new Map(snap.docs.map(d => [d.id, stable(d.data())]));
            const same = remote.size === synced[name].size && [...remote].every(([id, t]) => synced[name].get(id) === t);
            if (same) return; // es el eco de un cambio propio
            synced[name] = remote;
            const data = Object.assign({}, window.getAppData());
            data[name] = fromDocs(snap.docs);
            window.setAppData(data);
        }, onError));
    });

    // Presupuesto (documento del usuario)
    unsubs.push(FB.onSnapshot(userRef(), (snap) => {
        if (myUid !== uid) return;
        if (!ready) { first.user = snap; tryFinishFirstLoad(); return; }
        if (!snap.exists()) return;
        const settings = Object.assign({ budget: 0 }, snap.data().settings || {});
        const text = stable(settings);
        if (text === synced.settings) return;
        synced.settings = text;
        window.setAppData(Object.assign({}, window.getAppData(), { settings }));
    }, onError));

    startCatalog(user);
    return loaded;
}

export function stopAll() {
    stopUser();
    window.setCatalog([]);
    window.setAppData(emptyData());
}

// ---------- Catálogo común ----------

function startCatalog(user) {
    catalogUnsub = FB.onSnapshot(FB.collection(FB.db, 'catalog'), (snap) => {
        const list = snap.docs.map(d => {
            const x = d.data();
            return {
                id: d.id, name: x.name || '', quantity: +x.quantity || 0, unit: x.unit || 'u', price: +x.price || 0,
                store: x.store || '', categoryName: x.categoryName || '', note: x.note || '',
                ownerId: x.ownerId, ownerName: x.ownerName || '', mine: x.ownerId === user.uid,
                updatedAt: ms(x.updatedAt) || ms(x.createdAt) || Date.now()
            };
        });
        window.setCatalog(list);
    }, (err) => console.error('Error leyendo el catálogo:', err));
}

/** Solo el primer nombre (lo que verán los demás usuarios). */
function publicName() {
    const name = (FB.auth.currentUser?.displayName || '').trim().split(/\s+/)[0];
    return name || 'Usuario';
}

function catalogFields(p) {
    return {
        name: String(p.name || '').trim().slice(0, 120),
        quantity: +p.quantity || 0,
        unit: String(p.unit || 'u'),
        price: +p.price || 0,
        store: String(p.store || '').trim().slice(0, 80),
        categoryName: String(p.categoryName || '').trim().slice(0, 60),
        note: String(p.note || '').trim().slice(0, 200)
    };
}

export const catalog = {
    async add(p) {
        const user = FB.auth.currentUser;
        if (!user) throw new Error('Sin sesión');
        await FB.addDoc(FB.collection(FB.db, 'catalog'), Object.assign(catalogFields(p), {
            ownerId: user.uid, ownerName: publicName(),
            createdAt: FB.serverTimestamp(), updatedAt: FB.serverTimestamp()
        }));
    },
    async update(id, p) {
        await FB.updateDoc(FB.doc(FB.db, 'catalog', id), Object.assign(catalogFields(p), { updatedAt: FB.serverTimestamp() }));
    },
    async remove(id) {
        await FB.deleteDoc(FB.doc(FB.db, 'catalog', id));
    }
};
