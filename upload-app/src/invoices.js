import { API_BASE, INVOICES_PATH } from './lib/constants.js';
import {
  authHeaders,
  getAuthToken,
  showPasswordPrompt,
  showStatus,
  escapeHtml,
  formatCurrencyAmount,
} from './lib/core.js';
import { receiptsData, claimsData, claimsDataBackend, claimsLoadErrorMessage } from './lib/state.js';
import {
  getLinkedClaimIds,
  getReceiptMatchDate,
  isReadyOnlyClaimId,
  getReceiptDisplayName,
  getComparableReceiptAmounts,
} from './lib/match.js';
import {
  accountExamples, buildGuessModel, guessAccountCode, learnedTaxType, lineGuessText, taxExamples,
} from './lib/account-guess.js';
import { openPreview, closePreview } from './lib/preview.js?v=20261229-preview-fields';
import { clearSelection, getClaimsBackend, loadReceipts, loadYnabTodos, setOnReadyClaimsChange } from './claims.js?v=20261229-preview-fields';

const claimsView = document.getElementById('claimsView');
const navClaims = document.getElementById('navClaims');
const navInvoices = document.getElementById('navInvoices');
const invoicesNavBadge = document.getElementById('invoicesNavBadge');
const invoicesView = document.getElementById('invoicesView');
const xeroStatusEls = document.querySelectorAll('[data-xero-status]');
const invoicesRefreshBtn = document.getElementById('invoicesRefreshBtn');
const detectGstBtn = document.getElementById('detectGstBtn');
const invoicesSectionsEl = document.getElementById('invoicesSections');
const invoicesEmpty = document.getElementById('invoicesEmpty');
const invoicesLoadingEl = document.getElementById('invoicesLoading');

const INVOICE_BUCKETS = ['gst', 'nongst', 'transport'];
const BUCKET_HEADING = {
  gst: 'GST',
  nongst: 'Non-GST',
  transport: 'Transport',
};
const BUCKET_LABEL = { gst: 'GST', nongst: 'Non-GST', transport: 'Transport' };
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const INVOICE_SECTIONS_KEY = 'claim_manager_invoice_sections';
const INVOICE_SORTS_KEY = 'claim_manager_invoice_sorts';
const INVOICE_LAST_PUSH_KEY = 'claim_manager_invoice_last_push';
const INVOICE_PUSH_HISTORY_KEY = 'claim_manager_invoice_push_history';
const INVOICE_SORT_OPTIONS = [
  { value: 'account-date', label: 'Account, then date' },
  { value: 'date-asc', label: 'Date oldest first' },
  { value: 'date-desc', label: 'Date newest first' },
  { value: 'amount-desc', label: 'Amount high to low' },
  { value: 'amount-asc', label: 'Amount low to high' },
  { value: 'description-asc', label: 'Description A-Z' },
];
const EYE_ICON = '<svg class="inv-eye-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const UNLINK_ICON = '<svg class="inv-unlink-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 17H7a5 5 0 0 1 0-10h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><path d="M8 12h8"/><path d="M4 20L20 4"/></svg>';

let invoiceLines = [];
let invoicePartyDisplay = 'source';
let invoicesActive = false;
let invoicesLoading = false;
let invoiceLoadingRequests = 0;
let invoicePushInFlight = false;
let xeroConnected = false;
let xeroAccounts = null;
let xeroTaxTypes = null;
let xeroBillLines = null;
let activeInvoiceEditCell = null;
let invoiceRenderGeneration = 0;
let pdfLibModule = null;
let activeReceiptPdfUrl = null;
const RECEIPT_PDF_PAGE_WIDTH = 800;
const RECEIPT_JPEG_QUALITY = 0.5;
const XERO_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const TRANSPORT_CODES = ['451', '452'];
const ALLOWED_TAX_TYPES = ['NRINPUT', 'INPUTY24', 'OPINPUT'];
const FALLBACK_TAX_TYPES = [
  { taxType: 'NRINPUT', name: 'Purchases from Non-GST Registered Suppliers' },
  { taxType: 'INPUTY24', name: 'Standard-Rated Purchases' },
  { taxType: 'OPINPUT', name: 'Out Of Scope Purchases' },
];
const FALLBACK_ACCOUNTS = [
  { code: '463', name: 'Computer Software' },
  { code: '320', name: 'Cost of Sales' },
  { code: '464', name: 'Computer Hardware & Accessories' },
  { code: '460', name: 'Books, Magazines, Journals' },
  { code: '451', name: 'Local Public Transport (incl Taxi)' },
  { code: '452', name: 'Overseas Transport' },
  { code: '467', name: 'Telephone & Internet' },
  { code: '420', name: 'Entertainment' },
  { code: '412', name: 'Licensing, Legal, Consulting & Accounting' },
  { code: '465', name: 'Web Hosting' },
  { code: '456', name: 'Printing' },
  { code: '400', name: 'Advertising, Marketing (excluding commissions/discounts)' },
];
const INVOICE_EMPTY_TEXT = 'No ready-to-claim items. Mark receipts ready or link them to claims first.';
const INVOICE_CLAIMS_UNAVAILABLE_TEXT = 'Claims unavailable. Refresh claims before creating Xero bills.';

function invoiceAccounts() {
  const accounts = xeroAccounts && xeroAccounts.length ? xeroAccounts : FALLBACK_ACCOUNTS;
  return [...accounts].sort((a, b) => (
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    || a.code.localeCompare(b.code, undefined, { numeric: true })
  ));
}

function invoiceTaxTypes() {
  const merged = new Map();
  FALLBACK_TAX_TYPES.forEach((tax) => merged.set(tax.taxType, tax));
  (xeroTaxTypes || []).forEach((tax) => {
    if (ALLOWED_TAX_TYPES.includes(tax.taxType)) merged.set(tax.taxType, tax);
  });
  return ALLOWED_TAX_TYPES.map((taxType) => merged.get(taxType)).filter(Boolean);
}

// Input tax code: GST shown -> standard-rated; USD with no GST -> out of scope;
// SGD with no GST -> non-GST-registered supplier.
function deriveTaxType(line) {
  if (ALLOWED_TAX_TYPES.includes(line.taxType)) return line.taxType;
  if (line.gstShown) return 'INPUTY24';
  const currency = (line.currency || 'SGD').toUpperCase();
  return currency !== 'SGD' && currency !== 'UNKNOWN' ? 'OPINPUT' : 'NRINPUT';
}

function nonGstTaxType(line) {
  const currency = (line.currency || 'SGD').toUpperCase();
  return currency !== 'SGD' && currency !== 'UNKNOWN' ? 'OPINPUT' : 'NRINPUT';
}

function lineBucket(line) {
  if (TRANSPORT_CODES.includes(line.accountCode)) return 'transport';
  return deriveTaxType(line) === 'INPUTY24' ? 'gst' : 'nongst';
}

function getLineSection(line) {
  return line.section || lineBucket(line);
}

function normaliseLineForSection(line) {
  const section = getLineSection(line);
  if (section === 'gst') {
    line.gstShown = true;
    line.taxType = 'INPUTY24';
    if (TRANSPORT_CODES.includes(line.accountCode)) line.accountCode = '463';
  } else if (section === 'transport') {
    if (!TRANSPORT_CODES.includes(line.accountCode)) line.accountCode = '451';
    line.gstShown = false;
    if (deriveTaxType(line) === 'INPUTY24') line.taxType = nonGstTaxType(line);
  } else {
    line.gstShown = false;
    if (deriveTaxType(line) === 'INPUTY24') line.taxType = nonGstTaxType(line);
    if (TRANSPORT_CODES.includes(line.accountCode)) line.accountCode = '463';
  }
}

function setLineSection(line, section) {
  line.section = section;
  normaliseLineForSection(line);
  saveInvoiceEdit(line.id, {
    section: line.section,
    gstShown: line.gstShown,
    taxType: line.taxType,
    accountCode: line.accountCode,
  });
  reaffirmLineReviewAfterEdit(line);
}

function defaultForeignCurrencyRemark(receipt) {
  const currency = (receipt.taggedCurrency || 'SGD').toUpperCase();
  if (currency === 'SGD') return '';
  const amount = Number(receipt.taggedAmount);
  if (!Number.isFinite(amount)) return '';
  return formatCurrencyAmount(currency, amount);
}

function loadSectionCollapsedState() {
  try {
    return JSON.parse(localStorage.getItem(INVOICE_SECTIONS_KEY) || '{}') || {};
  } catch (_err) {
    return {};
  }
}

function saveSectionCollapsed(bucket, collapsed) {
  const state = loadSectionCollapsedState();
  state[bucket] = collapsed;
  try {
    localStorage.setItem(INVOICE_SECTIONS_KEY, JSON.stringify(state));
  } catch (_err) {
    /* ignore */
  }
}

function loadInvoiceSortState() {
  try {
    return JSON.parse(localStorage.getItem(INVOICE_SORTS_KEY) || '{}') || {};
  } catch (_err) {
    return {};
  }
}

function invoiceSortForBucket(bucket) {
  const state = loadInvoiceSortState();
  return INVOICE_SORT_OPTIONS.some((option) => option.value === state[bucket])
    ? state[bucket]
    : 'account-date';
}

function saveInvoiceSort(bucket, sort) {
  const state = loadInvoiceSortState();
  state[bucket] = sort;
  try {
    localStorage.setItem(INVOICE_SORTS_KEY, JSON.stringify(state));
  } catch (_err) {
    /* ignore */
  }
}

function setInvoicesLoading(loading) {
  invoicesLoading = loading;
  updateInvoicesVisibility();
}

function updateInvoicesVisibility() {
  // Keep rendered sections on screen (dimmed) while refreshing; the loading
  // box only replaces the content when there is nothing to show yet.
  const hasRenderedSections = Boolean(invoicesSectionsEl?.querySelector('.invoice-section'));
  const showLoadingBox = invoicesLoading && !hasRenderedSections;
  if (invoicesLoadingEl) invoicesLoadingEl.hidden = !showLoadingBox;
  if (invoicesSectionsEl) {
    invoicesSectionsEl.hidden = showLoadingBox;
    // Match the busy pointer lock for keyboard users too. Recovery must finish
    // before accepting edits on lines whose previous save failed.
    invoicesSectionsEl.inert = invoicesLoading;
    if (invoicesLoading && hasRenderedSections) invoicesSectionsEl.setAttribute('aria-busy', 'true');
    else invoicesSectionsEl.removeAttribute('aria-busy');
  }
  if (invoicesEmpty) invoicesEmpty.hidden = invoicesLoading || invoiceLines.length > 0;
}

// Build the editable model from the currently loaded ready-to-claim data:
// receipts with a non-empty linkedClaimIds, joined to their YNAB claim.
// --- Persisted manual edits (survive refresh / tab toggle / reload) ---------
const INVOICE_EDITS_KEY = 'claim_manager_invoice_edits';
const sharedInvoiceEdits = new Map();
const pendingInvoiceEdits = new Map();
const failedInvoiceEdits = new Map();
let invoiceSyncPromise = null;
let activeInvoiceWrite = null;

function sharedLineKey(line) {
  return `${line.claimsBackend}::${line.invoiceClaimId}`;
}

function queueInvoiceEdit(line, patch) {
  const pending = pendingInvoiceEdits.get(line.id);
  pendingInvoiceEdits.set(line.id, {
    line,
    patch: { ...pending?.patch, ...patch },
    revision: pending ? pending.revision : sharedInvoiceEdits.get(line.receiptKey)?.revision ?? null,
  });
  if (!invoiceSyncPromise) {
    // Coalesce synchronous section/tax/account/review updates into one write.
    invoiceSyncPromise = Promise.resolve().then(syncInvoiceEdits).finally(() => { invoiceSyncPromise = null; });
  }
}

async function syncInvoiceEdits() {
  let conflict = false;
  while (pendingInvoiceEdits.size || conflict) {
    if (!pendingInvoiceEdits.size) {
      // Rebuilding can queue review invalidations or legacy imports. Drain
      // those too before the promise awaited by Refresh/Push settles.
      conflict = false;
      if (invoicesActive) closePreview();
      closeActiveInvoiceEdit({ commit: false });
      buildInvoiceLines();
      renderInvoiceEditor();
      continue;
    }
    const [id, { line, patch, revision }] = pendingInvoiceEdits.entries().next().value;
    pendingInvoiceEdits.delete(id);
    if (failedInvoiceEdits.has(id)) continue;
    activeInvoiceWrite = { id, patch };
    try {
      const response = await fetch(`${API_BASE}/receipt/${encodeURIComponent(line.receiptKey)}/invoice-edits`, {
        method: 'PATCH',
        keepalive: true,
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: line.claimsBackend, claimId: line.invoiceClaimId, revision, patch }),
      });
      const data = await response.json();
      if (response.ok || response.status === 409) {
        const shared = { revision: data.revision, lines: data.lines, xero: data.xero };
        sharedInvoiceEdits.set(line.receiptKey, shared);
        const receipt = receiptsData.find(item => item.key === line.receiptKey);
        if (receipt) receipt.invoiceEdits = shared;
      }
      if (response.status === 409) conflict = true;
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      // Only our own successful writes advance queued siblings. Never rebase
      // them onto a version learned from a conflict with another writer.
      pendingInvoiceEdits.forEach(pending => {
        if (pending.line.receiptKey === line.receiptKey && pending.revision === revision) pending.revision = data.revision;
      });
    } catch (error) {
      failedInvoiceEdits.set(id, line.receiptKey);
      showStatus('error', `Invoice edits not shared: ${error.message}. Local backup kept. Refresh, then reapply your edit if needed.`);
    } finally {
      activeInvoiceWrite = null;
    }
  }
}

function loadInvoiceEdits() {
  try {
    return JSON.parse(localStorage.getItem(INVOICE_EDITS_KEY) || '{}') || {};
  } catch (_err) {
    return {};
  }
}

