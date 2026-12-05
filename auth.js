// Inicio de sesión con Google + contraseña de primer acceso + "Mis dispositivos"
// (igual que en NutriTrack). Es el punto de entrada de la parte de Firebase.

import * as FB from './firebase-config.js';
import * as Device from './device-security.js';
import * as SecurityUI from './security-ui.js';
import * as Cloud from './cloud-sync.js';

let stopDeviceWatch = null;
let authRun = 0; // evita que una comprobación vieja actúe tras cambiar de usuario
let currentUser = null;

function stopWatching() {
    if (stopDeviceWatch) { stopDeviceWatch(); stopDeviceWatch = null; }
}

function initAuth() {
    FB.onAuthStateChanged(FB.auth, (user) => {
        const run = ++authRun;
        stopWatching();
        // Mientras no se compruebe el dispositivo no se cargan datos del usuario
        Cloud.stopAll();
        currentUser = null;
        updateAccountUI();

        if (!user) {
            SecurityUI.showLoginScreen({ onLogin: login });
            return;
        }
        checkDevice(user, run);
    });
}

/** ¿Este navegador puede abrir la app directamente o hay que pedir la contraseña? */
async function checkDevice(user, run) {
    const stillCurrent = () => run === authRun;
    SecurityUI.showCheckingScreen();

    try {
        const record = await Device.getPasswordRecord(user.uid);
        if (!stillCurrent()) return;

        if (!record) {
            SecurityUI.showSetupScreen({
                onConfirm: async (password) => {
                    // Por si la contraseña se creó mientras tanto desde otro dispositivo
                    if (await Device.getPasswordRecord(user.uid)) return checkDevice(user, run);
                    await Device.savePassword(user.uid, password);
                    await openApp(user, run);
                },
                onLogout: logout
            });
            return;
        }

        if (await Device.isThisDeviceTrusted(user.uid)) {
            if (stillCurrent()) await openApp(user, run);
            return;
        }
        if (!stillCurrent()) return;

        Device.forgetThisDevice(user.uid); // lo cerraron desde otro dispositivo
        SecurityUI.showUnlockScreen({
            onUnlock: async (password) => {
                // Se lee de nuevo por si la contraseña se cambió mientras esta pantalla estaba abierta
                const current = await Device.getPasswordRecord(user.uid);
                if (!current) return checkDevice(user, run);
                await Device.verifyPassword(current, password); // lanza error si no coincide
                await openApp(user, run);
            },
            onForgot: async () => {
                await Device.wipePersonalData(user.uid);
                checkDevice(user, run); // vuelve a pedir crear contraseña
            },
            onLogout: logout
        });
    } catch (error) {
        console.error("Error comprobando el dispositivo:", error);
        if (!stillCurrent()) return;
        SecurityUI.showErrorScreen({
            onRetry: () => checkDevice(user, run),
            onLogout: logout
        });
    }
}

/** Marca este navegador como de confianza y carga los datos. */
async function openApp(user, run) {
    try {
        await Device.registerThisDevice(user.uid);
        if (run !== authRun) return;
        stopWatching();
        stopDeviceWatch = Device.watchThisDevice(user.uid, async () => {
            stopWatching();
            Device.forgetThisDevice(user.uid);
            await FB.signOut(FB.auth);
            alert("Se cerró la sesión en este dispositivo desde otro dispositivo.");
        });
    } catch (e) {
        console.error("No se pudo registrar el dispositivo:", e);
    }
    if (run !== authRun) return;

    try {
        await Cloud.startUser(user);
    } catch (e) {
        if (run !== authRun) return;
        SecurityUI.showErrorScreen({ onRetry: () => openApp(user, run), onLogout: logout });
        return;
    }
    if (run !== authRun) return;
    currentUser = user;
    updateAccountUI();
    SecurityUI.hideSecurityScreen();
}

async function login() {
    try {
        await FB.signInWithPopup(FB.auth, FB.provider);
    } catch (error) {
        // Cerrar la ventana de Google no es un error
        if (error.code === 'auth/popup-closed-by-user' || error.code === 'auth/cancelled-popup-request') return;
        console.error("Login failed:", error);
        throw error;
    }
}

/** Cerrar sesión aquí: quita este navegador de "Mis dispositivos". */
async function logout() {
    const user = FB.auth.currentUser;
    stopWatching(); // si no, borrar el propio dispositivo dispararía el aviso de "cerrada desde otro"
    if (user) await Device.removeThisDevice(user.uid);
    // onAuthStateChanged se encarga de limpiar los datos y mostrar la pantalla de inicio
    await FB.signOut(FB.auth);
}

function initialAvatar(name) {
    const letter = (name || '?').trim().charAt(0).toUpperCase() || '?';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#1a9a60"/><text x="50%" y="54%" font-size="30" text-anchor="middle" dominant-baseline="middle" fill="#fff" font-family="sans-serif">${letter.replace(/[<>&"']/g, '')}</text></svg>`;
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

function updateAccountUI() {
    const box = document.getElementById('accountBox');
    if (!box) return;
    box.classList.toggle('hidden', !currentUser);
    if (!currentUser) return;
    const avatar = document.getElementById('userAvatar');
    avatar.src = currentUser.photoURL || initialAvatar(currentUser.displayName);
    avatar.onerror = () => { avatar.onerror = null; avatar.src = initialAvatar(currentUser.displayName); };
    document.getElementById('userName').textContent = currentUser.displayName || 'Mi cuenta';
    document.getElementById('userEmail').textContent = currentUser.email || '';
}

// Botones del menú lateral (Mis dispositivos, Cambiar contraseña, Cerrar sesión)
document.querySelectorAll('[data-account]').forEach(btn => btn.addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    if (!currentUser) return;
    const action = btn.dataset.account;
    if (action === 'devices') SecurityUI.openDevicesModal(currentUser.uid);
    if (action === 'password') {
        const uid = currentUser.uid;
        SecurityUI.openChangePasswordDialog({ onConfirm: (password) => Device.savePassword(uid, password) });
    }
    if (action === 'logout' && confirm('¿Cerrar sesión en este dispositivo?')) logout();
}));

// Lo que usa el resto de la app
window.cloudSave = Cloud.saveChanges;
window.cloudCatalog = Cloud.catalog;
window.isLoggedIn = () => !!currentUser;

SecurityUI.showCheckingScreen();
initAuth();
