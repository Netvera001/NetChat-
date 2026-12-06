/*
 * NetChat branded Firebase email-action page (reset-password.html).
 *
 * Firebase's "Customize action URL" is shared by the password-reset and the email-verification
 * templates, so this ONE page handles both, switching on the `mode` query parameter:
 *   mode=resetPassword → verifyPasswordResetCode → new-password form → confirmPasswordReset
 *   mode=verifyEmail   → applyActionCode
 * Success is displayed ONLY after Firebase resolves the corresponding call.
 * The oobCode is never stored anywhere.
 */
import { auth, describeAuthError, isNetworkError, passwordProblems, safeContinueUrl } from './firebase-core.js';
import {
  verifyPasswordResetCode,
  confirmPasswordReset,
  applyActionCode,
  reload
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const mode = params.get('mode');
const oobCode = params.get('oobCode');
const form = $('resetForm');
const checking = $('checking');
const result = $('result');
const submitBtn = $('submitBtn');
let verifiedEmail = '';

$('year').textContent = new Date().getFullYear();

/* ---------- rendering helpers ---------- */
function icon(name, tone) {
  const el = $('stateIcon');
  el.className = 'icon-wrap' + (tone ? ` state-icon-${tone}` : '');
  el.innerHTML = `<span class="material-symbols-outlined">${name}</span>`;
}
function showResult(message, kind) {
  result.textContent = message;
  result.className = `result ${kind}`;
  result.hidden = !message;
}
function setPrimary(label, href) {
  const a = $('primaryAction');
  if (!label) { a.hidden = true; return; }
  a.textContent = label;
  a.href = href;
  a.hidden = false;
}
function setRetry(handler) {
  const b = $('retryBtn');
  b.hidden = !handler;
  b.onclick = handler || null;
}
function setBack(label, href) {
  const link = $('backLink');
  link.hidden = !label;
  if (label) { link.textContent = label; link.href = href; }
}
function reset() {
  checking.hidden = true; form.hidden = true; result.hidden = true;
  setPrimary(); setRetry(); setBack('Back to NetChat sign in', 'auth.html#login');
}
function showChecking(text) {
  reset();
  checking.hidden = false;
  checking.querySelector('span:last-child').textContent = text;
}

function showFailure({ title, intro, message, kind = 'error', tone = 'bad', iconName = 'link_off', retry = null, primary = null }) {
  reset();
  icon(iconName, tone);
  $('pageTitle').textContent = title;
  $('introText').textContent = intro;
  showResult(message, kind);
  if (retry) setRetry(retry);
  if (primary) setPrimary(primary.label, primary.href);
}

/* ---------- email verification ---------- */
async function runVerifyEmail() {
  showChecking('Verifying your email address…');
  $('pageTitle').textContent = 'Verifying your email';
  $('introText').textContent = 'Please wait while we confirm your link with Firebase.';
  icon('mark_email_read');
  try {
    await applyActionCode(auth, oobCode);                 // Firebase validates + applies the code
    reset();
    icon('mark_email_read', 'ok');
    $('pageTitle').textContent = 'Email verified';
    $('introText').textContent = 'Your email address has been verified. Continue to NetChat to finish creating your account.';
    showResult('Email verified successfully.', 'success');
    setPrimary('Continue to NetChat', safeContinueUrl(params.get('continueUrl'), 'auth.html?verified=1'));
    setBack('');
  } catch (error) {
    console.error('Email verification failed:', error);
    if (isNetworkError(error)) {
      showFailure({ title: 'Connection problem', intro: 'We could not reach Firebase to verify your email.',
        message: describeAuthError(error), kind: 'warning', tone: 'warn', iconName: 'wifi_off', retry: runVerifyEmail });
      return;
    }
    if (error.code === 'auth/user-disabled') {
      showFailure({ title: 'Account disabled', intro: 'This NetChat account cannot be verified.', message: describeAuthError(error) });
      return;
    }
    // Firebase answers "invalid-action-code" for both "already used" and "malformed".
    // If this browser holds a session that Firebase confirms is verified, say so.
    try {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (user && error.code === 'auth/invalid-action-code') {
        await reload(user);
        if (user.emailVerified) {
          reset();
          icon('verified', 'ok');
          $('pageTitle').textContent = 'Already verified';
          $('introText').textContent = 'This link was already used.';
          showResult(`Firebase confirms that ${user.email} is verified. You can continue to NetChat.`, 'info');
          setPrimary('Continue to NetChat', 'auth.html?verified=1');
          setBack('');
          return;
        }
      }
    } catch (_) { /* fall through to the generic failure below */ }

    const expired = error.code === 'auth/expired-action-code';
    showFailure({
      title: expired ? 'Verification link expired' : 'Verification link unavailable',
      intro: 'For your security, email links can only be used once and expire after a limited time.',
      message: expired ? 'This verification link has expired. Log in to NetChat and tap “Resend verification email”.'
                       : 'This verification link is invalid or has already been used. If you already verified, log in to NetChat. Otherwise log in and tap “Resend verification email”.',
      primary: { label: 'Go to NetChat', href: 'auth.html#login' }
    });
    setBack('');
  }
}

/* ---------- password reset ---------- */
async function runVerifyResetCode() {
  showChecking('Verifying your secure link…');
  try {
    verifiedEmail = await verifyPasswordResetCode(auth, oobCode);
    reset();
    icon('lock_reset');
    $('pageTitle').textContent = 'Create a new password';
    $('introText').textContent = `Choose a new password for ${verifiedEmail}.`;
    form.hidden = false;
    setBack('Back to NetChat sign in', 'auth.html#login');
    updateChecks();
  } catch (error) {
    console.error('Password reset link verification failed:', error);
    if (isNetworkError(error)) {
      showFailure({ title: 'Connection problem', intro: 'We could not reach Firebase to check your reset link.',
        message: describeAuthError(error), kind: 'warning', tone: 'warn', iconName: 'wifi_off', retry: runVerifyResetCode });
      return;
    }
    const expired = error.code === 'auth/expired-action-code';
    showFailure({
      title: expired ? 'Reset link expired' : 'Reset link unavailable',
      intro: 'For your security, reset links can only be used once and expire after a limited time.',
      message: error.code === 'auth/user-disabled' ? describeAuthError(error)
        : expired ? 'This password-reset link has expired. Request a new one from the NetChat login page.'
                  : 'This password-reset link is invalid or has already been used. Request a new one from the NetChat login page.',
      primary: { label: 'Request a new link', href: 'auth.html#login' }
    });
    setBack('');
  }
}

/* show/hide password */
document.querySelectorAll('.reveal').forEach((button) => {
  button.addEventListener('click', () => {
    const input = $(button.dataset.target);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.querySelector('.material-symbols-outlined').textContent = show ? 'visibility_off' : 'visibility';
    button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
});

/* live password checklist */
function mark(id, ok) {
  const li = $(id);
  li.classList.toggle('ok', ok);
  li.querySelector('.material-symbols-outlined').textContent = ok ? 'check_circle' : 'radio_button_unchecked';
}
function updateChecks() {
  const pw = $('newPassword').value;
  const problems = passwordProblems(pw);
  mark('chkLen', !problems.some((p) => p.startsWith('at least')));
  mark('chkLetter', !problems.includes('a letter'));
  mark('chkNum', !problems.includes('a number'));
  mark('chkMatch', pw.length > 0 && pw === $('confirmPassword').value);
}
$('newPassword').addEventListener('input', updateChecks);
$('confirmPassword').addEventListener('input', updateChecks);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('newPassword').value;
  const confirmation = $('confirmPassword').value;
  result.hidden = true;

  const problems = passwordProblems(password);
  if (problems.length) {
    showResult('Your new password needs ' + problems.join(', ') + '.', 'error');
    $('newPassword').focus();
    return;
  }
  if (password !== confirmation) {
    showResult('The passwords do not match. Please check and try again.', 'error');
    $('confirmPassword').focus();
    return;
  }

  submitBtn.disabled = true;
  submitBtn.setAttribute('aria-busy', 'true');
  submitBtn.querySelector('span:first-child').textContent = 'Updating password…';
  try {
    await confirmPasswordReset(auth, oobCode, password);   // success is shown only after Firebase confirms
    reset();
    icon('check_circle', 'ok');
    $('pageTitle').textContent = 'Password updated';
    $('introText').textContent = 'Your NetChat password has been changed.';
    showResult('Your password has been updated successfully.', 'success');
    setPrimary('Continue to NetChat login', 'auth.html#login');
    setBack('');
    $('newPassword').value = ''; $('confirmPassword').value = '';
  } catch (error) {
    console.error('Password update failed:', error);
    if (['auth/expired-action-code', 'auth/invalid-action-code'].includes(error.code)) {
      showFailure({
        title: error.code === 'auth/expired-action-code' ? 'Reset link expired' : 'Reset link unavailable',
        intro: 'For your security, reset links can only be used once and expire after a limited time.',
        message: describeAuthError(error) + ' Request a new one from the NetChat login page.',
        primary: { label: 'Request a new link', href: 'auth.html#login' }
      });
      setBack('');
    } else {
      showResult(describeAuthError(error, 'reset'), 'error');
    }
  } finally {
    submitBtn.disabled = false;
    submitBtn.removeAttribute('aria-busy');
    const label = submitBtn.querySelector('span:first-child');
    if (label) label.textContent = 'Save new password';
  }
});

/* ---------- dispatch ---------- */
if (!oobCode || !mode) {
  showFailure({ title: 'Action link unavailable', intro: 'This page is opened from the links in NetChat emails.',
    message: 'This link is missing required security information. Request a fresh email from NetChat.',
    primary: { label: 'Go to NetChat', href: 'auth.html#login' } });
  setBack('');
} else if (mode === 'verifyEmail') {
  runVerifyEmail();
} else if (mode === 'resetPassword') {
  runVerifyResetCode();
} else {
  showFailure({ title: 'Unsupported action', intro: 'NetChat cannot process this kind of email link.',
    message: 'This link type is not supported. Request a new email from NetChat.',
    primary: { label: 'Go to NetChat', href: 'auth.html#login' } });
  setBack('');
}