function writeInvoiceEdits(store) {
  try {
    localStorage.setItem(INVOICE_EDITS_KEY, JSON.stringify(store));
  } catch (_err) {
    /* ignore storage quota / availability errors */
  }
}

function saveInvoiceEdit(lineId, patch) {
  const store = loadInvoiceEdits();
  const line = invoiceLines.find((item) => item.id === lineId);
  store[lineId] = {
    ...(store[lineId] || {}),
    ...(line?.claimsBackend ? { claimsBackend: line.claimsBackend } : {}),
    ...patch,
  };
  writeInvoiceEdits(store);
  if (line) queueInvoiceEdit(line, patch);
}

function saveLastPushResult(data, warnings, payload) {
  try {
    const previous = loadLastPushResult();
    if (previous?.data?.invoiceID !== data.invoiceID && previous?.payload) {
      rememberPushedInvoice(previous.data, previous.payload);
    }
    localStorage.setItem(INVOICE_LAST_PUSH_KEY, JSON.stringify({
      data,
      warnings,
      payload,
      savedAt: new Date().toISOString(),
    }));
    rememberPushedInvoice(data, payload);
  } catch (_err) {
    /* ignore storage quota / availability errors */
  }
}

function loadLastPushResult() {
  try {
    return JSON.parse(localStorage.getItem(INVOICE_LAST_PUSH_KEY) || 'null');
  } catch (_err) {
    return null;
  }
}

function clearLastPushResult() {
  try {
    localStorage.removeItem(INVOICE_LAST_PUSH_KEY);
  } catch (_err) {
    /* ignore storage quota / availability errors */
  }
}

function loadPushHistory() {
  try {
    return JSON.parse(localStorage.getItem(INVOICE_PUSH_HISTORY_KEY) || '{}') || {};
  } catch (_err) {
    return {};
  }
}

function legacyLineItemKey(item) {
  return `${item.receiptKey || ''}::${item.ynabClaimId || ''}`;
}

function pushHistoryEntryForItem(item) {
  const byLine = loadPushHistory().byLine || {};
  const current = byLine[lineItemKey(item)];
  if (current) return current;
  const backend = item?.claimsBackend === 'howmuch' ? 'howmuch' : 'ynab';
  return backend === 'ynab' ? byLine[legacyLineItemKey(item)] : undefined;
}

function writePushHistory(history) {
  try {
    localStorage.setItem(INVOICE_PUSH_HISTORY_KEY, JSON.stringify(history));
  } catch (_err) {
    /* ignore storage quota / availability errors */
  }
}

function rememberPushedInvoice(data, payload) {
  if (!data?.invoiceID || !payload?.lineItems?.length) return;
  const history = loadPushHistory();
  const byLine = history.byLine || {};
  const savedAt = new Date().toISOString();
  payload.lineItems.forEach((item) => {
    byLine[lineItemKey(item)] = {
      invoiceID: data.invoiceID,
      invoiceNumber: data.invoiceNumber || '',
      claimsBackend: item.claimsBackend || payload.backend || '',
      bucket: payload.bucket || '',
      reference: payload.reference || '',
      savedAt,
    };
  });
  const bills = history.bills || [];
  if (!bills.some(bill => bill.invoiceID === data.invoiceID)) {
    bills.push({
      invoiceID: data.invoiceID,
      invoiceNumber: data.invoiceNumber || '',
      bucket: payload.bucket,
      reference: payload.reference || '',
      lineCount: payload.lineItems.length,
      total: payload.lineItems.reduce((sum, item) => sum + Number(item.amount), 0),
      needsAttachmentReview: data.allAttached === false,
      savedAt,
    });
  }
  writePushHistory({ ...history, byLine, bills });
}

function renderPushHistory() {
  const container = document.getElementById('invoicePushHistory');
  if (!container) return;
  const activeID = invoiceLines.length && !claimsLoadErrorMessage ? loadLastPushResult()?.data?.invoiceID : null;
  const bills = (loadPushHistory().bills || []).filter(bill => bill.invoiceID !== activeID);
  container.hidden = bills.length === 0;
  container.innerHTML = bills.length ? `
    <details class="invoice-push-result">
      <summary>Previous drafts (${bills.length})</summary>
      <p>Saved in this browser. Starting a new draft never resends these lines or marks them claimed.</p>
      <ul class="attach-list">${[...bills].reverse().map(bill => `
        <li><a href="https://go.xero.com/AccountsPayable/Edit.aspx?InvoiceID=${encodeURIComponent(bill.invoiceID)}" target="_blank" rel="noopener noreferrer">${escapeHtml(bill.invoiceNumber || bill.invoiceID)}</a>
          · ${escapeHtml(bill.reference || BUCKET_LABEL[bill.bucket] || '')}
          · ${Number(bill.lineCount)} line${Number(bill.lineCount) === 1 ? '' : 's'} · S$${Number(bill.total).toFixed(2)}${bill.needsAttachmentReview ? ' · Check attachments in Xero' : ''}</li>`).join('')}</ul>
    </details>` : '';
}

function rememberedInvoiceIDForItem(item) {
  const claimId = item.ynabClaimId || `receipt-ready:${item.receiptKey}`;
  const state = sharedInvoiceEdits.get(item.receiptKey)?.xero?.[`${item.claimsBackend}::${claimId}`];
  if (state?.invoiceID) return state.invoiceID;
  // Legacy receipt-wide xeroPending* stamps are not proof a bill exists.
  const entry = pushHistoryEntryForItem(item);
  return typeof entry?.invoiceID === 'string' ? entry.invoiceID : '';
}

function rememberedClaimsBackendForItem(item) {
  if (item?.claimsBackend === 'howmuch' || item?.claimsBackend === 'ynab') return item.claimsBackend;
  const backend = pushHistoryEntryForItem(item)?.claimsBackend;
  return backend === 'ynab' ? 'ynab' : backend === 'howmuch' ? 'howmuch' : getClaimsBackend();
}

function lineReviewSnapshot(line) {
  return {
    amount: Number(line.amount || 0).toFixed(2),
    date: line.date || '',
    description: line.description || '',
    accountCode: line.accountCode || '',
    taxType: deriveTaxType(line),
    remark: line.remark || '',
    section: getLineSection(line),
  };
}

function lineSourceSnapshot(line) {
  return {
    amount: Number(line.amount || 0).toFixed(2),
    date: line.date || '',
    description: line.description || '',
    sourceAccount: line.sourceAccount,
  };
}

function sourceSnapshotsMatch(current, saved) {
  if (!saved) return false;
  return current.amount === saved.amount
    && current.date === saved.date
    && current.description === saved.description
    && (!Object.hasOwn(saved, 'sourceAccount') || current.sourceAccount === saved.sourceAccount);
}

function snapshotsMatch(a, b) {
  return JSON.stringify(a || null) === JSON.stringify(b || null);
}

// Re-apply saved manual edits onto freshly-built lines. Keep edits for lines
// outside the current backend/load snapshot so asynchronous refreshes cannot
// discard review state from another ledger.
function applySavedInvoiceEdits(lines) {
  // Local entries remain a recovery backup, not a cache of shared state.
  const local = loadInvoiceEdits();
  const store = {};
  lines.forEach((line) => {
    const legacyId = legacyLineItemKey(line);
    const legacySaved = line.claimsBackend === 'ynab' ? local[legacyId] : undefined;
    const shared = sharedInvoiceEdits.get(line.receiptKey)?.lines[sharedLineKey(line)];
    const pending = pendingInvoiceEdits.get(line.id)?.patch;
    const active = activeInvoiceWrite?.id === line.id ? activeInvoiceWrite.patch : undefined;
    const base = shared ?? local[line.id] ?? legacySaved;
    store[line.id] = base || pending || active ? { ...base, ...active, ...pending } : undefined;
    const saved = store[line.id];
    const sourceSnapshot = lineSourceSnapshot(line);
    line.sourceSnapshot = sourceSnapshot;
    if (saved) {
      const { claimsBackend: _savedBackend, ...savedEdits } = saved;
      Object.assign(line, savedEdits);
    }
    if (saved && line.claimsBackend) store[line.id].claimsBackend = line.claimsBackend;
    const before = JSON.stringify({
      section: line.section,
      gstShown: line.gstShown,
      taxType: line.taxType,
      accountCode: line.accountCode,
    });
    normaliseLineForSection(line);
    const after = JSON.stringify({
      section: line.section,
      gstShown: line.gstShown,
      taxType: line.taxType,
      accountCode: line.accountCode,
    });
    if (saved && before !== after) {
      store[line.id] = {
        ...saved,
        section: line.section,
        gstShown: line.gstShown,
        taxType: line.taxType,
        accountCode: line.accountCode,
      };
    }
    if (!saved || line.reviewed !== true) return;

    const effectiveSnapshot = lineReviewSnapshot(line);
    const missingReviewSnapshot = !saved.reviewedSnapshot || !saved.reviewedSourceSnapshot;
    const sourceChanged = !sourceSnapshotsMatch(sourceSnapshot, saved.reviewedSourceSnapshot);
    const effectiveChanged = !snapshotsMatch(effectiveSnapshot, saved.reviewedSnapshot);
    if (missingReviewSnapshot || sourceChanged || effectiveChanged) {
      store[line.id] = {
        ...saved,
        reviewed: false,
        reviewedSnapshot: null,
        reviewedSourceSnapshot: null,
        reviewInvalidated: true,
      };
      Object.assign(line, store[line.id]);
    } else if (!Object.hasOwn(saved.reviewedSourceSnapshot, 'sourceAccount')) {
      // Preserve valid pre-source-display reviews and baseline the account once,
      // so later source changes invalidate them without losing existing work.
      const reviewedSourceSnapshot = {
        ...store[line.id].reviewedSourceSnapshot,
        sourceAccount: sourceSnapshot.sourceAccount,
      };
      store[line.id].reviewedSourceSnapshot = reviewedSourceSnapshot;
      line.reviewedSourceSnapshot = reviewedSourceSnapshot;
    }
  });
  lines.forEach(line => {
    const shared = sharedInvoiceEdits.get(line.receiptKey)?.lines[sharedLineKey(line)];
    if (!store[line.id] || failedInvoiceEdits.has(line.id)
      || pendingInvoiceEdits.has(line.id) || activeInvoiceWrite?.id === line.id) return;
    const { claimsBackend: _backend, ...patch } = store[line.id];
    if (shared === undefined) {
      queueInvoiceEdit(line, patch);
    } else {
      // Persist invalidation/baselining too, so a review cannot resurrect when
      // upstream data later reverts or another browser loads an older snapshot.
      const reviewPatch = Object.fromEntries(
        ['reviewed', 'reviewedSnapshot', 'reviewedSourceSnapshot', 'reviewInvalidated']
          .filter(field => !snapshotsMatch(patch[field], shared[field]))
          .map(field => [field, patch[field]]),
      );
      if (Object.keys(reviewPatch).length) queueInvoiceEdit(line, reviewPatch);
    }
  });
}

// Same rule as scripts/check-claims.ts: HowMuch's "to confirm" flag when the
// backend sends it; otherwise an estimate note on the memo of a charge the
// bank hasn't reconciled. A receipt-only foreign line carries our own FX
// approximation.
const FX_ESTIMATE_NOTE_RE = /TODO adjust|SGD est\.|\best\.? from\b/i;

function isFxEstimate(claim, currency) {
  if (!claim) return currency !== 'SGD';
  if (typeof claim.needsConfirmation === 'boolean') return claim.needsConfirmation;
  return claim.cleared !== 'reconciled' && FX_ESTIMATE_NOTE_RE.test(claim.description || '');
}

function invoiceAmountText(line, amount = line.amount) {
  return `${line.fxEstimate ? '≈ ' : ''}S$${Number(amount).toFixed(2)}`;
}

function buildInvoiceLines() {
  if (claimsLoadErrorMessage || claimsDataBackend !== getClaimsBackend()) {
    invoiceLines = [];
    updateInvoicesNavBadge();
    return;
  }

  const claimsById = new Map(claimsData.map((claim) => [claim.id, claim]));
  const accountModel = buildGuessModel(accountExamples(receiptsData, xeroBillLines || []));
  const taxModel = buildGuessModel(taxExamples(receiptsData, xeroBillLines || []));
  const lines = [];

  receiptsData.forEach((receipt) => {
    if (receipt.xeroInvoiceId) return; // already billed
    getLinkedClaimIds(receipt).forEach((claimId) => {
      const claim = claimsById.get(claimId) || null;
      const isReadyOnly = isReadyOnlyClaimId(claimId);
      const linkedBackend = receipt.linkedClaimsBackend || 'ynab';
      if (!isReadyOnly && linkedBackend !== claimsDataBackend) return;
      if (!claim && !isReadyOnly) return;
      const matchDate = getReceiptMatchDate(receipt).date;
      const date = (claim && claim.date) || (matchDate ? matchDate.toISOString().slice(0, 10) : '');
      const payee = (claim && claim.payee) || receipt.taggedVendor || 'Unknown payee';
      const description = (claim && claim.description) || receipt.taggedPurpose || getReceiptDisplayName(receipt);
      const currency = (receipt.taggedCurrency || 'SGD').toUpperCase();

      // SGD is the source of truth: prefer the YNAB claim amount, else the
      // receipt's SGD approximation, else the tagged amount.
      let amount = NaN;
      if (claim && Number.isFinite(Number(claim.amount))) {
        amount = Number(claim.amount);
      } else {
        const comparables = getComparableReceiptAmounts(receipt);
        const pref = comparables.find((c) => c.kind === 'fx-plus')
          || comparables.find((c) => c.kind === 'fx')
          || comparables[0];
        if (pref) amount = pref.value;
      }

      const claimsBackend = linkedBackend === 'howmuch' ? 'howmuch' : 'ynab';
      const guessText = lineGuessText({ vendor: receipt.taggedVendor, payee, description, purpose: receipt.taggedPurpose });
      const receiptShowsGst = receipt.taggedGstShown === true;
      const taxType = learnedTaxType(taxModel, guessText, { currency, receiptShowsGst })
        || deriveTaxType({ gstShown: receiptShowsGst, currency });
      lines.push({
        id: `${claimsBackend}::${receipt.key}::${claimId}`,
        receiptKey: receipt.key,
        invoiceClaimId: claimId,
        receiptName: getReceiptDisplayName(receipt),
        ynabClaimId: isReadyOnly ? null : claimId,
        claimSource: claim?.source || null,
        claimDescription: claim?.description || null,
        claimsBackend,
        sourceUrl: claimsBackend === 'howmuch' ? (claim?.sourceUrl || '') : '',
        xeroPendingInvoiceId: receipt.xeroPendingInvoiceId || '',
        xeroPendingInvoiceNumber: receipt.xeroPendingInvoiceNumber || '',
        // Default excluded when there's no usable amount yet, so we never push $0.00.
        include: Number.isFinite(amount) && amount > 0,
        date,
        payee,
        sourceAccount: claim ? (claim.accountName || 'Unknown account') : 'Receipt only',
        description,
        currency,
        fxEstimate: isFxEstimate(claim, currency),
        amount: Number.isFinite(amount) ? Number(amount) : 0,
        accountCode: guessAccountCode(guessText, accountModel, currency),
        gstShown: taxType === 'INPUTY24',
        taxType,
        remark: defaultForeignCurrencyRemark(receipt),
      });
      lines[lines.length - 1].sourceSnapshot = lineReviewSnapshot(lines[lines.length - 1]);
    });
  });

  lines.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  applySavedInvoiceEdits(lines);
  invoiceLines = lines.filter(line => !sharedInvoiceEdits.get(line.receiptKey)?.xero?.[sharedLineKey(line)]?.claimedAt);
  updateInvoicesNavBadge();
}

