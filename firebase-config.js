import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getFirestore, collection, doc, setDoc, addDoc, updateDoc, deleteDoc, onSnapshot, getDoc, getDocs, writeBatch, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

// Configuración del proyecto de Firebase de MoneyTrack
// (Firebase Console > ⚙️ Configuración del proyecto > Tus apps > SDK de Firebase > Configuración)
const firebaseConfig = {
  apiKey: "AIzaSyDZ4FZ4tSd5wWAnGlkGTkvF8Oa7iI_7e_Y",
  authDomain: "moneytrack-xyz.firebaseapp.com",
  projectId: "moneytrack-xyz",
  storageBucket: "moneytrack-xyz.firebasestorage.app",
  messagingSenderId: "120081457342",
  appId: "1:120081457342:web:4e9b430867f81e47eb3eef"
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);
const provider = new GoogleAuthProvider();

// Las reglas de seguridad de Firestore están en firestore.rules

export {
    db, auth, provider,
    signInWithPopup, signOut, onAuthStateChanged,
    collection, doc, setDoc, addDoc, updateDoc, deleteDoc, onSnapshot, getDoc, getDocs, writeBatch, serverTimestamp
};
