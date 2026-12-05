// Contraseña de primer acceso y "Mis dispositivos" (misma idea que en NutriTrack y MyNotes).
//
// Cómo funciona:
// - La contraseña solo se pide al entrar desde un navegador nuevo. Después ese
//   navegador queda "de confianza" y abre directo.
// - En Firebase NO se guarda la contraseña, solo una huella (hash PBKDF2) para
//   comprobarla. Los datos de la app no van cifrados.
// - Cada navegador de confianza tiene un documento en users/{uid}/devices.
//   Si se borra desde otro dispositivo, este se cierra solo y pedirá la contraseña.

import * as FB from './firebase-config.js';

const ITERATIONS = 250000;
const DEVICE_KEY = 'moneytrack_device_id';
const trustedKey = (uid) => `moneytrack_trusted_${uid}`;

// ---------- Utilidades ----------

const toB64 = (buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
};

const fromB64 = (b64) => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

async function hashPassword(password, salt, iterations) {
    const base = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256
    );
    return toB64(bits);
}

const safeLocal = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) { console.error(e); } },
    remove(key) { try { localStorage.removeItem(key); } catch (e) { /* nada */ } }
};

// ---------- Contraseña ----------

const passwordRef = (uid) => FB.doc(FB.db, 'users', uid, 'security', 'password');

/** Devuelve la huella guardada o null si el usuario aún no creó contraseña. */
export async function getPasswordRecord(uid) {
    const snap = await FB.getDoc(passwordRef(uid));
    return snap.exists() ? snap.data() : null;
}

export async function savePassword(uid, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashPassword(password, salt, ITERATIONS);
    await FB.setDoc(passwordRef(uid), {
        hash,
        salt: toB64(salt),
        iterations: ITERATIONS,
        updatedAt: FB.serverTimestamp()
    });
}

/** Lanza error si la contraseña no coincide. */
export async function verifyPassword(record, password) {
    const hash = await hashPassword(password, fromB64(record.salt), record.iterations || ITERATIONS);
    if (hash !== record.hash) throw new Error('Contraseña incorrecta');
}

// ---------- Dispositivos ----------

export function getDeviceId() {
    let id = safeLocal.get(DEVICE_KEY);
    if (!id) {
        id = crypto.randomUUID
            ? crypto.randomUUID()
            : String(Date.now()) + Math.random().toString(16).slice(2);
        safeLocal.set(DEVICE_KEY, id);
    }
    return id;
}

export function getDeviceName() {
    const ua = navigator.userAgent;
    let os = 'Otro';
    if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone/i.test(ua)) os = 'iPhone';
    else if (/iPad/i.test(ua)) os = 'iPad';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/CrOS/i.test(ua)) os = 'Chromebook';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
    else if (/Linux/i.test(ua)) os = 'Linux';

    let browser = 'Navegador';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
    else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Internet';
    else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
    else if (/Chrome|CriOS/i.test(ua)) browser = 'Chrome';
    else if (/Safari/i.test(ua)) browser = 'Safari';

    return `${os} · ${browser}`;
}

const devicesCol = (uid) => FB.collection(FB.db, 'users', uid, 'devices');
const deviceRef = (uid, deviceId) => FB.doc(FB.db, 'users', uid, 'devices', deviceId);

/** ¿Este navegador sigue siendo de confianza? (marcado aquí y presente en la lista) */
export async function isThisDeviceTrusted(uid) {
    if (safeLocal.get(trustedKey(uid)) !== '1') return false;
    const snap = await FB.getDoc(deviceRef(uid, getDeviceId()));
    return snap.exists();
}

export async function registerThisDevice(uid) {
    safeLocal.set(trustedKey(uid), '1');
    const deviceId = getDeviceId();
    await FB.setDoc(deviceRef(uid, deviceId), {
        name: getDeviceName(),
        lastSeen: FB.serverTimestamp()
    }, { merge: true });
    return deviceId;
}

export function forgetThisDevice(uid) {
    safeLocal.remove(trustedKey(uid));
}

/** Avisa si este dispositivo se borra de la lista (lo cerraron desde otro). */
export function watchThisDevice(uid, onRevoked) {
    let seen = false;
    return FB.onSnapshot(deviceRef(uid, getDeviceId()), (snap) => {
        if (snap.exists()) seen = true;
        else if (seen) onRevoked();
    }, (err) => console.error("Error vigilando el dispositivo:", err));
}

export function subscribeToDevices(uid, callback) {
    return FB.onSnapshot(devicesCol(uid), (snap) => {
        const devices = snap.docs.map(d => ({ ...d.data(), id: d.id }));
        const ms = (ts) => ts?.toMillis ? ts.toMillis() : (ts?.seconds ? ts.seconds * 1000 : 0);
        devices.sort((a, b) => ms(b.lastSeen) - ms(a.lastSeen));
        callback(devices);
    }, (err) => console.error("Error leyendo dispositivos:", err));
}

export async function revokeDevice(uid, deviceId) {
    await FB.deleteDoc(deviceRef(uid, deviceId));
}

/** Quita este navegador de la lista (al cerrar sesión aquí). */
export async function removeThisDevice(uid) {
    forgetThisDevice(uid);
    try {
        await FB.deleteDoc(deviceRef(uid, getDeviceId()));
    } catch (e) {
        console.error("No se pudo quitar el dispositivo:", e);
    }
}

// ---------- "Olvidé mi contraseña" ----------

async function deleteCollection(colRef) {
    const snap = await FB.getDocs(colRef);
    await Promise.all(snap.docs.map(d => FB.deleteDoc(d.ref)));
    return snap.docs;
}

/**
 * Borra los datos personales: gastos, recurrentes, categorías, presupuesto,
 * dispositivos y contraseña.
 * Los productos publicados en el catálogo común (que usan otros usuarios) se conservan.
 */
export async function wipePersonalData(uid) {
    for (const name of ['products', 'recurring', 'categories']) {
        await deleteCollection(FB.collection(FB.db, 'users', uid, name));
    }
    await deleteCollection(devicesCol(uid));
    await FB.deleteDoc(FB.doc(FB.db, 'users', uid));
    await FB.deleteDoc(passwordRef(uid));
    forgetThisDevice(uid);
}