export function renderInvoiceClaimLoadError() {
  invoiceLines = [];
  updateInvoicesNavBadge();
  if (invoicesSectionsEl) invoicesSectionsEl.innerHTML = '';
  if (invoicesEmpty) invoicesEmpty.textContent = INVOICE_CLAIMS_UNAVAILABLE_TEXT;
  if (invoiceLoadingRequests === 0) setInvoicesLoading(false);
  else updateInvoicesVisibility();
}

function accountLabel(code, accounts) {
  const match = accounts.find((a) => a.code === code);
  return match ? `${match.name} - ${match.code}` : code;
}

function taxTypeLabel(taxType, taxTypes = invoiceTaxTypes()) {
  const match = taxTypes.find((t) => t.taxType === taxType);
  return match ? `${match.taxType} - ${match.name}` : taxType;
}

// Short names for the table cell; the full Xero name stays in the tooltip and
// the dropdown.
const TAX_TYPE_SHORT_NAME = {
  INPUTY24: 'Standard-rated',
  NRINPUT: 'Non-GST supplier',
  OPINPUT: 'Out of scope',
};

function taxTypeCellHtml(taxType, taxTypes = invoiceTaxTypes()) {
  const short = TAX_TYPE_SHORT_NAME[taxType] || '';
  const full = taxTypeLabel(taxType, taxTypes);
  return `<span class="inv-cell-text" title="${escapeHtml(full)}"><span class="inv-tax-code">${escapeHtml(taxType)}</span>${short ? `<span class="inv-tax-name">${escapeHtml(short)}</span>` : ''}</span>`;
}

function isLineReviewed(line) {
  return line.reviewed === true;
}

function bucketReviewState(bucket) {
  const pushable = pushableBucketLines(bucket).filter(line => !rememberedInvoiceIDForItem(line));
  const reviewedCount = pushable.filter(isLineReviewed).length;
  return {
    pushable,
    reviewedCount,
  };
}

function invoicePushNote(bucket) {
  const { pushable, reviewedCount } = bucketReviewState(bucket);
  if (pushable.length === 0) return 'Check the draft in Xero before marking reviewed lines as claimed.';
  if (!reviewedCount) return 'Select Review on a line to include it in a draft.';
  const total = pushable.filter(isLineReviewed).reduce((sum, line) => sum + Number(line.amount), 0);
  return `Draft total: S$${total.toFixed(2)}. ${reviewedCount < pushable.length ? 'Unreviewed lines stay here for later.' : 'All remaining lines included.'}`;
}

function invoicePushLabel(reviewedCount) {
  return invoicePushInFlight ? 'Pushing…' : `Push reviewed to Xero draft (${reviewedCount})`;
}

function bindClaimButton(button, scope, getCount, onClick) {
  button._updateCount = () => {
    if (button.ariaBusy === 'true') return;
    const count = getCount();
    button.disabled = count === 0;
    button.textContent = `Mark claimed · ${scope} (${count})`;
  };
  button._updateCount();
  button.addEventListener('click', onClick);
}

function invoiceSectionMeta(bucket, lines, total) {
  const { pushable, reviewedCount } = bucketReviewState(bucket);
  const pushedCount = lines.filter(line => rememberedInvoiceIDForItem(line)).length;
  const amount = `S$${total.toFixed(2)}`;
  const summary = `${lines.length} item${lines.length === 1 ? '' : 's'} · ${amount}`;
  if (pushedCount) return `${summary} · ${pushedCount} pushed${pushable.length ? ` · ${reviewedCount}/${pushable.length} remaining reviewed` : ''}`;
  if (pushable.length === 0) return summary;
  if (pushable.length === lines.length) {
    return `${pushable.length} bill line${pushable.length === 1 ? '' : 's'} · ${amount} · ${reviewedCount}/${pushable.length} reviewed`;
  }
  return `${lines.length} items · ${pushable.length} eligible · ${amount} · ${reviewedCount}/${pushable.length} reviewed`;
}

function invoicePeriodLabel(lines) {
  const dates = lines
    .map((line) => String(line?.date || ''))
    .filter((date) => /^\d{4}-\d{2}/.test(date))
    .sort();
  if (!dates.length) return '';
  const start = dates[0];
  const end = dates[dates.length - 1];
  const monthName = (iso) => MONTH_SHORT[Number(iso.slice(5, 7)) - 1] || iso.slice(5, 7);
  const startYear = start.slice(0, 4);
  const endYear = end.slice(0, 4);
  if (startYear === endYear && start.slice(5, 7) === end.slice(5, 7)) {
    return `${monthName(start)}-${monthName(end)} ${startYear}`;
  }
  if (startYear === endYear) return `${monthName(start)}-${monthName(end)} ${startYear}`;
  return `${monthName(start)} ${startYear}-${monthName(end)} ${endYear}`;
}

function defaultDraftReference(bucket, lines = []) {
  const period = invoicePeriodLabel(lines);
  const label = BUCKET_LABEL[bucket];
  return period ? `${label} - YJ ${period}` : label;
}

function invoiceSectionStatusHtml() {
  return 'Payee <strong>Soon Yin Jie</strong> · amounts are tax-inclusive SGD';
}

function hasLeftoverDraftStamp(line) {
  return Boolean(line?.xeroPendingInvoiceId || line?.xeroPendingInvoiceNumber);
}

function leftoverDraftStampKeys(lines) {
  return [...new Set(lines.filter(hasLeftoverDraftStamp).map((line) => line.receiptKey).filter(Boolean))];
}

function setLineReviewed(line, reviewed, btn) {
  line.reviewed = reviewed;
  line.reviewInvalidated = false;
  saveInvoiceEdit(line.id, {
    reviewed,
    reviewedSnapshot: reviewed ? lineReviewSnapshot(line) : null,
    reviewedSourceSnapshot: reviewed ? (line.sourceSnapshot || lineReviewSnapshot(line)) : null,
    reviewInvalidated: false,
  });
  if (btn) {
    btn.classList.toggle('is-reviewed', reviewed);
    btn.setAttribute('aria-pressed', reviewed ? 'true' : 'false');
    btn.setAttribute(
      'aria-label',
      reviewed ? 'Marked reviewed — tap to unmark' : 'Mark line as reviewed after checking receipt',
    );
    const reviewLabel = btn.querySelector('.icon-btn-label');
    if (reviewLabel) reviewLabel.textContent = reviewed ? 'Reviewed' : 'Review';
  }
  const row = btn?.closest('tr[data-id]');
  if (row) {
    row.classList.toggle('inv-row-reviewed', reviewed);
    if (reviewed) {
      row.classList.remove('inv-row-stale');
      const note = row.nextElementSibling;
      if (note?.classList.contains('inv-row-note')) note.remove();
    }
  }
  updateSectionHeaders();
}

// The user just changed this line by hand, so it is still reviewed: refresh the
// stored snapshot so the reload-time "data changed underneath you" check keeps
// matching. Only source data changing on its own should untick a line.
function reaffirmLineReviewAfterEdit(line, contextEl) {
  if (!isLineReviewed(line)) return;
  const tr = contextEl?.closest?.('tr[data-id]');
  const btn = tr?.querySelector('.inv-review-btn');
  setLineReviewed(line, true, btn);
}

function renderInvoiceStaleNoteRow() {
  return `
    <tr class="inv-row-note">
      <td colspan="8">
        <span class="inv-review-stale">Receipt or claim data changed since this line was reviewed — check it and tick again.</span>
      </td>
    </tr>`;
}

function invoiceMemoHtml(line) {
  return escapeHtml(line.description || '—');
}

function invoiceRemarkHtml(line) {
  return `<span class="inv-detail-label">Remark:</span> ${escapeHtml(line.remark || '—')}`;
}

function invoiceMemoRemarkHtml(line) {
  return `
    <div class="inv-description-stack">
      <div class="inv-cell-editable inv-description-memo" data-field="description" data-label="Memo" title="Double-click memo to edit">${invoiceMemoHtml(line)}</div>
      <div class="inv-cell-editable inv-description-remark" data-field="remark" data-label="Remark" title="Double-click remark to edit">${invoiceRemarkHtml(line)}</div>
    </div>`;
}

function invoiceSourceLabel(line) {
  if (!line.ynabClaimId) return 'Receipt only';
  return line.claimsBackend === 'howmuch' ? 'HowMuch' : 'YNAB';
}

function invoiceSourceHtml(line) {
  const label = invoiceSourceLabel(line);
  if (!line.sourceUrl) return `<span class="inv-source-label">${label}</span>`;
  return `<a class="inv-source-label inv-source-link" href="${escapeHtml(line.sourceUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${label} transaction">${label}</a>`;
}

function renderInvoiceLineRow(line, accounts) {
  const section = getLineSection(line);
  const reviewed = isLineReviewed(line);
  const invalidated = line.reviewInvalidated === true;
  const invoiceID = rememberedInvoiceIDForItem(line);
  const partyLabel = invoicePartyDisplay === 'source' ? 'Source' : 'Destination';
  const party = invoicePartyDisplay === 'source' ? line.sourceAccount : line.payee;
  return `
    <tr data-id="${escapeHtml(line.id)}" class="${reviewed ? 'inv-row-reviewed' : ''}${invalidated ? ' inv-row-stale' : ''}${line.fxEstimate ? ' inv-row-fx' : ''}">
      <td class="col-actions" data-label="Actions">
        <div class="inv-action-stack">
          <div class="inv-row-actions">
            <button type="button" class="inv-preview-btn" title="Preview receipt" aria-label="Preview receipt">${EYE_ICON}<span class="icon-btn-label">Preview</span></button>
            <button type="button" class="inv-review-btn${reviewed ? ' is-reviewed' : ''}"
                aria-pressed="${reviewed ? 'true' : 'false'}"
                aria-label="${reviewed ? 'Marked reviewed — tap to unmark' : 'Mark line as reviewed after checking receipt'}">
              <span class="inv-review-check" aria-hidden="true">✓</span>
              <span class="icon-btn-label">${reviewed ? 'Reviewed' : 'Review'}</span>
            </button>
            <button type="button" class="inv-unlink-btn" title="Unlink from invoice list" aria-label="Unlink from invoice list">${UNLINK_ICON}<span class="icon-btn-label">Unlink</span></button>
          </div>
          ${invoiceSourceHtml(line)}
          ${invoiceID ? `<a class="inv-source-link" href="https://go.xero.com/AccountsPayable/Edit.aspx?InvoiceID=${encodeURIComponent(invoiceID)}" target="_blank" rel="noopener noreferrer">Draft pushed</a>` : ''}
        </div>
      </td>
      <td class="inv-cell-editable inv-cell-date" data-label="Date" data-field="date" data-input="text" title="Edit date"><span class="inv-cell-text">${escapeHtml(line.date || '—')}</span></td>
      <td class="inv-cell-payee" data-label="${partyLabel}"><span class="inv-description-payee">${escapeHtml(party)}</span></td>
      <td class="inv-cell-memo" data-label="Memo">${invoiceMemoRemarkHtml(line)}</td>
      <td class="inv-cell-editable inv-cell-account" data-label="Account" data-field="accountCode" data-input="select" title="Choose account"><span class="inv-cell-text">${escapeHtml(accountLabel(line.accountCode, accounts))}</span></td>
      <td class="inv-cell-editable inv-cell-type" data-label="Type" data-field="section" data-input="type" title="Choose bill type"><span class="inv-cell-text">${escapeHtml(BUCKET_LABEL[section])}</span></td>
      <td class="inv-cell-editable inv-cell-tax" data-label="Tax" data-field="taxType" data-input="select" title="Choose tax code">${taxTypeCellHtml(deriveTaxType(line))}</td>
      <td class="num inv-cell-editable inv-cell-amount" data-label="Amount" data-field="amount" data-input="text" title="${line.fxEstimate ? 'Estimated from a foreign currency — confirm the posted SGD amount. ' : ''}Edit amount"><span class="inv-cell-text">${invoiceAmountText(line)}</span></td>
    </tr>${invalidated ? renderInvoiceStaleNoteRow() : ''}`;
}

