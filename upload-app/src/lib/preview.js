import { API_BASE } from './constants.js';
import { authHeaders, escapeHtml, placeStatus } from './core.js';

const page = document.querySelector('.container');
const previewOverlay = document.getElementById('previewOverlay');
const previewBackdrop = previewOverlay.querySelector('.preview-backdrop');
const previewClose = document.getElementById('previewClose');
const previewFilename = document.getElementById('previewFilename');
const previewImage = document.getElementById('previewImage');
const previewPdf = document.getElementById('previewPdf');
const previewSpinner = document.getElementById('previewSpinner');
const previewReview = document.getElementById('previewReview');
const previewFields = document.getElementById('previewFields');
const previewReviewBtn = document.getElementById('previewReviewBtn');
const previewReviewState = document.getElementById('previewReviewState');
const previewPrevious = document.getElementById('previewPrevious');
const previewNext = document.getElementById('previewNext');
const previewAmountInput = document.getElementById('previewAmountInput');
const previewAmountCurrency = document.getElementById('previewAmountCurrency');
const previewAmountFx = document.getElementById('previewAmountFx');
const previewHistoryBtn = document.getElementById('previewHistoryBtn');
const previewHistory = document.getElementById('previewHistory');
let previewOpener = null;
let previewKey = '';
let previewReviewAction = null;
let previewNavigateAction = null;
let previewAmountAction = null;
let previewAmountValue = 0;
let previewReviewed = false;
let previewRequest = 0;

function commitPreviewAmount() {
  if (!previewAmountAction) return true;
  if (!previewAmountInput.reportValidity()) return false;
  const amount = previewAmountInput.valueAsNumber;
  if (amount !== previewAmountValue) {
    previewAmountAction(amount);
    previewAmountValue = amount;
  }
  previewAmountInput.value = previewAmountValue.toFixed(2);
  return true;
}

function updatePreviewReview(reviewed) {
  previewReviewed = reviewed;
  previewReviewBtn.setAttribute('aria-pressed', String(reviewed));
  previewReviewBtn.title = `${reviewed ? 'Reviewed' : 'Not reviewed'} · Enter to toggle · ←/→ to navigate`;
  if (previewReviewState) previewReviewState.textContent = reviewed ? 'Reviewed' : 'Not reviewed';
}

// The click confirms this line, then opens the next one or closes on the last.
function updatePreviewConfirm(hasNext) {
  const label = previewReviewBtn.querySelector('.icon-btn-label');
  if (label) label.textContent = hasNext ? 'Confirm & next' : 'Confirm & close';
  previewReviewBtn.setAttribute('aria-label', hasNext
    ? 'Confirm invoice line and open the next one'
    : 'Confirm invoice line and close');
}

// Receipt metadata fields as the history shows them.
const FIELD_LABELS = {
  receiptDate: 'date', detectedReceiptDate: 'AI date', taggedAmount: 'amount', taggedCurrency: 'currency',
  taggedAmountSgdApprox: 'SGD estimate', taggedVendor: 'vendor', taggedPurpose: 'purpose',
  taggedGstShown: 'GST shown', taggedGstAmount: 'GST amount', taggedStatus: 'read status', taggedError: 'read error',
  linkedClaimDescription: 'claim', xeroPendingInvoiceNumber: 'Xero draft bill',
  section: 'section', gstShown: 'GST shown', taxType: 'tax code', amount: 'amount', date: 'date',
  description: 'description', accountCode: 'account', remark: 'remark', include: 'included', reviewed: 'reviewed',
};

function shown(value) {
  return value === null || value === undefined || value === '' ? '(none)' : String(value);
}

function describeChanges(changes = {}) {
  return Object.entries(changes)
    .filter(([field]) => FIELD_LABELS[field])
    .map(([field, [before, after]]) => `${FIELD_LABELS[field]}: ${shown(before)} → ${shown(after)}`);
}

