/*
 * NetChat — sign-up, log-in, email verification and account-completion logic.
 *
 * CORE RULES (do not weaken):
 *   1. A Firebase Auth account whose emailVerified is false is only a PENDING registration.
 *      It never reaches the chat application and never gets a Firestore profile.
 *   2. The Firestore profile (user/{uid}) is created ONLY after
 *        a) reload(user) reports user.emailVerified === true, AND
 *        b) the ID token has been force-refreshed so Security Rules see email_verified.
 *   3. "Account created successfully" is shown ONLY after the profile write is confirmed
 *      by the server.
 *   4. Passwords are never persisted anywhere (no localStorage/sessionStorage/cookies/Firestore).
 *      Firebase keeps the *session* itself, so the user never needs to re-type a password
 *      to finish registration on the same browser; on another browser they simply log in.
 *
 * Account states (document.body.dataset.accountState):
 *   signed-out | registration-pending | verification-pending | email-verified |
 *   profile-pending | registered | session-expired
 */
import { auth, app, describeAuthError, isNetworkError, passwordProblems, passwordStrength } from "./firebase-core.js";

import {
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    sendPasswordResetEmail,
    sendEmailVerification,
    onAuthStateChanged,
    reload,
    signOut,
    updateProfile
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

import {
    getFirestore,
    collection,
    query,
    where,
    limit,
    getDocs,
    getDoc,
    getDocFromServer,
    doc,
    runTransaction,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";


/* Invitation capture: keep ?ref=<NetChat ID> for the whole registration (survives the e-mail verification step). */
(function captureReferral() {
    try {
        const r = new URLSearchParams(location.search).get('ref');
        // First link wins: a forwarded/second link never replaces the owner already captured (for 30 days).
        const at = Number(localStorage.getItem('nx:pendingRefAt') || 0), fresh = localStorage.getItem('nx:pendingRef') && Date.now() - at < 30 * 864e5;
        if (r && /^NC[0-9]{11}$/i.test(r.trim()) && !fresh) { localStorage.setItem('nx:pendingRef', r.trim().toUpperCase()); localStorage.setItem('nx:pendingRefAt', String(Date.now())); }
    } catch (e) { /* storage unavailable: referral simply is not recorded */ }
})();

const database = getFirestore(app);

(function () {
    'use strict';

    /* =====================================================================
     * constants & small helpers
     * ===================================================================== */
    const $ = (id) => document.getElementById(id);
    const PENDING_KEY = 'netchat_pending_verified_profile';   // name/email/photo URL only — NEVER a password
    const REMEMBER_KEY = 'netchat_remembered_email';
    const RESEND_KEY = 'netchat_resend_until';                // timestamp only
    const FORGOT_KEY = 'netchat_forgot_until';                // timestamp only
    const RESEND_COOLDOWN_MS = 60 * 1000;
    const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
    const FORGOT_COOLDOWN_MS = 30 * 1000;
    const POLL_MS = 5000;

    const CLOUD_NAME = 'haludoui';
    const UPLOAD_PRESET = 'My_NetChat_profile';
    const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
    const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

    const store = {
        get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
        set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* storage may be blocked */ } },
        del(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } }
    };
    const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /* ---------- element refs ---------- */
    const fullNameIn = $('fullName'), nameField = $('nameField'), nameNote = $('nameNote');
    const emailIn = $('email'), emailField = $('emailField'), emailNote = $('emailNote');
    const pass = $('password'), meter = $('meter'), meterLabel = $('meterLabel');
    const conf = $('confirm'), confirmField = $('confirmField'), matchNote = $('matchNote'), confirmWrap = $('confirmWrap');
    const form = $('signupForm'), btn = $('createBtn');
    const termsBox = $('terms'), termsWrap = $('termsWrap');
    const rememberBox = $('remember');
    const toast = $('toast');
    const modal = $('policyModal'), modalTitle = $('modalTitle'), modalBody = $('modalBody');
    const views = { form: $('formView'), pending: $('pendingView'), checking: $('checkingView') };

    /* =====================================================================
     * account state + messaging
     * ===================================================================== */
    function setAccountState(state) { document.body.dataset.accountState = state; }

    function showView(name) {
        Object.entries(views).forEach(([key, el]) => { el.hidden = key !== name; });
        if (name !== 'pending') stopPolling();
    }

    /** Persistent, accessible message. kind: error | success | warning | info */
    function say(el, message, kind) {
        if (!message) { el.hidden = true; el.textContent = ''; el.className = 'nc-banner'; return; }
        el.textContent = message;
        el.className = 'nc-banner ' + kind;
        el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
        el.hidden = false;
    }
    const sayForm = (m, k) => say($('formBanner'), m, k);
    const sayPending = (m, k) => say($('pendingBanner'), m, k);

    let toastTimer;
    function showToast(msg, type = 'error') {
        toast.textContent = msg;
        toast.classList.remove('success', 'error', 'info', 'warning');
        toast.classList.add(type);
        toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove('show'), 4600);
    }

    function setLoading(button, on) {
        button.disabled = on;
        button.classList.toggle('loading', on);
        button.setAttribute('aria-busy', on ? 'true' : 'false');
    }

    function setState(field, noteEl, ok, okMsg, errMsg) {
        field.classList.remove('valid', 'invalid');
        if (ok === null) { noteEl.textContent = ''; return; }
        field.classList.add(ok ? 'valid' : 'invalid');
        noteEl.textContent = ok ? (okMsg || '') : errMsg;
        noteEl.className = 'note ' + (ok ? 'ok' : 'err');
    }

    /** Email-action settings: where Firebase sends the user after the action page. */
    function actionSettings(hash = '') {
        const url = new URL('auth.html', window.location.href);
        if (hash === 'verify') url.searchParams.set('verified', '1');
        else url.hash = hash;
        return { url: url.href, handleCodeInApp: false };
    }

    /* =====================================================================
     * pending-profile store (name / email / photo URL — never a password)
     * ===================================================================== */
    function savePending(uid, data) {
        store.set(PENDING_KEY, JSON.stringify({ uid, ...data, savedAt: Date.now() }));
    }
    function readPending(uid) {
        const raw = store.get(PENDING_KEY);
        if (!raw) return {};
        try {
            const p = JSON.parse(raw) || {};
            // Never apply another account's pending data to this account.
            if (p.uid && p.uid !== uid) return {};
            return p;
        } catch (_) { return {}; }
    }
    const clearPending = () => store.del(PENDING_KEY);

    /* =====================================================================
     * live validation
     * ===================================================================== */
    fullNameIn.addEventListener('input', () => {
        const v = fullNameIn.value.trim();
        if (!v) { setState(nameField, nameNote, null); return; }
        setState(nameField, nameNote, v.length >= 2, '', 'Name looks too short');
    });
    emailIn.addEventListener('input', () => {
        const v = emailIn.value.trim();
        if (!v) { setState(emailField, emailNote, null); return; }
        setState(emailField, emailNote, validEmail(v), '', 'Enter a valid email address');
    });

    const strengthNames = ['', 'Weak', 'Fair', 'Good', 'Strong ✓'];
    pass.addEventListener('input', () => {
        const s = pass.value ? passwordStrength(pass.value) : 0;
        meter.className = 'meter' + (s ? ' s' + s : '');
        meterLabel.textContent = pass.value ? strengthNames[s] : '';
        checkMatch();
    });
    function checkMatch() {
        if (!conf.value) { matchNote.textContent = ''; confirmField.classList.remove('valid', 'invalid'); confirmWrap.style.borderColor = ''; return; }
        if (conf.value === pass.value) {
            setState(confirmField, matchNote, true, 'Passwords match ✓');
            confirmWrap.style.borderColor = 'rgba(52,211,153,.45)';
        } else {
            setState(confirmField, matchNote, false, '', 'Passwords do not match');
            confirmWrap.style.borderColor = 'rgba(248,113,113,.5)';
        }
    }
    conf.addEventListener('input', checkMatch);

    document.querySelectorAll('.eye-btn').forEach((b) => {
        b.addEventListener('click', () => {
            const input = $(b.dataset.eye);
            const icon = b.querySelector('.material-symbols-outlined');
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            icon.textContent = show ? 'visibility_off' : 'visibility';
            b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        });
    });

    /* =====================================================================
     * avatar upload (Cloudinary, unsigned preset)
     * ===================================================================== */
    let profileImageUrl = '';
    let profileImagePublicId = '';
    let profileImageDeleteToken = '';
    let isAvatarUploading = false;
    let avatarPreviewUrl = '';
    const zone = $('avatarZone'), file = $('avatarFile');

    function setAvatarStatus(message, state = '') {
        const status = $('avatarUploadStatus');
        status.textContent = message;
        status.className = 'avatar-upload-status' + (state ? ' ' + state : '');
    }

    /** Keeps the submit button disabled while a picture is uploading. */
    function refreshSubmitState() {
        if (authMode === 'signup') {
            btn.disabled = isAvatarUploading;
            btn.querySelector('.btn-text').textContent = isAvatarUploading ? 'Uploading profile picture…' : 'Create Account →';
        }
    }

    /** Best-effort cleanup of a picture the user replaced. Cloudinary allows unsigned
     *  deletion only with the short-lived delete_token returned at upload time (~10 min). */
    function discardUploadedAvatar() {
        if (!profileImageDeleteToken) return;
        const token = profileImageDeleteToken;
        profileImageDeleteToken = '';
        const fd = new FormData();
        fd.append('token', token);
        fetch(`https://api.cloudinary.com/v1_1/${CLOUD_NAME}/delete_by_token`, { method: 'POST', body: fd }).catch(() => {});
    }

    zone.addEventListener('click', () => { if (!isAvatarUploading) file.click(); });
    zone.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !isAvatarUploading) { e.preventDefault(); file.click(); }
    });

    file.addEventListener('change', async () => {
        const f = file.files && file.files[0];
        if (!f) return;
        file.value = '';

        if (!AVATAR_TYPES.includes(f.type)) {
            setAvatarStatus('Unsupported file type. Choose a JPG, PNG, WebP or GIF image.', 'error');
            return;
        }
        if (f.size > MAX_AVATAR_BYTES) {
            setAvatarStatus('That image is larger than 5 MB. Choose a smaller picture.', 'error');
            return;
        }
        if (!navigator.onLine) {
            setAvatarStatus('Network connection failed. Check your internet and try again.', 'error');
            return;
        }

        discardUploadedAvatar();                 // replacing an earlier upload
        isAvatarUploading = true;
        profileImageUrl = ''; profileImagePublicId = '';
        zone.classList.add('uploading');
        zone.setAttribute('aria-busy', 'true');
        setAvatarStatus('Uploading profile picture...', 'loading');
        refreshSubmitState();

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 45000);
        try {
            const fd = new FormData();
            fd.append('file', f);
            fd.append('upload_preset', UPLOAD_PRESET);
            const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD_NAME}/image/upload`, { method: 'POST', body: fd, signal: controller.signal });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.secure_url || !/^https:\/\//.test(data.secure_url)) {
                throw new Error(data.error && data.error.message ? data.error.message : 'The image host rejected the upload.');
            }
            // Only now is the upload confirmed.
            profileImageUrl = data.secure_url;
            profileImagePublicId = data.public_id || '';
            profileImageDeleteToken = data.delete_token || '';

            if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
            avatarPreviewUrl = URL.createObjectURL(f);
            const img = document.createElement('img');
            img.src = avatarPreviewUrl; img.alt = 'Profile picture preview';
            $('avatarInner').replaceChildren(img);
            setAvatarStatus('Profile picture uploaded successfully.', 'success');
        } catch (error) {
            console.error('Profile picture upload failed:', error);
            profileImageUrl = ''; profileImagePublicId = ''; profileImageDeleteToken = '';
            const msg = error.name === 'AbortError'
                ? 'The upload timed out. Check your connection and try again.'
                : (!navigator.onLine || error instanceof TypeError)
                    ? 'Network connection failed. The picture was not uploaded.'
                    : `Profile picture upload failed: ${error.message}`;
            setAvatarStatus(msg, 'error');
        } finally {
            clearTimeout(timeout);
            isAvatarUploading = false;
            zone.classList.remove('uploading');
            zone.removeAttribute('aria-busy');
            refreshSubmitState();
        }
    });

    /* =====================================================================
     * terms & privacy modal
     * ===================================================================== */
    const policies = {
        terms: {
            title: 'Terms of Service',
            html: '<h4>1. Acceptance</h4><p>By creating a NetChat account you agree to these Terms. If you do not agree, please do not use the service.</p>' +
                  '<h4>2. Your account</h4><p>You are responsible for keeping your password confidential and for all activity under your account. Choose a strong password — our strength meter can help.</p>' +
                  '<h4>3. Acceptable use</h4><p>Do not use NetChat to harass others, spread malware, or share unlawful content. We may suspend accounts that violate these rules.</p>' +
                  '<h4>4. Your content</h4><p>You retain ownership of what you post. You grant NetChat a limited license to store and display it so the service can function.</p>' +
                  '<h4>5. Changes</h4><p>We may update these terms from time to time. Continued use of NetChat after changes means you accept the updated terms.</p>'
        },
        privacy: {
            title: 'Privacy Policy',
            html: '<h4>1. What we collect</h4><p>We store your name, email and profile picture so you can sign in and be recognised by friends.</p>' +
                  '<h4>2. Remember me</h4><p>If you enable "Remember me", your email is saved on this device only (localStorage) so the form is pre-filled next time. Your password is never stored.</p>' +
                  '<h4>3. How we use data</h4><p>Your data is used only to operate NetChat: authentication, message delivery and account recovery. We never sell your personal information.</p>' +
                  '<h4>4. Your rights</h4><p>You can request a copy of your data or permanent deletion of your account at any time from the settings page.</p>' +
                  '<h4>5. Security</h4><p>Firebase and Cloudinary protect data in transit. Account access and database permissions depend on Firebase Authentication and the security rules deployed for this project.</p>'
        }
    };
    function openPolicy(kind) {
        modalTitle.textContent = policies[kind].title;
        modalBody.innerHTML = policies[kind].html;          // static, trusted strings above
        modal.classList.add('show');
        $('modalAccept').onclick = () => { termsBox.checked = true; closePolicy(); };
    }
    function closePolicy() { modal.classList.remove('show'); }
    $('termsLink').addEventListener('click', (e) => { e.preventDefault(); openPolicy('terms'); });
    $('privacyLink').addEventListener('click', (e) => { e.preventDefault(); openPolicy('privacy'); });
    $('modalClose').addEventListener('click', closePolicy);
    modal.addEventListener('click', (e) => { if (e.target === modal) closePolicy(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePolicy(); });

    /* =====================================================================
     * remember me (device-local email only)
     * ===================================================================== */
    function saveRememberedEmail() {
        if (rememberBox.checked && validEmail(emailIn.value.trim())) store.set(REMEMBER_KEY, emailIn.value.trim());
        else if (!rememberBox.checked) store.del(REMEMBER_KEY);
    }
    rememberBox.addEventListener('change', () => {
        if (rememberBox.checked) {
            if (validEmail(emailIn.value.trim())) { store.set(REMEMBER_KEY, emailIn.value.trim()); showToast('Email will be remembered on this device.', 'info'); }
        } else { store.del(REMEMBER_KEY); showToast('Remember me turned off.', 'info'); }
    });
    emailIn.addEventListener('change', saveRememberedEmail);
    (function restoreRemembered() {
        const saved = store.get(REMEMBER_KEY);
        if (saved) { emailIn.value = saved; rememberBox.checked = true; setState(emailField, emailNote, true); }
    })();

    /* =====================================================================
     * sign-up / log-in mode switching (single delegated listener)
     * ===================================================================== */
    let authMode = 'signup';
    function setAuthMode(mode) {
        authMode = mode;
        const login = mode === 'login';
        nameField.hidden = login;
        confirmField.hidden = login;
        $('avatarRow').hidden = login;
        $('avatarHint').hidden = login;
        $('avatarUploadStatus').hidden = login;
        termsWrap.hidden = login;
        meter.hidden = login;
        meterLabel.hidden = login;
        $('forgotWrap').hidden = !login;
        $('authTitle').textContent = login ? 'Welcome back' : 'Create your account';
        $('authSub').textContent = login ? 'Sign in to continue your conversations' : 'Join the neon conversation ✦';
        $('switchModeWrap').innerHTML = login
            ? 'New to NetChat? <a href="#signup" id="loginToggle">Create an account</a>'
            : 'Already on NetChat? <a href="#login" id="loginToggle">Log in</a>';
        pass.autocomplete = login ? 'current-password' : 'new-password';
        document.title = login ? 'NetChat — Log in' : 'NetChat — Create your account';
        btn.disabled = false;
        btn.querySelector('.btn-text').textContent = login ? 'Log In →' : 'Create Account →';
        refreshSubmitState();
    }
    $('switchModeWrap').addEventListener('click', (event) => {
        const link = event.target.closest('a');
        if (!link) return;
        event.preventDefault();
        sayForm('');
        setAuthMode(authMode === 'login' ? 'signup' : 'login');
    });

    /* =====================================================================
     * email-verification sending with cooldown
     * ===================================================================== */
    function cooldownLeft(key) {
        const until = Number(store.get(key) || 0);
        return Math.max(0, until - Date.now());
    }
    let cooldownTimer = null;
    const resendKeyFor = (user) => RESEND_KEY + ':' + (user ? user.uid : '');
    function paintResendCooldown() {
        const resendBtn = $('resendBtn');
        const rk = resendKeyFor(auth.currentUser);
        const label = resendBtn.querySelector('.btn-text');
        clearInterval(cooldownTimer);
        const tick = () => {
            const left = cooldownLeft(rk);
            if (left > 0) {
                resendBtn.disabled = true;
                label.textContent = `Resend available in ${Math.ceil(left / 1000)}s`;
            } else {
                resendBtn.disabled = false;
                label.textContent = 'Resend verification email';
                clearInterval(cooldownTimer);
            }
        };
        tick();
        cooldownTimer = setInterval(tick, 1000);
    }

    /** Sends a verification email. Resolves only if Firebase accepted it; throws otherwise. */
    async function sendVerification(user) {
        const rk = resendKeyFor(user);
        if (cooldownLeft(rk) > 0) {
            const e = new Error('cooldown'); e.code = 'netchat/cooldown'; throw e;
        }
        try {
            try {
                await sendEmailVerification(user, actionSettings('verify'));
            } catch (inner) {
                // The website address isn't in Firebase "Authorized domains" yet. Don't block sign-up:
                // send the standard verification e-mail (no return link); the screen detects verification by itself.
                const c = inner && inner.code;
                if (c === 'auth/unauthorized-continue-uri' || c === 'auth/invalid-continue-uri' || c === 'auth/missing-continue-uri') await sendEmailVerification(user);
                else throw inner;
            }
            store.set(rk, String(Date.now() + RESEND_COOLDOWN_MS));
        } catch (error) {
            if (error && error.code === 'auth/too-many-requests') store.set(rk, String(Date.now() + RATE_LIMIT_COOLDOWN_MS));
            throw error;
        }
    }

    /* =====================================================================
     * pending-verification screen
     * ===================================================================== */
    let pollTimer = null;
    function stopPolling() { clearInterval(pollTimer); pollTimer = null; document.removeEventListener('visibilitychange', onVisible); }
    function onVisible() { if (!document.hidden) silentVerificationCheck(); }
    async function silentVerificationCheck() {
        const user = auth.currentUser;
        if (!user || busy) return;
        try {
            await reload(user);
            if (user.emailVerified) { stopPolling(); routeUser(user); }
        } catch (_) { /* offline or transient — the manual button reports errors */ }
    }
    function startPolling() {
        stopPolling();
        pollTimer = setInterval(() => { if (!document.hidden) silentVerificationCheck(); }, POLL_MS);
        document.addEventListener('visibilitychange', onVisible);
    }

    /**
     * mode: 'verify' (waiting for email), 'profile' (email verified, profile write failed),
     *       'offline' (could not confirm status)
     */
    function showPending(user, { mode = 'verify', message = '', kind = 'warning' } = {}) {
        const profile = mode === 'profile';
        showView('pending');
        $('pendingIcon').className = 'state-icon ' + (profile ? 'bad' : 'warn');
        $('pendingIcon').innerHTML = `<span class="material-symbols-outlined">${profile ? 'error' : 'mark_email_unread'}</span>`;
        $('pendingTitle').textContent = profile ? 'Almost there' : 'Verify your email';
        $('pendingText').textContent = profile
            ? `Your email ${user.email} is verified, but your NetChat profile has not been created yet.`
            : `We sent a verification link to ${user.email}. Open it, tap “Verify email”, then come back here. Your NetChat account is not active until the address is verified.`;
        $('checkVerifiedBtn').hidden = profile;
        $('resendBtn').hidden = profile;
        $('retryProfileBtn').hidden = !profile;
        sayPending(message, kind);
        if (!profile) { paintResendCooldown(); startPolling(); }
        setAccountState(profile ? 'profile-pending' : 'verification-pending');
    }

    /* =====================================================================
     * profile creation — only after verified email + confirmed server write
     * ===================================================================== */
    async function withLock(name, fn) {
        if (navigator.locks && navigator.locks.request) return navigator.locks.request(name, fn);
        return fn();
    }

    async function generateUniqueNetChatID() {
        for (let attempt = 0; attempt < 8; attempt++) {
            const digits = Array.from({ length: 11 }, () => Math.floor(Math.random() * 10)).join('');
            const id = 'NC' + digits;
            const clash = await getDocs(query(collection(database, 'user'), where('netChatID', '==', id), limit(1)));
            if (clash.empty) return id;
        }
        throw new Error('Could not reserve a unique NetChat ID. Please try again.');
    }

    async function createProfileOnce(user) {
        const profileRef = doc(database, 'user', user.uid);   // Firebase UID is the permanent document ID
        const existing = await getDoc(profileRef);
        if (existing.exists()) return { created: false };

        const pending = readPending(user.uid);
        if (pending.email && user.email && pending.email.toLowerCase() !== user.email.toLowerCase()) {
            throw new Error('The saved registration details do not match this account.');
        }
        // Auth displayName/photoURL are the fallback when the user finishes on another browser.
        const fallbackName = user.email ? user.email.split('@')[0] : 'NetChat user';
        const fullName = String(pending.fullName || user.displayName || fallbackName).trim().slice(0, 80);
        const image = String(pending.profileImage || user.photoURL || '');
        const netChatID = await generateUniqueNetChatID();

        // Referral: only a real, different, existing user can be recorded, and only when the profile is first created.
        let referredBy = '';
        try {
            const code = (localStorage.getItem('nx:pendingRef') || '').toUpperCase();
            if (/^NC[0-9]{11}$/.test(code)) {
                const hit = await getDocs(query(collection(database, 'user'), where('netChatID', '==', code), limit(1)));
                if (!hit.empty && hit.docs[0].id !== user.uid) referredBy = hit.docs[0].id;
            }
        } catch (e) { console.warn('Referral lookup skipped:', e && e.code); }

        const created = await runTransaction(database, async (tx) => {
            const snap = await tx.get(profileRef);
            if (snap.exists()) return false;                    // another tab won the race: never overwrite
            tx.set(profileRef, {
                userFullname: fullName,
                userEmail: user.email,
                netChatID,
                theNewCreatedUser: user.uid,
                profileImage: /^https:\/\//.test(image) ? image : '',
                profileImagePublicId: String(pending.profileImagePublicId || ''),
                about: "Hi, I'm using NetChat.",
                privacy: { lastSeen: 'Everyone', pfp: 'Everyone', readReceipts: true, typing: true, grpInv: 'Everyone' },
                ...(referredBy ? { referredBy } : {}),
                createdAt: serverTimestamp()
            });
            return true;
        });

        // Confirm with the server before anyone is told the account exists.
        const confirmed = await getDocFromServer(profileRef);
        if (!confirmed.exists()) throw new Error('The profile could not be confirmed on the server.');
        clearPending();
        try { localStorage.removeItem('nx:pendingRef'); localStorage.removeItem('nx:pendingRefAt'); } catch (e) { /* ignore */ }
        return { created };
    }

    let profilePromise = null;
    function ensureProfile(user) {
        if (!profilePromise) {
            profilePromise = withLock('netchat-create-profile-' + user.uid, () => createProfileOnce(user))
                .finally(() => { profilePromise = null; });
        }
        return profilePromise;
    }

    async function showSuccessAndEnter() {
        setAccountState('registered');
        showView('checking');
        const overlay = $('doneOverlay');
        overlay.classList.add('show');
        await sleep(1900);
        window.location.replace('index.html');
    }

    /** Email is verified → create/confirm profile → enter the app. */
    let finishing = false;
    async function finishRegistration(user) {
        if (finishing) return;            // poll + auth listener + button must never run this twice
        finishing = true;
        setAccountState('email-verified');
        showView('checking');
        $('checkingTitle').textContent = 'Setting up your NetChat account…';
        $('checkingText').textContent = 'Your email is verified. Creating your profile.';
        try {
            // Security Rules read email_verified from the ID token, which is stale until refreshed.
            await user.getIdToken(true);
            setAccountState('profile-pending');
            const { created } = await ensureProfile(user);
            if (created) { await showSuccessAndEnter(); return; }
            setAccountState('registered');
            window.location.replace('index.html');
        } catch (error) {
            finishing = false;
            console.error('Profile creation failed:', error);
            showPending(user, { mode: 'profile', kind: 'error', message: describeAuthError(error, 'profile') });
        }
    }

    /* =====================================================================
     * central router: look at the REAL Firebase user, never at a redirect
     * ===================================================================== */
    let busy = false;            // true while a user-initiated flow (sign-up / log-in) drives routing itself
    let routeToken = 0;

    async function routeUser(user) {
        const token = ++routeToken;
        if (!user) {
            showView('form');
            setAccountState('signed-out');
            const q = new URLSearchParams(location.search);
            if (q.get('verified') === '1') {
                setAuthMode('login');
                sayForm('If you just verified your email, log in with your email and password to finish setting up your account.', 'info');
            } else if (q.get('session') === 'expired') {
                setAccountState('session-expired');
                setAuthMode('login');
                sayForm('Your session has expired. Please log in again.', 'warning');
            }
            return;
        }

        showView('checking');
        $('checkingTitle').textContent = 'Checking your account…';
        $('checkingText').textContent = 'One moment while we confirm your email status.';
        try {
            await reload(user);                                   // always re-read emailVerified from Firebase
        } catch (error) {
            if (token !== routeToken) return;
            if (['auth/user-token-expired', 'auth/user-disabled', 'auth/user-not-found', 'auth/invalid-user-token'].includes(error.code)) {
                try { await signOut(auth); } catch (_) {}
                showView('form'); setAuthMode('login'); setAccountState('session-expired');
                sayForm(error.code === 'auth/user-disabled' ? describeAuthError(error) : 'Your session has expired. Please log in again.', error.code === 'auth/user-disabled' ? 'error' : 'warning');
                return;
            }
            // Offline / transient: do NOT assume verified. Stay on the pending screen.
            showPending(user, { mode: 'verify', kind: 'warning', message: isNetworkError(error)
                ? 'Network connection failed. We could not confirm your email status. Check your internet and tap “I’ve verified my email”.'
                : describeAuthError(error) });
            return;
        }
        if (token !== routeToken) return;

        if (!user.emailVerified) {
            showPending(user, { mode: 'verify', kind: 'warning', message: 'Your email address has not been verified.' });
            return;
        }
        await finishRegistration(user);
    }

    onAuthStateChanged(auth, (user) => {
        if (busy) return;               // sign-up / log-in handlers route explicitly when they finish
        routeUser(user);
    });

    /* =====================================================================
     * pending-screen buttons
     * ===================================================================== */
    $('checkVerifiedBtn').addEventListener('click', async () => {
        const user = auth.currentUser;
        if (!user) { await routeUser(null); return; }
        const b = $('checkVerifiedBtn');
        setLoading(b, true);
        sayPending('');
        try {
            await reload(user);
            if (user.emailVerified) { await routeUser(user); return; }
            sayPending('Your email address has not been verified yet. Open the newest email from NetChat and tap “Verify email”.', 'warning');
        } catch (error) {
            sayPending(describeAuthError(error), 'error');
        } finally { setLoading(b, false); }
    });

    $('resendBtn').addEventListener('click', async () => {
        const user = auth.currentUser;
        if (!user) { await routeUser(null); return; }
        const b = $('resendBtn');
        b.disabled = true; b.classList.add('loading'); b.querySelector('.btn-text').textContent = 'Sending…';
        sayPending('');
        try {
            await reload(user);                                      // may already be verified
            if (user.emailVerified) { await routeUser(user); return; }
            await sendVerification(user);
            sayPending('Verification email sent successfully. Check your inbox and spam folder.', 'success');
        } catch (error) {
            if (error.code === 'netchat/cooldown') sayPending('Please wait before requesting another email.', 'warning');
            else { console.error('Resend failed:', error); sayPending(describeAuthError(error, 'resend'), 'error'); }
        } finally {
            b.classList.remove('loading');
            paintResendCooldown();
        }
    });

    $('retryProfileBtn').addEventListener('click', async () => {
        const user = auth.currentUser;
        if (!user) { await routeUser(null); return; }
        const b = $('retryProfileBtn');
        setLoading(b, true);
        try { await finishRegistration(user); } finally { setLoading(b, false); }
    });

    $('pendingSignOut').addEventListener('click', async (event) => {
        event.preventDefault();
        stopPolling();
        try { await signOut(auth); } catch (_) {}
        routeToken++;
        sayForm('');
        setAuthMode('login');
        showView('form');
        setAccountState('signed-out');
    });

    /* =====================================================================
     * forgot password
     * ===================================================================== */
    $('forgotPassword').addEventListener('click', async (event) => {
        event.preventDefault();
        const email = emailIn.value.trim().toLowerCase();
        if (!validEmail(email)) { sayForm('Enter your account email above, then tap Forgot password.', 'error'); emailIn.focus(); return; }
        if (cooldownLeft(FORGOT_KEY) > 0) {
            sayForm(`A reset email was just requested. You can request another in ${Math.ceil(cooldownLeft(FORGOT_KEY) / 1000)}s.`, 'warning');
            return;
        }
        const link = $('forgotPassword');
        link.setAttribute('aria-busy', 'true');
        link.textContent = 'Sending…';
        sayForm('');
        try {
            await sendPasswordResetEmail(auth, email, actionSettings('login'));
            store.set(FORGOT_KEY, String(Date.now() + FORGOT_COOLDOWN_MS));
            // With email-enumeration protection Firebase answers identically for unknown
            // addresses, so the wording must stay truthful in both cases.
            sayForm(`If ${email} is registered with NetChat, a password-reset email is on its way. Check your inbox and spam folder.`, 'success');
        } catch (error) {
            console.error('Password reset email failed:', error);
            sayForm(describeAuthError(error, 'reset'), 'error');
        } finally {
            link.removeAttribute('aria-busy');
            link.textContent = 'Forgot password?';
        }
    });

    /* =====================================================================
     * submit: log in / create account
     * ===================================================================== */
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        sayForm('');
        if (busy) return;

        /* ---------- log in ---------- */
        if (authMode === 'login') {
            const emailVal = emailIn.value.trim().toLowerCase();
            if (!validEmail(emailVal)) { sayForm('Enter a valid email address.', 'error'); return; }
            if (!pass.value) { sayForm('Enter your password.', 'error'); return; }
            busy = true; setLoading(btn, true);
            let user = null;
            try {
                const credential = await signInWithEmailAndPassword(auth, emailVal, pass.value);
                user = credential.user;
                saveRememberedEmail();
            } catch (error) {
                console.error('Login failed:', error);
                sayForm(describeAuthError(error, 'login'), 'error');
            } finally {
                busy = false; setLoading(btn, false);
            }
            if (user) { pass.value = ''; await routeUser(user); }     // verified? → profile → app. Otherwise → pending screen.
            return;
        }

        /* ---------- create account ---------- */
        if (isAvatarUploading) { sayForm('Please wait for the profile picture upload to finish.', 'warning'); return; }

        const problems = [];
        const fullNameVal = fullNameIn.value.trim();
        const emailVal = emailIn.value.trim().toLowerCase();
        if (fullNameVal.length < 2) problems.push('your full name');
        if (!validEmail(emailVal)) problems.push('a valid email address');
        const pwProblems = passwordProblems(pass.value);
        if (pwProblems.length) problems.push('a password with ' + pwProblems.join(', '));
        if (!conf.value || conf.value !== pass.value) problems.push('matching passwords');
        if (!termsBox.checked) problems.push('agreement to the Terms & Privacy Policy');
        if (problems.length) {
            sayForm('Please provide: ' + problems.join('; ') + '.', 'error');
            if (!termsBox.checked) {
                termsWrap.classList.remove('shake');
                void termsWrap.offsetWidth;
                termsWrap.classList.add('shake');
            }
            return;
        }

        busy = true; setLoading(btn, true);
        let newUser = null;
        try {
            const results = await createUserWithEmailAndPassword(auth, emailVal, pass.value);   // Firebase account = PENDING registration
            newUser = results.user;
            setAccountState('registration-pending');
            savePending(newUser.uid, {
                fullName: fullNameVal, email: emailVal,
                profileImage: profileImageUrl, profileImagePublicId
            });
            try {
                await updateProfile(newUser, { displayName: fullNameVal, photoURL: profileImageUrl || null });
            } catch (profileError) {
                console.warn('Auth display profile could not be updated; local pending profile retained.', profileError);
            }
            saveRememberedEmail();
            pass.value = ''; conf.value = ''; checkMatch();
        } catch (error) {
            console.error('Account creation failed:', error);
            if (error.code === 'auth/email-already-in-use') {
                // The user may have abandoned an earlier attempt: guide them to log in, never to re-register.
                setAuthMode('login');
                sayForm('This email is already registered. Please log in. If you never verified it, log in with the same password and we will let you resend the verification email.', 'warning');
            } else {
                sayForm(describeAuthError(error, 'signup'), 'error');
            }
        } finally {
            busy = false; setLoading(btn, false); refreshSubmitState();
        }
        if (!newUser) return;

        // Account exists in Firebase Auth → send the real verification email.
        try {
            await sendVerification(newUser);
            showPending(newUser, { mode: 'verify', kind: 'success', message: 'Verification email sent successfully. Registration is pending until you verify.' });
        } catch (mailError) {
            console.error('Account created but verification email failed:', mailError);
            showPending(newUser, { mode: 'verify', kind: 'error',
                message: `Your sign-in was created, but the verification email could not be sent: ${describeAuthError(mailError, 'resend')} Tap “Resend verification email” to try again. Your NetChat account is not active yet.` });
        }
    });

    /* =====================================================================
     * initial mode from the URL hash (#login / #signup)
     * ===================================================================== */
    if (location.hash === '#login') setAuthMode('login'); else setAuthMode('signup');
    showView('checking');     // until Firebase reports the persisted session (onAuthStateChanged fires once)
})();