function renderInvoiceSortOptions(bucket) {
  const selected = invoiceSortForBucket(bucket);
  return INVOICE_SORT_OPTIONS
    .map((option) => `<option value="${escapeHtml(option.value)}" ${option.value === selected ? 'selected' : ''}>${escapeHtml(option.label)}</option>`)
    .join('');
}

function renderInvoiceSection(bucket, lines, accounts) {
  const total = lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const collapsed = Boolean(loadSectionCollapsedState()[bucket]);
  const rowsHtml = lines.map((line) => renderInvoiceLineRow(line, accounts)).join('');
  const { reviewedCount } = bucketReviewState(bucket);
  const noteClass = !reviewedCount ? 'invoice-doc-note invoice-doc-note-warn' : 'invoice-doc-note';
  const stampKeys = leftoverDraftStampKeys(lines);
  const stampBtn = stampKeys.length
    ? `<button type="button" class="btn-secondary invoice-clear-stamps-btn" data-bucket="${bucket}">Clear stale draft stamps</button>`
    : '';
  const pushActions = pushableBucketLines(bucket).length > 0
    ? `<button type="button" class="btn-primary invoice-push-btn" data-bucket="${bucket}" ${reviewedCount && !invoicePushInFlight ? '' : 'disabled'}>${invoicePushLabel(reviewedCount)}</button>
          <button type="button" class="btn-secondary invoice-download-btn" data-bucket="${bucket}">Download ${BUCKET_LABEL[bucket]} receipts PDF</button>
          <button type="button" class="btn-secondary invoice-claim-checked-btn" data-bucket="${bucket}" title="Only reviewed lines already pushed to Xero" disabled></button>
          <span class="${noteClass}">${escapeHtml(invoicePushNote(bucket))}</span>`
    : '';
  const actionsHtml = (pushActions || stampBtn)
    ? `<div class="invoice-doc-actions">
          ${pushActions}
          ${stampBtn}
        </div>`
    : '';
  return `
    <details class="invoice-section invoice-section-${bucket}" data-bucket="${bucket}" ${collapsed ? '' : 'open'}>
      <summary class="invoice-section-header">
        <span class="invoice-section-title">${BUCKET_HEADING[bucket]}</span>
        <span class="invoice-section-meta" aria-live="polite">${invoiceSectionMeta(bucket, lines, total)}</span>
      </summary>
      <div class="invoice-section-body">
        <p class="invoice-doc-sub">${invoiceSectionStatusHtml()}</p>
        <div class="invoice-section-tools">
          <label class="invoice-sort-label">
            <span>Show</span>
            <select class="invoice-party-select">
              <option value="source" ${invoicePartyDisplay === 'source' ? 'selected' : ''}>Source</option>
              <option value="destination" ${invoicePartyDisplay === 'destination' ? 'selected' : ''}>Destination</option>
            </select>
          </label>
          <label class="invoice-sort-label">
            <span>Sort</span>
            <select class="invoice-sort-select" data-sort-bucket="${bucket}">
              ${renderInvoiceSortOptions(bucket)}
            </select>
          </label>
        </div>
        <div class="invoice-section-table-wrap">
          <table class="invoice-doc-table">
            <thead>
              <tr>
                <th class="col-actions">Actions</th>
                <th class="col-date">Date</th>
                <th class="col-payee">${invoicePartyDisplay === 'source' ? 'Source' : 'Destination'}</th>
                <th class="col-memo">Memo <span class="inv-edit-hint">Double-click to edit</span></th>
                <th class="col-account">Account</th>
                <th class="col-type">Type</th>
                <th class="col-tax">Tax</th>
                <th class="col-amount num">Amount</th>
              </tr>
            </thead>
            <tbody>${rowsHtml || `<tr><td colspan="8" class="empty-state">No ${BUCKET_LABEL[bucket]} items yet.</td></tr>`}</tbody>
            <tfoot>
              <tr>
                <td></td>
                <td colspan="6" class="num"><strong>Total</strong></td>
                <td class="num"><strong>S$${total.toFixed(2)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="invoice-section-status" role="status" aria-live="polite"></div>
        ${actionsHtml}
      </div>
    </details>`;
}

function closeActiveInvoiceEdit({ commit = false } = {}) {
  if (!activeInvoiceEditCell) return;
  if (commit && activeInvoiceEditCell._commitEdit) {
    activeInvoiceEditCell._commitEdit();
  } else if (activeInvoiceEditCell._cancelEdit) {
    activeInvoiceEditCell._cancelEdit();
  }
}

function commitActiveInvoiceEdit() {
  closeActiveInvoiceEdit({ commit: true });
}

function attachTextEditCell(cell, line, field, {
  inputType = 'text', inputAttrs = '', format, displayHtml, editOnDoubleClick = false,
}) {
  const renderDisplay = () => {
    if (cell.contains(document.activeElement)) cell.focus({ preventScroll: true });
    cell.classList.remove('is-editing');
    if (displayHtml) {
      cell.innerHTML = displayHtml(line);
      cell.onclick = editOnDoubleClick ? null : () => startEdit();
      cell.ondblclick = editOnDoubleClick ? () => startEdit() : null;
      return;
    }
    const value = format ? format(line[field]) : (line[field] ?? '');
    const text = String(value ?? '').trim();
    // An empty value still needs something to tap on.
    cell.innerHTML = `<span class="inv-cell-text">${escapeHtml(text || '—')}</span>`;
    cell.onclick = () => startEdit();
  };

  const startEdit = () => {
    if (cell.classList.contains('is-editing')) return;
    closeActiveInvoiceEdit({ commit: true });
    activeInvoiceEditCell = cell;
    cell.classList.add('is-editing');
    const original = line[field];
    const editValue = inputType === 'number' ? Number(original).toFixed(2) : (original ?? '');
    const label = escapeHtml(cell.dataset.label);
    const desktopText = inputType === 'text' && window.matchMedia('(min-width: 701px)').matches;
    // Keep wrapped text in the layout under the desktop editor so a long row
    // doesn't collapse as soon as it gets focus.
    if (!desktopText) cell.replaceChildren();
    cell.insertAdjacentHTML('beforeend', `
      <div class="inv-edit-wrap">
        ${desktopText
          ? `<span class="inv-edit-label">${label}</span><textarea class="inv-edit-input" rows="2" aria-label="${label}"></textarea>`
          : `<input type="${inputType}" class="inv-edit-input" aria-label="${label}" ${inputAttrs}>`}
        <div class="inv-edit-actions">
          <button type="button" class="inv-edit-confirm" title="Save">Save</button>
          <button type="button" class="inv-edit-cancel">Cancel</button>
        </div>
      </div>`);
    const input = cell.querySelector('.inv-edit-input');
    input.value = editValue;
    const initialValue = input.value;
    input.focus();
    if (inputType !== 'date') input.select();

    const commit = ({ explicit = false } = {}) => {
      if (!input.validity.valid) {
        if (explicit) input.reportValidity();
        else {
          cancel();
          showStatus('error', `${cell.dataset.label} not saved. ${input.validationMessage}`);
        }
        return;
      }
      // Pasted line breaks become spaces in the single-line export. Don't
      // rewrite a pre-existing multi-line memo just because it was opened.
      const parsed = input.value === initialValue ? original
        : inputType === 'number' ? input.valueAsNumber : input.value.replace(/\n/g, ' ');
      const changed = parsed !== original;
      line[field] = parsed;
      if (changed) {
        saveInvoiceEdit(line.id, { [field]: parsed });
        reaffirmLineReviewAfterEdit(line, cell);
      }
      activeInvoiceEditCell = null;
      renderDisplay();
      updateSectionHeaders();
    };

    const cancel = () => {
      line[field] = original;
      activeInvoiceEditCell = null;
      renderDisplay();
    };
    cell._cancelEdit = cancel;
    cell._commitEdit = commit;

    // Safari doesn't focus a clicked button. Keep the field focused until
    // the click, otherwise blur can save an edit before Cancel runs.
    cell.querySelector('.inv-edit-actions').addEventListener('mousedown', e => e.preventDefault());
    cell.querySelector('.inv-edit-confirm').addEventListener('click', (e) => {
      e.stopPropagation();
      commit({ explicit: true });
    });
    cell.querySelector('.inv-edit-cancel').addEventListener('click', (e) => {
      e.stopPropagation();
      cancel();
    });
    const editor = cell.querySelector('.inv-edit-wrap');
    editor.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        commit({ explicit: true });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    });
    editor.addEventListener('focusout', () => {
      window.setTimeout(() => {
        if (editor.isConnected && !editor.contains(document.activeElement)) commit();
      }, 0);
    });
  };

  renderDisplay();
}

function openInvoiceSelect(cell, options, renderDisplay, onCommit) {
  const desktop = window.matchMedia('(min-width: 701px)').matches;
  // Desktop keeps the wrapped label visible under the native picker.
  if (!desktop) cell.replaceChildren();
  cell.insertAdjacentHTML('beforeend', `<select class="inv-edit-select" aria-label="${escapeHtml(cell.dataset.label)}">${options}</select>`);
  const select = cell.querySelector('select');
  const finish = (save) => {
    if (activeInvoiceEditCell !== cell || !select.isConnected) return;
    activeInvoiceEditCell = null;
    if (select === document.activeElement) cell.focus({ preventScroll: true });
    if (save) onCommit(select.value);
    else renderDisplay();
  };
  cell._commitEdit = () => finish(true);
  cell._cancelEdit = () => finish(false);
  select.addEventListener('change', cell._commitEdit);
  select.addEventListener('blur', () => window.setTimeout(() => finish(true), 0));
  // The open native menu consumes keydown. On dismissal the select still
  // gets keyup, even if the selected value didn't change.
  select.addEventListener('keyup', (e) => {
    if (e.key === 'Escape') finish(false);
    if (e.key === 'Tab') finish(true);
  });
  select.focus();
  if (desktop && navigator.userActivation?.isActive) {
    try { select.showPicker?.(); } catch { /* Embedded browsers can require a second click. */ }
  }
}

function accountOptionsHtml(line, accounts) {
  // A default from history may not be in a short account list; listing it
  // keeps an untouched dropdown from silently switching to the first option.
  const listed = accounts.some((a) => a.code === line.accountCode) || !line.accountCode
    ? accounts
    : [{ code: line.accountCode, name: '' }, ...accounts];
  return listed
    .map((a) => `<option value="${escapeHtml(a.code)}" ${a.code === line.accountCode ? 'selected' : ''}>${escapeHtml(accountLabel(a.code, accounts))}</option>`)
    .join('');
}

function taxTypeOptionsHtml(line, taxTypes = invoiceTaxTypes(), { short = false } = {}) {
  const current = deriveTaxType(line);
  const label = (taxType) => (short && TAX_TYPE_SHORT_NAME[taxType]
    ? `${taxType} - ${TAX_TYPE_SHORT_NAME[taxType]}`
    : taxTypeLabel(taxType, taxTypes));
  return taxTypes
    .map((t) => `<option value="${escapeHtml(t.taxType)}" ${t.taxType === current ? 'selected' : ''}>${escapeHtml(label(t.taxType))}</option>`)
    .join('');
}

function sectionOptionsHtml(line) {
  const current = getLineSection(line);
  return INVOICE_BUCKETS
    .map((b) => `<option value="${b}" ${b === current ? 'selected' : ''}>${escapeHtml(BUCKET_LABEL[b])}</option>`)
    .join('');
}

function attachAccountEditCell(cell, line, accounts) {
  const renderDisplay = () => {
    cell.classList.remove('is-editing');
    cell.innerHTML = `<span class="inv-cell-text">${escapeHtml(accountLabel(line.accountCode, accounts))}</span>`;
    cell.onclick = () => startEdit();
  };

  const startEdit = () => {
    if (cell.classList.contains('is-editing')) return;
    closeActiveInvoiceEdit({ commit: true });
    activeInvoiceEditCell = cell;
    cell.classList.add('is-editing');
    openInvoiceSelect(cell, accountOptionsHtml(line, accounts), renderDisplay, (nextCode) => {
      if (changeLineAccount(line, nextCode, cell)) {
        renderInvoiceEditor();
        return;
      }
      renderDisplay();
      updateSectionHeaders();
    });
  };

  renderDisplay();
}

// The table cells and the receipt preview save account, tax code and bill
// type through these, so hand-picked accounts feed the learned defaults either
// way. Each returns true when the line moved to another section.
function changeLineAccount(line, nextCode, contextEl) {
  const prevSection = getLineSection(line);
  const changed = nextCode !== line.accountCode;
  line.accountCode = nextCode;
  if (changed) saveInvoiceEdit(line.id, { accountCode: line.accountCode });
  if (TRANSPORT_CODES.includes(line.accountCode) && getLineSection(line) !== 'transport') {
    setLineSection(line, 'transport');
    return true;
  }
  if (line.section === 'transport' && !TRANSPORT_CODES.includes(line.accountCode)) {
    line.section = lineBucket(line);
    saveInvoiceEdit(line.id, { section: line.section, accountCode: line.accountCode });
    reaffirmLineReviewAfterEdit(line);
    return true;
  }
  if (changed) reaffirmLineReviewAfterEdit(line, contextEl);
  return getLineSection(line) !== prevSection;
}

function changeLineTaxType(line, next, contextEl) {
  const prevSection = getLineSection(line);
  const changed = next !== deriveTaxType(line);
  line.taxType = next;
  line.gstShown = next === 'INPUTY24';
  if (changed) saveInvoiceEdit(line.id, { taxType: line.taxType, gstShown: line.gstShown });
  if (getLineSection(line) !== lineBucket(line)) {
    line.section = lineBucket(line);
    saveInvoiceEdit(line.id, { section: line.section });
  }
  if (changed) reaffirmLineReviewAfterEdit(line, contextEl);
  return getLineSection(line) !== prevSection;
}

function changeLineSection(line, next) {
  if (next === getLineSection(line)) return false;
  setLineSection(line, next);
  return true;
}