function describeEntry({ action, details = {} }) {
  const changes = details.changes || {};
  const after = (field) => changes[field]?.[1];
  const before = (field) => changes[field]?.[0];
  switch (action) {
    case 'upload':
      return { title: details.source === 'gmail' ? `Imported from Gmail (${details.gmailAccount || 'linked account'})` : 'Uploaded',
        lines: [details.gmailSubject, details.originalName].filter(Boolean) };
    case 'link': return { title: 'Linked to a claim', lines: [shown(after('linkedClaimDescription'))] };
    case 'unlink': return { title: 'Unlinked from a claim', lines: [shown(before('linkedClaimDescription'))] };
    case 'date-edit': return { title: 'Receipt date changed', lines: describeChanges(changes) };
    case 'invoice-edit':
      return { title: details.reset ? 'Invoice line reset' : 'Invoice line edited', lines: describeChanges(changes) };
    case 'xero-draft': return { title: `Added to Xero draft bill ${shown(after('xeroPendingInvoiceNumber'))}`, lines: [] };
    case 'xero-draft-cleared': return { title: `Removed from Xero draft bill ${shown(before('xeroPendingInvoiceNumber'))}`, lines: [] };
    case 'marked-claimed':
      return { title: 'Marked claimed', lines: (details.claims || []).map((claim) => shown(claim.description || claim.id)) };
    case 'delete': return { title: 'Deleted', lines: [] };
    case 'ai-read': return { title: 'Read by AI', lines: describeChanges(changes) };
    default: return { title: action, lines: describeChanges(changes) };
  }
}

