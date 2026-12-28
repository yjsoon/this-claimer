import {
  API_BASE,
  AUTH_KEY,
  REMEMBER_KEY,
  THEME_KEY,
  THEME_CYCLE,
  THEME_LABELS,
  THEME_ICONS,
} from './constants.js';

const status = document.getElementById('status');
const authOverlay = document.getElementById('authOverlay');
const passwordInput = document.getElementById('passwordInput');
const rememberMe = document.getElementById('rememberMe');
const themeToggle = document.getElementById('themeToggle');

let onAuthSuccess = () => {};
// True while the status line holds a message about the password prompt itself.
let promptStatusShown = false;

export function setOnAuthSuccess(fn) {
  onAuthSuccess = fn;
}

export function getAuthToken() {
  return localStorage.getItem(AUTH_KEY) || sessionStorage.getItem(AUTH_KEY);
}

export function setAuthToken(token, remember) {
  if (remember) {
    localStorage.setItem(AUTH_KEY, token);
    localStorage.setItem(REMEMBER_KEY, 'true');
  } else {
    sessionStorage.setItem(AUTH_KEY, token);
    localStorage.removeItem(AUTH_KEY);
    localStorage.removeItem(REMEMBER_KEY);
  }
}

export function clearAuthToken() {
  localStorage.removeItem(AUTH_KEY);
  sessionStorage.removeItem(AUTH_KEY);
}

function shouldRemember() {
  return localStorage.getItem(REMEMBER_KEY) === 'true';
}

export function getThemePreference() {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === 'light' || stored === 'dark' || stored === 'auto' ? stored : 'auto';
}

function resolveTheme(preference) {
  if (preference === 'auto') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return preference;
}

function updateThemeToggleUi(preference) {
  if (!themeToggle) return;
  const label = THEME_LABELS[preference] || 'System';
  themeToggle.innerHTML = `${THEME_ICONS[preference] || THEME_ICONS.auto}<span class="icon-btn-label">${label}</span>`;
  themeToggle.setAttribute('aria-label', `Colour theme: ${label}. Click to change.`);
  themeToggle.setAttribute('title', `${label} theme`);
}

function applyTheme(preference) {
  const resolved = resolveTheme(preference);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePreference = preference;
  document.body.dataset.theme = resolved;
  updateThemeToggleUi(preference);
}

function cycleTheme() {
  const current = getThemePreference();
  const next = THEME_CYCLE[(THEME_CYCLE.indexOf(current) + 1) % THEME_CYCLE.length];
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
}

export function authHeaders() {
  const token = getAuthToken();
  // X-Actor tells the receipt history these changes came from the web app.
  return token ? { 'X-Auth-Token': token, 'X-Actor': 'web app' } : {};
}

// `message` says why the prompt opened. It replaces whatever the status line
// held, such as the progress text of the action that just lost its session.
// Without one, the outcome already on the page moves into the prompt so the
// prompt does not hide it.
export function showPasswordPrompt(message = '') {
  authOverlay.style.display = 'flex';
  rememberMe.checked = shouldRemember();
  passwordInput.focus();
  if (message) showPromptStatus(message);
  else placeStatus();
}

function showPromptStatus(message) {
  showStatus('error', message);
  promptStatusShown = true;
}

// A message about the prompt is stale once the password is retried or the
// prompt goes. Any other outcome goes back to the page with the user.
function clearPromptStatus() {
  if (promptStatusShown) hideStatus();
}

export function hidePasswordPrompt() {
  authOverlay.style.display = 'none';
  clearPromptStatus();
  placeStatus();
}