function attachTaxTypeEditCell(cell, line) {
  const taxTypes = invoiceTaxTypes();
  const renderDisplay = () => {
    cell.classList.remove('is-editing');
    cell.innerHTML = taxTypeCellHtml(deriveTaxType(line), taxTypes);
    cell.onclick = () => startEdit();
  };

  const startEdit = () => {
    if (cell.classList.contains('is-editing')) return;
    closeActiveInvoiceEdit({ commit: true });
    activeInvoiceEditCell = cell;
    cell.classList.add('is-editing');
    openInvoiceSelect(cell, taxTypeOptionsHtml(line, taxTypes), renderDisplay, (next) => {
      if (changeLineTaxType(line, next, cell)) renderInvoiceEditor();
      else renderDisplay();
      updateSectionHeaders();
    });
  };

  renderDisplay();
}

function attachTypeEditCell(cell, line) {
  const renderDisplay = () => {
    cell.classList.remove('is-editing');
    cell.innerHTML = `<span class="inv-cell-text">${escapeHtml(BUCKET_LABEL[getLineSection(line)])}</span>`;
    cell.onclick = () => startEdit();
  };

  const startEdit = () => {
    if (cell.classList.contains('is-editing')) return;
    closeActiveInvoiceEdit({ commit: true });
    activeInvoiceEditCell = cell;
    cell.classList.add('is-editing');
    openInvoiceSelect(cell, sectionOptionsHtml(line), renderDisplay, (next) => {
      if (changeLineSection(line, next)) renderInvoiceEditor();
      else renderDisplay();
    });
  };

  renderDisplay();
}

// The receipt preview's description, account, bill type and tax code editors.
// They save through the same paths as the table's cells.
function previewLineFields(line) {
  const fields = document.createElement('div');
  fields.className = 'preview-line-fields';
  const render = () => {
    fields.innerHTML = `
      <label class="preview-field preview-field-description"><span>Description</span>
        <input class="inv-edit-input" type="text" data-field="description" aria-label="Description"></label>
      <label class="preview-field"><span>Account</span>
        <select class="inv-edit-select" data-field="accountCode" aria-label="Account">${accountOptionsHtml(line, invoiceAccounts())}</select></label>
      <label class="preview-field"><span>Type</span>
        <select class="inv-edit-select" data-field="section" aria-label="Bill type">${sectionOptionsHtml(line)}</select></label>
      <label class="preview-field"><span>Tax</span>
        <select class="inv-edit-select" data-field="taxType" aria-label="Tax code" title="${escapeHtml(taxTypeLabel(deriveTaxType(line)))}">${taxTypeOptionsHtml(line, undefined, { short: true })}</select></label>`;
    const description = fields.querySelector('input');
    // Escape in the preview puts the saved value back from defaultValue.
    description.value = description.defaultValue = line.description || '';
  };
  fields.addEventListener('change', (e) => {
    const { field } = e.target.dataset;
    const value = e.target.value;
    if (field === 'description') {
      if (value === (line.description || '')) return;
      line.description = value;
      saveInvoiceEdit(line.id, { description: value });
      reaffirmLineReviewAfterEdit(line);
    } else if (field === 'accountCode') changeLineAccount(line, value);
    else if (field === 'section') changeLineSection(line, value);
    else if (field === 'taxType') changeLineTaxType(line, value);
    else return;
    renderInvoiceEditor();
    // Account, type and tax code adjust one another, so show all of them again.
    const focused = fields.contains(document.activeElement) ? document.activeElement.dataset.field : null;
    render();
    if (focused) fields.querySelector(`[data-field="${focused}"]`)?.focus({ preventScroll: true });
  });
  render();
  return fields;
}

function attachInvoiceRowEditors(tr, line, accounts) {
  const reviewBtn = tr.querySelector('.inv-review-btn');
  if (reviewBtn) {
    reviewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLineReviewed(line, !isLineReviewed(line), reviewBtn);
    });
  }
  attachTextEditCell(tr.querySelector('[data-field="date"]'), line, 'date', { inputType: 'date' });
  attachTextEditCell(tr.querySelector('[data-field="description"]'), line, 'description', {
    inputType: 'text',
    displayHtml: invoiceMemoHtml,
    editOnDoubleClick: true,
  });
  attachTextEditCell(tr.querySelector('[data-field="remark"]'), line, 'remark', {
    inputType: 'text',
    displayHtml: invoiceRemarkHtml,
    editOnDoubleClick: true,
  });
  attachAccountEditCell(tr.querySelector('[data-field="accountCode"]'), line, accounts);
  attachTypeEditCell(tr.querySelector('[data-field="section"]'), line);
  attachTaxTypeEditCell(tr.querySelector('[data-field="taxType"]'), line);
  attachTextEditCell(tr.querySelector('[data-field="amount"]'), line, 'amount', {
    inputType: 'number',
    inputAttrs: 'step="0.01" min="0" required',
    format: (v) => invoiceAmountText(line, v),
  });
  tr.querySelectorAll('.inv-cell-editable').forEach(cell => {
    cell.tabIndex = 0;
    cell.addEventListener('keydown', event => {
      if (event.target !== cell || event.key !== 'Enter') return;
      event.preventDefault();
      (cell.ondblclick || cell.onclick)();
    });
  });
  tr.querySelector('.inv-preview-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    commitActiveInvoiceEdit();
    const previewButtons = [...invoicesSectionsEl.querySelectorAll('.inv-preview-btn')];
    const previewIndex = previewButtons.indexOf(e.currentTarget);
    // A preview edit can re-render the table and move this line to another
    // section, so find rows by ID and keep the neighbours it was opened with.
    const [previousId, nextId] = [-1, 1].map((d) => previewButtons[previewIndex + d]?.closest('tr[data-id]')?.dataset.id);
    const liveRow = (id) => invoicesSectionsEl.querySelector(`tr[data-id="${CSS.escape(id)}"]`);
    openPreview(line.receiptKey, line.receiptName, {
      amount: Number(line.amount),
      fxEstimate: line.fxEstimate,
      onAmountChange: (amount) => {
        line.amount = amount;
        saveInvoiceEdit(line.id, { amount });
        const row = liveRow(line.id);
        reaffirmLineReviewAfterEdit(line, row);
        const amountText = row?.querySelector('[data-field="amount"] .inv-cell-text');
        if (amountText) amountText.textContent = invoiceAmountText(line);
        updateSectionHeaders();
      },
      fields: previewLineFields(line),
      hasPrevious: Boolean(previousId),
      hasNext: Boolean(nextId),
      reviewed: isLineReviewed(line),
      onReview: (reviewed) => setLineReviewed(line, reviewed, liveRow(line.id)?.querySelector('.inv-review-btn')),
      onNavigate: (direction) => {
        const id = direction < 0 ? previousId : nextId;
        const next = id && liveRow(id)?.querySelector('.inv-preview-btn');
        if (!next) return false;
        next.click();
        return true;
      },
    });
  });
  const unlinkBtn = tr.querySelector('.inv-unlink-btn');
  if (unlinkBtn) {
    unlinkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proceed = window.confirm(`Unlink ${line.receiptName || line.description || 'this receipt'} from the invoice list?`);
      if (!proceed) return;
      unlinkInvoiceLine(line, unlinkBtn);
    });
  }
}

async function unlinkInvoiceLine(line, btn) {
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '…';
  }
  try {
    const res = await fetch(`${API_BASE}/receipt/${encodeURIComponent(line.receiptKey)}/link?backend=${encodeURIComponent(line.claimsBackend)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    showStatus('success', `Unlinked ${line.receiptName || line.description || 'receipt'} from the invoice list.`);
    await refreshInvoicesView({ showLoading: false, reloadClaims: false });
  } catch (err) {
    showStatus('error', `Could not unlink receipt: ${err instanceof Error ? err.message : String(err)}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || '⛔';
    }
  }
}