function renderHistory(entries) {
  if (entries.length === 0) {
    previewHistory.innerHTML = '<p class="preview-history-empty">No changes recorded. History covers changes made since it was turned on.</p>';
    return;
  }
  previewHistory.innerHTML = `<ol class="preview-history-list">${entries.map((entry) => {
    const { title, lines } = describeEntry(entry);
    const when = new Date(entry.at);
    // Without an Access identity the actor is just "password holder"; the
    // client (web app, Amp, a script) says more.
    const who = entry.actor === 'password holder' ? entry.client : `${entry.actor} · ${entry.client}`;
    return `<li>
      <div class="preview-history-head">
        <span class="preview-history-title">${escapeHtml(title)}</span>
        <time datetime="${escapeHtml(entry.at)}">${escapeHtml(when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}</time>
      </div>
      ${lines.map((line) => `<div class="preview-history-detail">${escapeHtml(line)}</div>`).join('')}
      <div class="preview-history-who">${escapeHtml(who)}</div>
    </li>`;
  }).join('')}</ol>`;
}

function setHistoryOpen(open) {
  previewHistory.hidden = !open;
  previewHistoryBtn.setAttribute('aria-pressed', String(open));
  previewHistoryBtn.textContent = open ? 'Receipt' : 'History';
  previewHistoryBtn.title = open ? 'Back to the receipt' : 'Who changed this receipt, and when';
}

async function showHistory() {
  const key = previewKey;
  setHistoryOpen(true);
  previewHistory.innerHTML = '<p class="preview-history-empty"><span class="spinner"></span> Loading history…</p>';
  try {
    const response = await fetch(`${API_BASE}/receipt/${encodeURIComponent(key)}/history`, { headers: authHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (key === previewKey) renderHistory(data.entries || []);
  } catch (err) {
    if (key === previewKey) previewHistory.innerHTML = `<p class="preview-history-empty">Couldn't load history: ${escapeHtml(err.message)}</p>`;
  }
}

function clearPreviewMedia() {
  for (const media of [previewImage, previewPdf]) {
    media.onload = null;
    if (media.src.startsWith('blob:')) URL.revokeObjectURL(media.src);
    media.removeAttribute('src');
    media.classList.remove('visible');
  }
}

export async function openPreview(key, displayName, { amount = 0, fxEstimate = false, onAmountChange = null, fields = null, reviewed = false, onReview = null, onNavigate = null, hasPrevious = false, hasNext = false } = {}) {
  const request = ++previewRequest;
  clearPreviewMedia();
  previewKey = key;
  setHistoryOpen(false);
  previewFilename.textContent = displayName;
  previewFilename.title = displayName;
  previewSpinner.classList.add('loading');
  previewReviewAction = typeof onReview === 'function' ? onReview : null;
  previewNavigateAction = typeof onNavigate === 'function' ? onNavigate : null;
  previewPrevious.hidden = previewNext.hidden = !previewNavigateAction;
  previewPrevious.disabled = !hasPrevious;
  previewNext.disabled = !hasNext;
  previewAmountAction = typeof onAmountChange === 'function' ? onAmountChange : null;
  previewAmountValue = amount;
  previewAmountInput.value = amount.toFixed(2);
  previewAmountFx.hidden = !fxEstimate;
  previewAmountCurrency.textContent = fxEstimate ? '≈ S$' : 'S$';
  updatePreviewReview(reviewed);
  updatePreviewConfirm(hasNext);
  previewReview.hidden = !previewReviewAction;
  // Editors the caller built for this receipt, such as an invoice line's fields.
  previewFields.replaceChildren(...(fields ? [fields] : []));
  previewFields.hidden = !fields;
  previewOverlay.classList.toggle('has-review-action', Boolean(previewReviewAction));
  if (!previewOverlay.classList.contains('active')) previewOpener = document.activeElement;
  page.inert = true;
  previewOverlay.classList.add('active');
  document.body.style.overflow = 'hidden';
  // Enter toggles review in the dialog, but activates a focused button.
  previewOverlay.focus({ preventScroll: true });

  const url = `${API_BASE}/receipt/${encodeURIComponent(key)}`;
  const isPdf = key.toLowerCase().endsWith('.pdf');

  try {
    const response = await fetch(url, { headers: authHeaders() });
    if (!response.ok) throw new Error('Failed to load');

    let blob = await response.blob();
    if (isPdf) {
      // Existing uploads may have untrusted HTTP metadata. Never navigate an
      // iframe to HTML (including a PDF/HTML polyglot served as text/html).
      if (await blob.slice(0, 5).text() !== '%PDF-') throw new Error('Invalid PDF');
      blob = new Blob([blob], { type: 'application/pdf' });
    }
    if (request !== previewRequest) return;
    const blobUrl = URL.createObjectURL(blob);

    if (isPdf) {
      previewPdf.src = blobUrl;
      previewPdf.onload = () => {
        if (request !== previewRequest) return;
        previewSpinner.classList.remove('loading');
        previewPdf.classList.add('visible');
      };
    } else {
      previewImage.src = blobUrl;
      previewImage.onload = () => {
        if (request !== previewRequest) return;
        previewSpinner.classList.remove('loading');
        previewImage.classList.add('visible');
      };
    }
  } catch (err) {
    if (request !== previewRequest) return;
    previewSpinner.classList.remove('loading');
    previewFilename.textContent = `${displayName} (failed to load)`;
    console.error('Preview failed:', err);
  }
}

export function closePreview() {
  const request = ++previewRequest;
  previewOverlay.classList.remove('active');
  previewOverlay.classList.remove('has-review-action');
  previewSpinner.classList.remove('loading');
  document.body.style.overflow = '';
  page.inert = false;
  previewOpener?.focus({ preventScroll: true });
  previewOpener = null;
  previewReviewAction = null;
  previewNavigateAction = null;
  previewAmountAction = null;
  previewReview.hidden = true;
  previewFields.replaceChildren();
  previewFields.hidden = true;
  // An outcome shown over the preview goes back to the page with the user.
  placeStatus();
  setTimeout(() => {
    if (request === previewRequest) clearPreviewMedia();
  }, 250);
}

export function initPreview() {
  previewClose.addEventListener('click', closePreview);
  previewHistoryBtn.addEventListener('click', () => {
    if (previewHistory.hidden) showHistory();
    else setHistoryOpen(false);
  });
  previewBackdrop.addEventListener('click', closePreview);
  for (const [button, direction] of [[previewPrevious, -1], [previewNext, 1]]) {
    button.addEventListener('click', (e) => {
      if (e.detail > 1 || !commitPreviewAmount()) return;
      previewNavigateAction?.(direction);
    });
  }
  previewAmountInput.addEventListener('change', commitPreviewAmount);
  previewAmountInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') previewAmountInput.value = previewAmountValue.toFixed(2);
    if (e.key === 'Escape' || commitPreviewAmount()) previewOverlay.focus({ preventScroll: true });
  });
  // Enter saves a text field (its change event fires on blur) and Escape puts
  // its saved value back; either returns the keyboard to the preview.
  previewFields.addEventListener('keydown', (e) => {
    if ((e.key !== 'Enter' && e.key !== 'Escape') || e.isComposing || !e.target.matches('input')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') e.target.value = e.target.defaultValue;
    previewOverlay.focus({ preventScroll: true });
  });
  previewReviewBtn.addEventListener('click', (e) => {
    if (!previewReviewAction || e.detail > 1 || !commitPreviewAmount()) return;
    previewReviewAction(true);
    if (!previewNavigateAction?.(1)) closePreview();
  });
  document.addEventListener('keydown', (e) => {
    if (!previewOverlay.classList.contains('active')) return;
    if (e.key === 'Escape') {
      closePreview();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key === 'Enter' && e.target.closest('button, a')) return;
    if (e.key === 'Enter' && previewReviewAction) {
      e.preventDefault();
      if (e.repeat || !commitPreviewAmount()) return;
      previewReviewAction(!previewReviewed);
      updatePreviewReview(!previewReviewed);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && previewNavigateAction) {
      e.preventDefault();
      if (commitPreviewAmount()) previewNavigateAction(e.key === 'ArrowLeft' ? -1 : 1);
    }
  });
}