export async function checkAuth() {
  const token = getAuthToken();
  if (!token) {
    showPasswordPrompt();
    return false;
  }

  try {
    // Cheapest authenticated call: one receipt, not the default page of 100.
    const response = await fetch(`${API_BASE}/list?limit=1`, {
      headers: authHeaders(),
    });
    if (response.status === 429) {
      // Locked out for a few minutes: keep the saved password, it may be right.
      showPasswordPrompt('Too many attempts. Try again in a few minutes.');
      return false;
    }
    if (response.status === 401) {
      clearAuthToken();
      showPasswordPrompt();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function handlePasswordSubmit() {
  const password = passwordInput.value.trim();
  if (!password) return;

  clearPromptStatus();
  setAuthToken(password, rememberMe.checked);

  try {
    const response = await fetch(`${API_BASE}/list?limit=1`, {
      headers: authHeaders(),
    });
    if (response.status === 401 || response.status === 429) {
      clearAuthToken();
      showPromptStatus(response.status === 429 ? 'Too many attempts. Try again in a few minutes.' : 'Invalid password');
      passwordInput.value = '';
      passwordInput.focus();
      return;
    }
    hidePasswordPrompt();
    onAuthSuccess();
  } catch {
    showPromptStatus('Connection failed');
  }
}

const statusText = status?.querySelector('.status-text');
const statusDismiss = status?.querySelector('.status-dismiss');
const statusDetailsBtn = status?.querySelector('.status-details');
const statusDetailsPanel = document.getElementById('statusDetails');
const statusDetailsList = document.getElementById('statusDetailsList');

function statusSlot(name) {
  return document.querySelector(`[data-status-slot="${name}"]`);
}

// The page slot sits under whatever covers the page, so an outcome shown while
// the password prompt, Settings or a preview is up goes into that layer's own
// slot. Each slot reserves or overlays its space, so nothing moves when the
// message appears or is dismissed.
// The prompt and Settings reserve room, so they also take over a message that
// was already showing when they opened. The preview does not: there the message
// lies over the top of the receipt, so an older outcome stays on the page and
// is readable again when the preview closes.
function currentStatusSlot() {
  if (authOverlay && authOverlay.style.display !== 'none') return statusSlot('auth');
  if (document.getElementById('settingsDialog')?.open) return statusSlot('settings');
  if (document.getElementById('previewOverlay')?.classList.contains('active')) return statusSlot('preview');
  return null;
}

export function placeStatus() {
  const slot = currentStatusSlot() || statusSlot('page');
  if (status && slot && status.parentElement !== slot) slot.append(status);
}

function clearStatusDetails() {
  if (statusDetailsList) statusDetailsList.replaceChildren();
  if (statusDetailsBtn) {
    statusDetailsBtn.hidden = true;
    statusDetailsBtn.setAttribute('aria-expanded', 'false');
  }
  if (statusDetailsPanel) statusDetailsPanel.hidden = true;
}

// `details` is the per-file list behind a one-line summary. It opens in the
// page flow, so it pushes Upload receipts down instead of covering it.
function setStatusDetails(details) {
  clearStatusDetails();
  if (!details?.length || !statusDetailsBtn || !statusDetailsList) return;
  for (const item of details) {
    const line = document.createElement('li');
    line.textContent = String(item);
    statusDetailsList.append(line);
  }
  statusDetailsBtn.hidden = false;
}

function hideStatus() {
  if (!status) return;
  promptStatusShown = false;
  status.hidden = true;
  status.className = 'status';
  if (statusText) statusText.textContent = '';
  clearStatusDetails();
}

if (statusDismiss) {
  statusDismiss.addEventListener('click', hideStatus);
}

if (statusDetailsBtn && statusDetailsPanel) {
  statusDetailsBtn.addEventListener('click', () => {
    const open = statusDetailsPanel.hidden;
    statusDetailsPanel.hidden = !open;
    statusDetailsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}

export function showStatus(type, message, details) {
  if (!status) return;
  promptStatusShown = false;
  status.className = `status ${type}`;
  if (statusText) statusText.textContent = message;
  else status.textContent = message;
  setStatusDetails(details);
  placeStatus();
  status.hidden = false;
}

export function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  // This helper is also used inside quoted HTML attributes.
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "14 Sep 2026": unambiguous day-first form regardless of the browser locale.
export function formatDateForLocale(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return `${date.getUTCDate()} ${MONTH_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function formatCurrencyAmount(currency, amount) {
  if (!Number.isFinite(amount)) return '';
  if (currency === 'SGD') return `S$${amount.toFixed(2)}`;
  if (currency) return `${currency} ${amount.toFixed(2)}`;
  return amount.toFixed(2);
}

export function initTheme() {
  if (themeToggle) {
    themeToggle.addEventListener('click', cycleTheme);
  }
  applyTheme(getThemePreference());
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (getThemePreference() === 'auto') applyTheme('auto');
    });
  }
}

export function initAuthUi() {
  const authSubmit = document.getElementById('authSubmit');
  authSubmit.addEventListener('click', handlePasswordSubmit);
  passwordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handlePasswordSubmit();
  });
}