async function clearLeftoverDraftStamps(bucket, btn) {
  const keys = leftoverDraftStampKeys(bucketLines(bucket));
  if (keys.length === 0) {
    showStatus('error', `No leftover draft stamps in ${BUCKET_LABEL[bucket]}.`);
    return;
  }
  const proceed = window.confirm(
    `Clear leftover draft stamps from ${keys.length} ${BUCKET_LABEL[bucket]} receipt${keys.length === 1 ? '' : 's'}? ` +
    'This only removes portal metadata (xeroPending*). It does not delete receipts or mark anything claimed.',
  );
  if (!proceed) return;

  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Clearing...';
  }
  try {
    const failures = [];
    for (const key of keys) {
      const res = await fetch(`${API_BASE}/receipt/${encodeURIComponent(key)}/xero-pending`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        failures.push(`${key}: ${data.error || `HTTP ${res.status}`}`);
      }
    }
    if (failures.length) {
      showStatus('error', `Cleared with issues: ${failures.slice(0, 2).join(' ')}`);
    } else {
      showStatus('success', `Cleared leftover draft stamps from ${keys.length} receipt${keys.length === 1 ? '' : 's'}.`);
    }
    await refreshInvoicesView({ showLoading: false, reloadClaims: false });
  } catch (err) {
    showStatus('error', `Could not clear draft stamps: ${err instanceof Error ? err.message : String(err)}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Clear stale draft stamps';
    }
  }
}

function updateSectionHeaders() {
  updateInvoicesNavBadge();
  if (!invoicesSectionsEl) return;
  INVOICE_BUCKETS.forEach((bucket) => {
    const section = invoicesSectionsEl.querySelector(`.invoice-section[data-bucket="${bucket}"]`);
    if (!section) return;
    const lines = sortBucketLines(bucketLines(bucket), bucket);
    const total = lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
    const { reviewedCount } = bucketReviewState(bucket);
    const meta = section.querySelector('.invoice-section-meta');
    if (meta) meta.textContent = invoiceSectionMeta(bucket, lines, total);
    const pushBtn = section.querySelector('.invoice-push-btn');
    if (pushBtn) {
      pushBtn.disabled = invoicePushInFlight || reviewedCount === 0;
      pushBtn.textContent = invoicePushLabel(reviewedCount);
    }
    section.querySelectorAll('.invoice-claim-checked-btn, [data-action="mark-checked-claimed"]').forEach(btn => btn._updateCount());
    const note = section.querySelector('.invoice-doc-note');
    if (note) {
      note.textContent = invoicePushNote(bucket);
      note.classList.toggle('invoice-doc-note-warn', reviewedCount === 0);
    }
    const totalCell = section.querySelector('tfoot tr td.num + td.num strong');
    if (totalCell) totalCell.textContent = `S$${total.toFixed(2)}`;
  });
}

function bindInvoiceSectionEvents() {
  if (!invoicesSectionsEl) return;
  invoicesSectionsEl.querySelectorAll('.invoice-section').forEach((section) => {
    const bucket = section.dataset.bucket;
    section.addEventListener('toggle', () => {
      saveSectionCollapsed(bucket, !section.open);
    });
    const pushBtn = section.querySelector('.invoice-push-btn');
    if (pushBtn) {
      pushBtn.addEventListener('click', () => pushInvoice(bucket, pushBtn));
    }
    const downloadBtn = section.querySelector('.invoice-download-btn');
    if (downloadBtn) {
      downloadBtn.addEventListener('click', () => downloadBucketReceiptsPdf(bucket, downloadBtn));
    }
    const claimBtn = section.querySelector('.invoice-claim-checked-btn');
    if (claimBtn) {
      bindClaimButton(claimBtn, `all ${BUCKET_LABEL[bucket]} drafts`,
        () => pushableBucketLines(bucket).filter(line => isLineReviewed(line) && rememberedInvoiceIDForItem(line)).length,
        () => markCheckedSectionClaimed(bucket, claimBtn));
    }
    const clearStampsBtn = section.querySelector('.invoice-clear-stamps-btn');
    if (clearStampsBtn) {
      clearStampsBtn.addEventListener('click', () => clearLeftoverDraftStamps(bucket, clearStampsBtn));
    }
    const partySelect = section.querySelector('.invoice-party-select');
    partySelect.addEventListener('change', () => {
      invoicePartyDisplay = partySelect.value;
      renderInvoiceEditor();
      invoicesSectionsEl.querySelector(`[data-bucket="${bucket}"] .invoice-party-select`).focus();
    });
    const sortSelect = section.querySelector('.invoice-sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        saveInvoiceSort(bucket, sortSelect.value);
        renderInvoiceEditor();
      });
    }
    const tbody = section.querySelector('tbody');
    tbody.querySelectorAll('tr[data-id]').forEach((tr) => {
      const line = invoiceLines.find((l) => l.id === tr.dataset.id);
      if (line) attachInvoiceRowEditors(tr, line, invoiceAccounts());
    });
  });
}

function renderInvoiceEditor() {
  renderPushHistory();
  if (claimsLoadErrorMessage) {
    renderInvoiceClaimLoadError();
    return;
  }

  commitActiveInvoiceEdit();

  const accounts = invoiceAccounts();
  const generation = ++invoiceRenderGeneration;
  if (invoicesEmpty) invoicesEmpty.textContent = INVOICE_EMPTY_TEXT;
  updateInvoicesVisibility();

  if (!invoicesSectionsEl) return;

  if (invoiceLines.length === 0) {
    invoicesSectionsEl.innerHTML = '';
    return;
  }

  invoicesSectionsEl.innerHTML = INVOICE_BUCKETS
    .map((bucket) => renderInvoiceSection(bucket, sortBucketLines(bucketLines(bucket), bucket), accounts))
    .join('');

  if (generation !== invoiceRenderGeneration) return;
  bindInvoiceSectionEvents();
  restoreLastPushResult();
}

function renderInvoiceEditorDeferred() {
  const generation = ++invoiceRenderGeneration;
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        if (generation === invoiceRenderGeneration) renderInvoiceEditor();
        resolve();
      }, 0);
    });
  });
}

// Rebuild and render the editor from data that is already loaded (page init,
// auth success), so the Invoices tab doesn't fetch everything a second time.
export function renderInvoicesFromLoadedData() {
  receiptsData.forEach(receipt => {
    // Do not replace the revision of an in-flight write with an older list.
    if (!invoiceSyncPromise) sharedInvoiceEdits.set(receipt.key, receipt.invoiceEdits || { revision: null, lines: {} });
  });
  buildInvoiceLines();
  renderInvoiceEditor();
  setInvoicesLoading(false);
}

// reloadClaims: false when the action only touched receipt metadata (unlink,
// GST detection, push) — claim memos only change on "mark claimed".
async function refreshInvoicesView({ showLoading = true, reloadClaims = true } = {}) {
  commitActiveInvoiceEdit();
  if (showLoading) {
    invoiceLoadingRequests += 1;
    setInvoicesLoading(true);
  }
  try {
    await invoiceSyncPromise;
    const beforeReload = new Map(sharedInvoiceEdits);
    const failuresBeforeReload = new Map(failedInvoiceEdits);
    const [receiptsLoaded] = await Promise.all([loadReceipts(), reloadClaims ? loadYnabTodos() : Promise.resolve()]);
    if (!receiptsLoaded) {
      showStatus('error', 'Could not refresh invoice edits. Shared edits and save errors kept; try Refresh again.');
      return;
    }
    // Keyboard edits can start during the reads. Settle them before rebuilding
    // so changed source data can durably invalidate their acknowledged review.
    await invoiceSyncPromise;
    receiptsData.forEach(receipt => {
      if (sharedInvoiceEdits.get(receipt.key) === beforeReload.get(receipt.key)) {
        sharedInvoiceEdits.set(receipt.key, receipt.invoiceEdits || { revision: null, lines: {} });
        failuresBeforeReload.forEach((key, id) => {
          if (key === receipt.key) failedInvoiceEdits.delete(id);
        });
      } else {
        // A write/conflict completed after this list began; its revision wins.
        receipt.invoiceEdits = sharedInvoiceEdits.get(receipt.key);
      }
    });
    buildInvoiceLines();
    await renderInvoiceEditorDeferred();
  } finally {
    if (showLoading) {
      invoiceLoadingRequests = Math.max(0, invoiceLoadingRequests - 1);
      if (invoiceLoadingRequests === 0) setInvoicesLoading(false);
    }
  }
}

function compareText(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base' });
}

function compareDate(a, b, direction = 'asc') {
  const cmp = compareText(a.date, b.date) || compareText(a.description, b.description);
  return direction === 'desc' ? -cmp : cmp;
}

function compareAmount(a, b, direction = 'desc') {
  const cmp = (Number(a.amount) || 0) - (Number(b.amount) || 0);
  if (cmp !== 0) return direction === 'desc' ? -cmp : cmp;
  return compareDate(a, b, 'asc');
}

function sortBucketLines(lines, bucket) {
  const sort = invoiceSortForBucket(bucket);
  return lines.slice().sort((a, b) => {
    if (sort === 'date-asc') return compareDate(a, b, 'asc');
    if (sort === 'date-desc') return compareDate(a, b, 'desc');
    if (sort === 'amount-desc') return compareAmount(a, b, 'desc');
    if (sort === 'amount-asc') return compareAmount(a, b, 'asc');
    if (sort === 'description-asc') return compareText(a.description, b.description) || compareDate(a, b, 'asc');
    if (a.accountCode !== b.accountCode) return compareText(a.accountCode, b.accountCode);
    return compareDate(a, b, 'asc');
  });
}

function bucketLines(bucket) {
  return invoiceLines.filter((l) => l.include && getLineSection(l) === bucket);
}

function pushableBucketLines(bucket) {
  return sortBucketLines(bucketLines(bucket), bucket).filter((l) => (Number(l.amount) || 0) > 0);
}

function updateInvoicesNavBadge() {
  if (!invoicesNavBadge) return;
  const count = INVOICE_BUCKETS.reduce((sum, bucket) => sum + pushableBucketLines(bucket).length, 0);
  invoicesNavBadge.textContent = String(count);
  invoicesNavBadge.hidden = count === 0;
}

// YNAB transfer transactions carry a payee like "Transfer : Work Refundables",
// which is internal noise — don't append it (or the date) to the line.
function isTransferPayee(payee) {
  return /^\s*transfer\s*:/i.test(payee || '');
}

function formatReceiptPageReference(ref) {
  if (!ref || !Number.isFinite(ref.start) || !Number.isFinite(ref.end)) return '';
  return ref.start === ref.end ? `Receipt: p. ${ref.start}` : `Receipt: pp. ${ref.start}-${ref.end}`;
}

function lineRemarkSuffix(line) {
  const remark = String(line.remark || '').trim();
  return remark ? `Remark: ${remark}` : '';
}

function lineToDescriptionWithPageRef(line, pageRefs) {
  const hasRealPayee = line.payee && !isTransferPayee(line.payee);
  const base = hasRealPayee ? `${line.description} — ${line.payee} (${line.date})` : line.description;
  const suffixes = [lineRemarkSuffix(line), formatReceiptPageReference(pageRefs?.get?.(line.receiptKey))].filter(Boolean);
  return suffixes.length ? `${base} — ${suffixes.join(' — ')}` : base;
}

function sectionStatusEl(bucket) {
  return invoicesSectionsEl?.querySelector(`.invoice-section[data-bucket="${bucket}"] .invoice-section-status`) || null;
}

function lineTaxTypeForPush(line, bucket) {
  if (bucket === 'gst' || getLineSection(line) === 'gst') return 'INPUTY24';
  if (deriveTaxType(line) === 'INPUTY24') return nonGstTaxType(line);
  return deriveTaxType(line);
}

function pushPayloadForLines(bucket, reference, lines, pageRefs = null) {
  const claimBackends = [...new Set(lines.filter((line) => line.ynabClaimId).map((line) => line.claimsBackend))];
  if (claimBackends.length > 1 || claimBackends.some((backend) => backend !== 'howmuch' && backend !== 'ynab')) {
    throw new Error('Invoice lines must come from one known claims backend.');
  }
  const backend = claimBackends[0] || getClaimsBackend();
  return {
    bucket,
    reference,
    backend,
    lineItems: lines.map((l) => ({
      receiptKey: l.receiptKey,
      ynabClaimId: l.ynabClaimId,
      claimSource: l.claimSource || null,
      claimDescription: l.claimDescription || null,
      claimsBackend: l.claimsBackend || backend,
      date: l.date,
      description: lineToDescriptionWithPageRef(l, pageRefs),
      accountCode: l.accountCode,
      taxType: lineTaxTypeForPush(l, bucket),
      currency: l.currency,
      amount: Number(l.amount),
    })),
  };
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clearReceiptPdfLinks() {
  document.querySelectorAll('.invoice-save-pdf-link').forEach((link) => link.remove());
  if (activeReceiptPdfUrl) {
    URL.revokeObjectURL(activeReceiptPdfUrl);
    activeReceiptPdfUrl = null;
  }
}

function showReceiptPdfLink(blob, filename, btn) {
  clearReceiptPdfLinks();
  activeReceiptPdfUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = activeReceiptPdfUrl;
  link.download = filename;
  link.className = 'btn-secondary invoice-save-pdf-link';
  link.textContent = 'Save PDF';
  link.setAttribute('role', 'button');
  link.setAttribute('aria-label', `Save ${filename}`);
  const actions = btn?.closest?.('.invoice-doc-actions, .invoice-result-actions');
  if (actions) {
    btn.insertAdjacentElement('afterend', link);
  } else {
    document.body.appendChild(link);
  }
  return link;
}

function safeReceiptBundleName(payload) {
  const safeBucket = BUCKET_LABEL[payload.bucket] || 'Claims';
  const safeReference = (payload.reference || `${safeBucket} receipts`).replace(/[^a-z0-9 _.-]/gi, ' ').replace(/\s+/g, ' ').trim();
  return `${safeReference || safeBucket} receipts.pdf`;
}

function receiptFilenameFromKey(key, index) {
  const fallback = `receipt-${String(index + 1).padStart(2, '0')}`;
  const raw = decodeURIComponent(String(key || '')).split('/').pop() || fallback;
  return raw.replace(/[^a-z0-9 _.,@()\\-]/gi, '_') || fallback;
}

function uniquePayloadReceiptKeys(payload) {
  const seen = new Set();
  const keys = [];
  (payload.lineItems || []).forEach((line) => {
    if (!line.receiptKey || seen.has(line.receiptKey)) return;
    seen.add(line.receiptKey);
    keys.push(line.receiptKey);
  });
  return keys;
}

async function downloadOriginalReceipts(payload) {
  const keys = uniquePayloadReceiptKeys(payload);
  let downloaded = 0;
  const failures = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    try {
      const res = await fetch(`${API_BASE}/receipt/${encodeURIComponent(key)}`, {
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      downloadBlob(blob, receiptFilenameFromKey(key, i));
      downloaded += 1;
      await new Promise((resolve) => window.setTimeout(resolve, 150));
    } catch (err) {
      failures.push(`${receiptFilenameFromKey(key, i)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (downloaded > 0 && failures.length === 0) {
    showStatus('success', `Downloaded ${downloaded} original receipt file(s).`);
  } else if (downloaded > 0) {
    showStatus('error', `Downloaded ${downloaded}; ${failures.length} failed: ${failures.slice(0, 2).join(', ')}`);
  } else {
    throw new Error(failures.slice(0, 2).join(', ') || 'No receipts downloaded');
  }
}

async function loadPdfLib() {
  if (!pdfLibModule) {
    pdfLibModule = await import('./lib/pdf-lib.esm.min.js');
  }
  return pdfLibModule;
}

function isEmbeddableReceiptMime(mime) {
  return mime === 'application/pdf'
    || mime === 'image/jpeg'
    || mime === 'image/jpg'
    || mime === 'image/png';
}

function isImageReceiptMime(mime) {
  return mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png';
}

async function decodeReceiptImage(bytes, mime) {
  const blob = new Blob([bytes], { type: mime });
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch (_err) {
      // Fall through to the HTMLImageElement path below.
    }
  }

  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image receipt'));
    };
    image.src = url;
  });
}

async function canvasToJpegBytes(canvas) {
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('Could not encode receipt as JPEG'));
    }, 'image/jpeg', RECEIPT_JPEG_QUALITY);
  });
  return await blob.arrayBuffer();
}

async function processReceiptImage(bytes, mime) {
  const image = await decodeReceiptImage(bytes, mime);
  const sourceWidth = image.width || image.naturalWidth;
  const sourceHeight = image.height || image.naturalHeight;
  const landscape = sourceWidth > sourceHeight;
  const rotatedWidth = landscape ? sourceHeight : sourceWidth;
  const rotatedHeight = landscape ? sourceWidth : sourceHeight;
  const targetWidth = RECEIPT_PDF_PAGE_WIDTH;
  const targetHeight = Math.max(1, Math.round((rotatedHeight / rotatedWidth) * targetWidth));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas is unavailable');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (landscape) {
    ctx.translate(targetWidth, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(image, 0, 0, targetHeight, targetWidth);
  } else {
    ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
  }

  if (typeof image.close === 'function') image.close();
  return {
    bytes: await canvasToJpegBytes(canvas),
    width: targetWidth,
    height: targetHeight,
  };
}

async function receiptPdfPageCount(PDFDocument, receipt) {
  const { bytes, mime } = receipt;
  if (mime === 'application/pdf') {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    return src.getPageCount();
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png') return 1;
  return 0;
}

async function buildReceiptPdfPlan(payload, { statusPrefix = 'Reading receipt pages' } = {}) {
  const { PDFDocument } = await loadPdfLib();
  const keys = uniquePayloadReceiptKeys(payload);
  const entries = [];
  const warnings = [];
  let nextPage = 1;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const name = receiptFilenameFromKey(key, i);
    showStatus('uploading', `${statusPrefix} (${i + 1}/${keys.length})...`);
    try {
      const res = await fetch(`${API_BASE}/receipt/${encodeURIComponent(key)}`, {
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      const mime = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (!isEmbeddableReceiptMime(mime)) {
        warnings.push(`Skipped unsupported receipt type (${mime}): ${name}`);
        entries.push({ key, name, mime, bytes, pageCount: 0, pageStart: null, pageEnd: null });
        continue;
      }
      const pageCount = await receiptPdfPageCount(PDFDocument, { bytes, mime });
      if (pageCount <= 0) {
        warnings.push(`Could not find any pages in ${name}`);
        entries.push({ key, name, mime, bytes, pageCount: 0, pageStart: null, pageEnd: null });
        continue;
      }
      const pageStart = nextPage;
      const pageEnd = nextPage + pageCount - 1;
      nextPage = pageEnd + 1;
      entries.push({ key, name, mime, bytes, pageCount, pageStart, pageEnd });
    } catch (err) {
      warnings.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      entries.push({ key, name, mime: '', bytes: null, pageCount: 0, pageStart: null, pageEnd: null });
    }
  }

  const pageRefs = new Map();
  entries.forEach((entry) => {
    if (entry.pageStart && entry.pageEnd) {
      pageRefs.set(entry.key, { start: entry.pageStart, end: entry.pageEnd });
    }
  });

  return {
    entries,
    pageRefs,
    warnings,
    included: entries.filter((entry) => entry.pageCount > 0).length,
    totalPages: nextPage - 1,
  };
}

async function appendPdfReceiptToPdf(PDFDocument, degrees, doc, receipt) {
  const src = await PDFDocument.load(receipt.bytes, { ignoreEncryption: true });
  const pages = await doc.embedPdf(receipt.bytes, src.getPageIndices());
  pages.forEach((embeddedPage) => {
    const { width, height } = embeddedPage;
    const landscape = width > height;
    if (landscape) {
      const scale = RECEIPT_PDF_PAGE_WIDTH / height;
      const pageHeight = Math.max(1, width * scale);
      const page = doc.addPage([RECEIPT_PDF_PAGE_WIDTH, pageHeight]);
      page.drawPage(embeddedPage, {
        x: RECEIPT_PDF_PAGE_WIDTH,
        y: 0,
        width: width * scale,
        height: height * scale,
        rotate: degrees(90),
      });
      return;
    }

    const scale = RECEIPT_PDF_PAGE_WIDTH / width;
    const pageHeight = Math.max(1, height * scale);
    const page = doc.addPage([RECEIPT_PDF_PAGE_WIDTH, pageHeight]);
    page.drawPage(embeddedPage, {
      x: 0,
      y: 0,
      width: RECEIPT_PDF_PAGE_WIDTH,
      height: pageHeight,
    });
  });
}

async function appendImageReceiptToPdf(PDFDocument, doc, receipt) {
  const processed = await processReceiptImage(receipt.bytes, receipt.mime);
  const image = await doc.embedJpg(processed.bytes);
  doc.addPage([processed.width, processed.height]).drawImage(image, {
    x: 0,
    y: 0,
    width: processed.width,
    height: processed.height,
  });
}

async function appendReceiptToPdf(PDFDocument, degrees, doc, receipt, warnings) {
  const { bytes, mime, name } = receipt;
  try {
    if (mime === 'application/pdf') {
      await appendPdfReceiptToPdf(PDFDocument, degrees, doc, receipt);
      return;
    }
    if (isImageReceiptMime(mime)) {
      await appendImageReceiptToPdf(PDFDocument, doc, receipt);
      return;
    }
    warnings.push(`Skipped unsupported receipt type (${mime}): ${name}`);
  } catch (err) {
    warnings.push(`Could not include ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function compileReceiptPlanToPdf(plan) {
  const { PDFDocument, degrees } = await loadPdfLib();
  const doc = await PDFDocument.create();
  const warnings = [...plan.warnings];
  let included = 0;

  for (let i = 0; i < plan.entries.length; i++) {
    const entry = plan.entries[i];
    if (!entry.pageCount || !entry.bytes) continue;
    showStatus('uploading', `Writing receipts PDF (${i + 1}/${plan.entries.length})...`);
    const beforeCount = doc.getPageCount();
    await appendReceiptToPdf(PDFDocument, degrees, doc, entry, warnings);
    if (doc.getPageCount() > beforeCount) included += 1;
  }

  if (included === 0) {
    throw new Error(warnings.slice(0, 2).join(', ') || 'No receipts could be compiled');
  }

  const pdfBytes = await doc.save();
  return {
    blob: new Blob([pdfBytes], { type: 'application/pdf' }),
    included,
    skipped: plan.entries.length - included,
    warnings,
    pageRefs: plan.pageRefs,
    totalPages: doc.getPageCount(),
  };
}

async function compileReceiptsPdfInBrowser(payload, plan = null) {
  const receiptPlan = plan || await buildReceiptPdfPlan(payload, { statusPrefix: 'Building receipts PDF' });
  return await compileReceiptPlanToPdf(receiptPlan);
}

async function blobToBase64(blob) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read PDF'));
    reader.readAsDataURL(blob);
  });
  return dataUrl.split(',')[1] || '';
}

async function receiptPdfUploadPayload(blob, filename, warnings) {
  if (blob.size > XERO_ATTACHMENT_MAX_BYTES) {
    throw new Error(`Optimised receipts PDF is ${(blob.size / (1024 * 1024)).toFixed(1)} MB, above Xero's 25 MB attachment limit`);
  }
  return {
    name: filename,
    mime: 'application/pdf',
    byteLength: blob.size,
    base64: await blobToBase64(blob),
    warnings,
  };
}

async function downloadReceiptsPdf(payload, btn) {
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Building PDF...';
  }
  try {
    const compiled = await compileReceiptsPdfInBrowser(payload);
    const filename = safeReceiptBundleName(payload);
    const saveLink = showReceiptPdfLink(compiled.blob, filename, btn);
    downloadBlob(compiled.blob, filename);
    if (compiled.warnings.length) {
      showStatus('error', `PDF ready with ${compiled.included} receipt(s); ${compiled.skipped} skipped. If it did not save automatically, click Save PDF. ${compiled.warnings.slice(0, 2).join(', ')}`);
    } else {
      showStatus('success', `PDF ready with ${compiled.included} receipt(s). If it did not save automatically, click Save PDF.`);
    }
    saveLink.focus({ preventScroll: true });
  } catch (err) {
    showStatus('uploading', `Could not build one PDF in the browser (${err instanceof Error ? err.message : String(err)}). Downloading original receipts instead...`);
    await downloadOriginalReceipts(payload);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Download receipts PDF';
    }
  }
}

function lineItemKey(item) {
  const backend = item?.claimsBackend === 'ynab' ? 'ynab' : item?.claimsBackend === 'howmuch' ? 'howmuch' : '';
  return `${backend}::${legacyLineItemKey(item)}`;
}

function checkedClaimLineItems(bucket, payload) {
  const checkedKeys = new Set(
    pushableBucketLines(bucket)
      .filter(isLineReviewed)
      .map((line) => lineItemKey(line)),
  );
  return (payload.lineItems || []).filter((item) => checkedKeys.has(lineItemKey(item)));
}

async function submitClaimed(invoiceID, lineItems) {
  const backends = [...new Set(lineItems.filter((item) => item.ynabClaimId).map(rememberedClaimsBackendForItem))];
  if (backends.length > 1) throw new Error('Cannot mark claims from different backends together.');
  const backend = backends[0] || getClaimsBackend();
  const claimsById = new Map(claimsData.map((claim) => [claim.id, claim]));
  const attributedLineItems = lineItems.map((item) => ({
    ...item,
    claimsBackend: item.ynabClaimId ? rememberedClaimsBackendForItem(item) : item.claimsBackend,
    claimDescription: item.ynabClaimId
      ? claimsById.get(item.ynabClaimId)?.description || item.claimDescription
      : undefined,
  }));
  const res = await fetch(`${API_BASE}/xero/invoices/mark-claimed`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoiceID, lineItems: attributedLineItems, backend }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || result.error) {
    const details = (result.claimedYnab || [])
      .filter((r) => r.status !== 'claimed' && r.detail)
      .map((r) => r.detail)
      .slice(0, 2)
      .join(' ');
    throw new Error([result.error || `HTTP ${res.status}`, details].filter(Boolean).join(' '));
  }
  return result;
}

function checkedCurrentPayload(bucket) {
  const lines = pushableBucketLines(bucket).filter(isLineReviewed);
  return pushPayloadForLines(bucket, defaultDraftReference(bucket, lines), lines);
}

function groupedLineItemsByInvoice(lineItems) {
  const groups = new Map();
  const missing = [];
  lineItems.forEach((item) => {
    const invoiceID = rememberedInvoiceIDForItem(item);
    if (!invoiceID) {
      missing.push(item);
      return;
    }
    if (!groups.has(invoiceID)) groups.set(invoiceID, []);
    groups.get(invoiceID).push(item);
  });
  return { groups, missing };
}

async function markLineItemGroupsClaimed(groups, bucket) {
  let claimedDate = '';
  let failedYnab = 0;
  let skippedYnab = 0;
  let failedReceipts = 0;
  const failureDetails = [];
  let count = 0;
  for (const [invoiceID, lineItems] of groups.entries()) {
    const result = await submitClaimed(invoiceID, lineItems);
    claimedDate = result.claimedDate || claimedDate;
    failedYnab += (result.claimedYnab || []).filter((r) => r.status === 'failed').length;
    skippedYnab += (result.claimedYnab || []).filter((r) => r.status === 'skipped').length;
    failedReceipts += (result.taggedReceipts || []).filter((r) => String(r.status || '').startsWith('failed')).length;
    failureDetails.push(
      ...(result.claimedYnab || [])
        .filter((r) => r.status !== 'claimed' && r.detail)
        .map((r) => r.detail),
    );
    count += lineItems.length;
  }
  if (failedYnab || failedReceipts) {
    const detail = failureDetails.length ? ` ${failureDetails.slice(0, 2).join(' ')}` : '';
    showStatus('error', `Marked with issues: ${failedReceipts} receipt tag failure(s), ${failedYnab} backend failure(s), ${skippedYnab} skipped.${detail}`);
  } else {
    showStatus('success', `Marked ${count} checked ${BUCKET_LABEL[bucket]} item${count === 1 ? '' : 's'} claimed${claimedDate ? ` for ${claimedDate}` : ''}${skippedYnab ? ` (${skippedYnab} subtransaction(s) skipped)` : ''}.`);
  }
}

async function markCheckedLineItemsClaimed(bucket, lineItems, btn, { payload = null, invoiceID = '' } = {}) {
  if (lineItems.length === 0) {
    showStatus('error', `No reviewed ${BUCKET_LABEL[bucket]} lines to mark claimed.`);
    return;
  }
  if (btn) {
    btn.ariaBusy = 'true';
    btn.disabled = true;
    btn.textContent = 'Marking…';
  }
  try {
    const { groups, missing } = invoiceID
      ? { groups: new Map([[invoiceID, lineItems]]), missing: [] }
      : groupedLineItemsByInvoice(lineItems);
    if (missing.length > 0) {
      throw new Error(
        `${missing.length} checked ${BUCKET_LABEL[bucket]} item${missing.length === 1 ? '' : 's'} do not have a remembered bill from a push in this browser. Push first, or use the draft-created action, before marking claimed.`,
      );
    }
    await markLineItemGroupsClaimed(groups, bucket);
    if (payload && lineItems.length >= (payload.lineItems || []).length) clearLastPushResult();
    await refreshInvoicesView({ showLoading: false });
    if (btn) btn.textContent = 'Marked as claimed';
  } catch (err) {
    showStatus('error', `Could not mark claimed: ${err instanceof Error ? err.message : String(err)}`);
    if (btn) {
      btn.ariaBusy = 'false';
      btn._updateCount();
    }
  }
}

async function markCheckedClaimed(data, payload, bucket, btn) {
  const lineItems = checkedClaimLineItems(bucket, payload);
  await markCheckedLineItemsClaimed(bucket, lineItems, btn, {
    payload,
    invoiceID: data.invoiceID || '',
  });
}

async function markCheckedSectionClaimed(bucket, btn) {
  const payload = checkedCurrentPayload(bucket);
  const lineItems = payload.lineItems.filter(item => rememberedInvoiceIDForItem(item));
  await markCheckedLineItemsClaimed(bucket, lineItems, btn, { payload });
}

function bindPushResultActions(bucket, data, payload) {
  const container = sectionStatusEl(bucket);
  if (!container) return;
  container.querySelector('[data-action="new-draft"]')?.addEventListener('click', () => {
    if (invoicePushInFlight) return;
    // Keep both the bill summary and per-line ownership. Only dismiss the
    // completed result: resetting accounting stamps would permit duplicates.
    rememberPushedInvoice(data, payload);
    clearLastPushResult();
    renderInvoiceEditor();
    const nextLine = bucketReviewState(bucket).pushable[0];
    const row = nextLine && [...invoicesSectionsEl.querySelectorAll('tr[data-id]')]
      .find(row => row.dataset.id === nextLine.id);
    if (row) row.closest('details').open = true;
    (row?.querySelector('.inv-review-btn') || invoicesRefreshBtn)?.focus();
    showStatus('success', nextLine
      ? 'New draft ready. Review the remaining lines, then push them to Xero. Previous drafts are kept below.'
      : 'New draft ready. No unpushed lines remain in this section. Add or link more receipts, then refresh. Previous drafts are kept below.');
  });
  const downloadBtn = container.querySelector('[data-action="download-receipts-pdf"]');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', () => downloadReceiptsPdf(payload, downloadBtn));
  }
  const markBtn = container.querySelector('[data-action="mark-checked-claimed"]');
  if (markBtn) {
    bindClaimButton(markBtn, 'this draft',
      () => checkedClaimLineItems(bucket, payload).length,
      () => markCheckedClaimed(data, payload, bucket, markBtn));
  }
}

function showSectionPushResult(bucket, data, warnings, payload, { persist = true, scroll = true } = {}) {
  const attachments = Array.isArray(data.attachments) ? data.attachments : [];
  const failedAttachments = attachments.filter((a) => a.status !== 'attached');
  const attachedCount = attachments.length - failedAttachments.length;
  const resultClass = data.allAttached === false || failedAttachments.length || warnings.length
    ? 'invoice-push-result invoice-push-result-warn'
    : 'invoice-push-result';
  const summary = data.allAttached === false || failedAttachments.length || warnings.length
    ? `Draft created, but ${failedAttachments.length ? `${failedAttachments.length} attachment upload${failedAttachments.length === 1 ? '' : 's'} failed` : 'some receipts need manual attachment'}.`
    : `Draft created with ${attachedCount} receipt${attachedCount === 1 ? '' : 's'} attached.`;
  const xeroUrl = data.invoiceID
    ? `https://go.xero.com/AccountsPayable/Edit.aspx?InvoiceID=${encodeURIComponent(data.invoiceID)}`
    : data.url || '#';
  const invoiceLabel = data.invoiceNumber ? ` ${data.invoiceNumber}` : '';
  const html = `
    <div class="${resultClass}">
      <h3 class="invoice-result-title">Draft bill${escapeHtml(invoiceLabel)} created in Xero</h3>
      <p><strong>${escapeHtml(summary)}</strong></p>
      <div class="invoice-result-actions">
        <a class="btn-primary invoice-result-link" href="${escapeHtml(xeroUrl)}" target="_blank" rel="noopener">Open draft in Xero</a>
        <button type="button" class="btn-secondary" data-action="new-draft">Start new draft</button>
        <button type="button" class="btn-secondary" data-action="download-receipts-pdf">Download this draft’s receipts PDF</button>
        <button type="button" class="btn-primary" data-action="mark-checked-claimed" title="Only reviewed lines in this draft" disabled></button>
      </div>
      ${attachments.length ? `<ul class="attach-list">${attachments.map((a) => `<li>${escapeHtml(a.name)} - ${escapeHtml(a.status)}</li>`).join('')}</ul>` : '<p class="attach-list">No attachments were uploaded.</p>'}
      ${warnings.length ? `<ul class="attach-list">${warnings.map((w) => `<li>Warning: ${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
    </div>`;
  const container = sectionStatusEl(bucket);
  if (!container) return;
  container.innerHTML = html;
  if (persist) saveLastPushResult(data, warnings, payload);
  renderPushHistory();
  bindPushResultActions(bucket, data, payload);
  if (scroll) container.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function restoreLastPushResult() {
  const saved = loadLastPushResult();
  if (!saved?.data || !saved?.payload) return;
  showSectionPushResult(saved.payload.bucket, saved.data, saved.warnings || [], saved.payload, {
    persist: false,
    scroll: false,
  });
}

async function downloadBucketReceiptsPdf(bucket, btn) {
  commitActiveInvoiceEdit();
  const lines = pushableBucketLines(bucket);
  if (lines.length === 0) {
    showStatus('error', `No ${BUCKET_LABEL[bucket]} lines with an amount above S$0.00 to download.`);
    return;
  }
  lines.forEach(normaliseLineForSection);
  const payload = pushPayloadForLines(bucket, `${BUCKET_LABEL[bucket]} receipts`, lines);
  await downloadReceiptsPdf(payload, btn);
}

function invoicePushSummary(bucket, lines) {
  const total = lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const receiptCount = new Set(lines.map((line) => line.receiptKey)).size;
  const lineLabel = lines.length === 1 ? '1 line' : `${lines.length} lines`;
  const receiptLabel = receiptCount === 1 ? '1 receipt' : `${receiptCount} receipts`;
  const remaining = bucketReviewState(bucket).pushable.filter(line => !isLineReviewed(line)).length;
  return [
    `${lineLabel} · S$${total.toFixed(2)} → Soon Yin Jie (${BUCKET_LABEL[bucket]})`,
    `Only reviewed lines not yet pushed are included. ${remaining} unreviewed ${remaining === 1 ? 'line stays' : 'lines stay'} available for later.`,
    `Attempts Xero attachment and prepares a downloadable ${receiptLabel} PDF in this list order; line descriptions include receipt page references.`,
    'TODO memos change only when you mark the lines as claimed.',
  ].join('\n');
}

async function pushInvoice(bucket, btn) {
  if (invoicePushInFlight) return;
  if (claimsLoadErrorMessage) {
    showStatus('error', INVOICE_CLAIMS_UNAVAILABLE_TEXT);
    return;
  }

  commitActiveInvoiceEdit();
  await invoiceSyncPromise;
  if (invoicePushInFlight) return;
  if (failedInvoiceEdits.size) {
    showStatus('error', 'Invoice edits are not shared. Refresh and resolve them before pushing.');
    return;
  }

  const lines = bucketReviewState(bucket).pushable.filter(isLineReviewed).map(line => ({ ...line }));
  if (lines.length === 0) {
    showStatus('error', `Check at least one unpushed ${BUCKET_LABEL[bucket]} line to push.`);
    return;
  }
  if (!xeroConnected) {
    showStatus('error', 'Connect Xero first.');
    return;
  }
  const reference = window.prompt(
    `${invoicePushSummary(bucket, lines)}\n\nReference / note for this bill:`,
    defaultDraftReference(bucket, lines),
  );
  if (reference === null) return;

  invoicePushInFlight = true;
  const invoiceRevisions = Object.fromEntries(lines.map(line => [line.receiptKey, sharedInvoiceEdits.get(line.receiptKey)?.revision ?? null]));
  updateSectionHeaders();
  showStatus('uploading', `Creating ${BUCKET_LABEL[bucket]} draft and attaching ${lines.length} receipt(s)...`);
  try {
    lines.forEach(normaliseLineForSection);
    const pagePlanSeed = pushPayloadForLines(bucket, reference, lines);
    btn.textContent = 'Reading pages…';
    const pagePlan = await buildReceiptPdfPlan(pagePlanSeed, {
      statusPrefix: 'Preparing receipt page references',
    });
    btn.textContent = 'Optimising PDF…';
    const compiledReceipts = await compileReceiptsPdfInBrowser(pagePlanSeed, pagePlan);
    const optimisedPdfName = safeReceiptBundleName(pagePlanSeed);
    btn.textContent = 'Pushing…';
    const payload = pushPayloadForLines(bucket, reference, lines, pagePlan.pageRefs);
    payload.invoiceRevisions = invoiceRevisions;
    try {
      payload.receiptPdf = await receiptPdfUploadPayload(
        compiledReceipts.blob,
        optimisedPdfName,
        compiledReceipts.warnings,
      );
    } catch (pdfErr) {
      payload.receiptPdfWarning = pdfErr instanceof Error ? pdfErr.message : String(pdfErr);
    }
    const res = await fetch(`${API_BASE}/xero/invoices/push`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);

    const attachments = Array.isArray(data.attachments) ? data.attachments : [];
    const warnings = [
      ...(Array.isArray(data.warnings) ? data.warnings : []),
      ...(payload.receiptPdfWarning ? [`Optimised receipt PDF was not sent to Xero: ${payload.receiptPdfWarning}`] : []),
    ];
    const attachedCount = attachments.filter((a) => a.status === 'attached').length;
    if (data.allAttached === false) {
      showStatus('error', `Draft bill ${data.invoiceNumber || ''} created, but not all receipts were attached — items kept in the tab for retry (see notes).`);
    } else {
      showStatus('success', `Created draft bill ${data.invoiceNumber || ''} (${attachedCount} receipts attached).`);
    }
    showSectionPushResult(bucket, data, warnings, payload);

    try {
      await refreshInvoicesView({ showLoading: false, reloadClaims: false });
      showSectionPushResult(bucket, data, warnings, payload);
    } catch (refreshErr) {
      showStatus(
        'error',
        `Draft created, but refreshing the list failed — reload before pushing again: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`,
      );
    }
  } catch (err) {
    showStatus('error', `Push failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    invoicePushInFlight = false;
    updateSectionHeaders();
  }
}

// Renders into every [data-xero-status] element: the Invoices bar and the
// Xero section of the Settings dialog share the same status and controls.
function renderXeroStatus(html) {
  xeroStatusEls.forEach((el) => {
    el.innerHTML = html;
    el.querySelector('.xero-disconnect-btn')?.addEventListener('click', disconnectXero);
    el.querySelector('.xero-connect-btn')?.addEventListener('click', connectXero);
  });
}

export async function loadXeroStatus() {
  try {
    const res = await fetch(`${API_BASE}/xero/status`, { headers: authHeaders() });
    const data = await res.json();
    xeroConnected = Boolean(data.connected);
    if (xeroConnected) {
      renderXeroStatus(`Connected to <strong>${escapeHtml(data.tenantName || 'Xero')}</strong><button type="button" class="link-button xero-disconnect-btn">disconnect</button>`);
      loadXeroMeta();
      loadXeroBillLines();
    } else {
      renderXeroStatus('Not connected to Xero. <button type="button" class="btn-primary btn-connect xero-connect-btn">Connect Xero</button>');
    }
  } catch (err) {
    xeroStatusEls.forEach((el) => {
      el.textContent = 'Could not check Xero status.';
    });
  }
}

async function loadXeroMeta() {
  try {
    const res = await fetch(`${API_BASE}/xero/meta`, { headers: authHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.accounts) && data.accounts.length) {
      xeroAccounts = data.accounts.map((a) => ({ code: a.code, name: a.name }));
    }
    if (Array.isArray(data.taxRates) && data.taxRates.length) {
      xeroTaxTypes = data.taxRates.map((t) => ({ taxType: t.taxType, name: t.name || t.taxType }));
    }
    if (invoicesActive) renderInvoiceEditor();
  } catch (_err) {
    /* keep fallback accounts */
  }
}

// Past claim bills teach the default accounts and tax codes. Read once per
// page load: new bills only hold lines that have left the editor.
async function loadXeroBillLines() {
  if (xeroBillLines) return;
  try {
    const res = await fetch(`${API_BASE}/xero/bill-lines`, { headers: authHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    if (!Array.isArray(data.lines) || xeroBillLines) return;
    xeroBillLines = data.lines;
  } catch (_err) {
    return; // hand-picked accounts on receipts still teach the defaults
  }
  // A load in progress rebuilds the lines itself when it finishes.
  if (invoicesLoading || invoiceLoadingRequests || !receiptsData.length) return;
  commitActiveInvoiceEdit();
  buildInvoiceLines();
  if (invoicesActive) renderInvoiceEditor();
}

async function connectXero() {
  try {
    const res = await fetch(`${API_BASE}/xero/connect`, { method: 'POST', headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.authorizeUrl) throw new Error(data.error || `HTTP ${res.status}`);
    window.location.href = data.authorizeUrl;
  } catch (err) {
    showStatus('error', `Could not start Xero connect: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function disconnectXero() {
  await fetch(`${API_BASE}/xero/disconnect`, { method: 'POST', headers: authHeaders() });
  await loadXeroStatus();
}

export function isInvoicesPath(pathname = location.pathname) {
  return pathname === INVOICES_PATH || pathname === INVOICES_PATH + '/';
}

function updateModeNav(activeInvoices) {
  if (navClaims) {
    navClaims.classList.toggle('active', !activeInvoices);
    if (!activeInvoices) navClaims.setAttribute('aria-current', 'page');
    else navClaims.removeAttribute('aria-current');
  }
  if (navInvoices) {
    navInvoices.classList.toggle('active', activeInvoices);
    if (activeInvoices) navInvoices.setAttribute('aria-current', 'page');
    else navInvoices.removeAttribute('aria-current');
  }
}

function updateAppTitle(invoices) {
  document.title = invoices ? 'Invoices · This Claimer' : 'Claims · This Claimer';
}

export function navigateToMode(invoices, { replace = false, refresh = true } = {}) {
  const targetPath = invoices ? INVOICES_PATH : '/';
  const state = { mode: invoices ? 'invoices' : 'claims' };
  if (replace) {
    history.replaceState(state, '', targetPath);
  } else if (location.pathname !== targetPath) {
    history.pushState(state, '', targetPath);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  showInvoicesView(invoices, { refresh });
}

export function showInvoicesView(show, { refresh = true } = {}) {
  if (show) {
    clearSelection();
  }
  if (invoicesActive && !show) closePreview();
  invoicesActive = show;
  document.body.classList.toggle('invoices-active', show);
  if (claimsView) claimsView.hidden = show;
  invoicesView.hidden = !show;
  updateModeNav(show);
  updateAppTitle(show);
  if (show) {
    closeActiveInvoiceEdit({ commit: true });
    loadXeroStatus();
    if (refresh && getAuthToken()) {
      refreshInvoicesView({ showLoading: true });
    } else if (!refresh && invoiceLines.length === 0) {
      // The initial route reuses the shared page load rather than fetching a
      // second time. Still show progress until that data is rendered.
      setInvoicesLoading(true);
    }
  } else {
    closeActiveInvoiceEdit({ commit: true });
  }
}

export function initInvoices() {
  setOnReadyClaimsChange(async () => {
    closeActiveInvoiceEdit({ commit: claimsDataBackend === getClaimsBackend() });
    // Initial load and explicit Refresh reconcile the shared snapshot themselves.
    // Background rebuilds must not race those reads or an in-flight review save.
    if (invoicesLoading || invoiceLoadingRequests) return;
    await invoiceSyncPromise;
    if (invoicesLoading || invoiceLoadingRequests) return;
    // Preview actions capture a line too; discard them before replacing the model.
    if (invoicesActive) closePreview();
    receiptsData.forEach(receipt => {
      if (!sharedInvoiceEdits.has(receipt.key)) {
        sharedInvoiceEdits.set(receipt.key, receipt.invoiceEdits || { revision: null, lines: {} });
      }
    });
    buildInvoiceLines();
    if (invoicesActive) renderInvoiceEditor();
  });
  window.addEventListener('claims-backend-change', (event) => {
    closeActiveInvoiceEdit({ commit: false });
    invoiceLines = [];
    updateInvoicesNavBadge();
    if (event.detail?.loaded) buildInvoiceLines();
    if (invoicesActive) renderInvoiceEditor();
  });

  document.querySelectorAll('.app-nav-link').forEach((link) => {
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      navigateToMode(link.dataset.mode === 'invoices');
    });
  });

  window.addEventListener('popstate', () => {
    showInvoicesView(isInvoicesPath());
  });
  invoicesRefreshBtn.addEventListener('click', async () => {
    await refreshInvoicesView({ showLoading: true });
    loadXeroStatus();
  });

  detectGstBtn.addEventListener('click', async () => {
    detectGstBtn.disabled = true;
    let tagged = 0;
    let failed = 0;
    showStatus('uploading', 'Detecting GST…');
    try {
      for (let round = 0; round < 30; round++) {
        showStatus('uploading', `Detecting GST… (${tagged} tagged)`);
        const response = await fetch(`${API_BASE}/gst-tags/pending?limit=8`, {
          method: 'POST',
          headers: authHeaders(),
        });
        if (response.status === 401) {
          showPasswordPrompt(
            tagged
              ? `GST detection stopped after ${tagged} tagged. Sign in and try again.`
              : 'GST detection stopped. Sign in and try again.',
          );
          return;
        }
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.error || `GST tagging failed (${response.status})`);
        }
        const result = await response.json();
        tagged += result.tagged;
        failed += result.failed;
        if (result.remaining <= 0 || result.processed === 0 || result.tagged === 0) break;
      }
      showStatus(
        failed ? 'error' : 'success',
        failed
          ? `GST detection finished: ${tagged} tagged, ${failed} failed.`
          : `GST detection finished: ${tagged} tagged.`,
      );
      await refreshInvoicesView({ showLoading: false, reloadClaims: false });
    } catch (error) {
      showStatus('error', 'Detect GST failed. Try again.');
      console.error('GST detection failed', error);
    } finally {
      detectGstBtn.disabled = false;
    }
  });
}
