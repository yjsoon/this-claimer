import { config } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

// Read-only health check of open claims against uploaded receipts. It never
// writes to the worker, the claims backend, Gmail or Xero.

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env'), quiet: true });

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATE_GAP_DAYS = 7;
// Card FX on a USD receipt lands between the day rate and about 3.25% above
// it; allow a little either side for posting-date rate drift.
const FX_LOW = 0.99;
const FX_HIGH = 1.05;

interface Receipt {
  key: string;
  originalName?: string;
  receiptDate?: string;
  detectedReceiptDate?: string;
  taggedAmount?: number;
  taggedCurrency?: string;
  taggedAmountSgdApprox?: number;
  taggedStatus?: string;
  taggedError?: string;
  taggedVendor?: string;
  taggedGstShown?: boolean;
  linkedClaimIds: string[];
  xeroPendingInvoiceNumber?: string | null;
  xeroInvoiceId?: string | null;
}

interface Claim {
  id: string;
  date: string;
  amount: number;
  payee: string;
  description: string;
  accountName?: string;
  cleared?: string;
  needsConfirmation?: boolean;
  sourceUrl?: string;
  linkedReceipts?: Receipt[];
}

interface Report {
  sinceDate: string;
  summary: { todoClaimCount: number; receiptScanTruncated: boolean };
  missingReceiptClaims: Claim[];
  linkedClaims: Claim[];
  unlinkedReceipts: Receipt[];
}

interface HistoryEntry {
  receiptKey: string;
  at: string;
  action: string;
  actor: string;
  client: string;
  details: { changes?: Record<string, [string | null, string | null]>; metadata?: Record<string, string> };
}

interface Finding {
  claim?: Claim;
  receipt?: Receipt;
  note: string;
}

function parseArgs(argv: string[]) {
  const args = { backend: 'howmuch', sinceDate: '', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--backend') args.backend = argv[++i];
    else if (arg === '--since-date') args.sinceDate = argv[++i];
    else if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run check:claims -- [--backend howmuch|ynab] [--since-date YYYY-MM-DD] [--json]

Read-only check of open claims and receipts. Lists claims without receipts,
transfers counted twice, receipts whose amount or date don't match their claim,
estimated FX amounts, receipts the AI couldn't read, and unlinked receipts.
Claims without a receipt also say when a receipt was unlinked from them or
deleted, and by whom, from the worker's change history.`);
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (args.backend !== 'howmuch' && args.backend !== 'ynab') throw new Error('--backend must be howmuch or ynab');
  if (args.sinceDate && !ISO_DATE_RE.test(args.sinceDate)) throw new Error('--since-date must be YYYY-MM-DD');
  return args;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name} (set it in the environment or the repo-root .env)`);
  return value;
}

function accessHeaders(): Record<string, string> {
  const id = process.env.CF_ACCESS_CLIENT_ID?.trim();
  const secret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
  return id && secret && !id.startsWith('your-')
    ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret }
    : {};
}

function dayGap(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

function money(value: number | undefined, currency = 'S$'): string {
  return value == null || !Number.isFinite(Number(value)) ? '?' : `${currency}${Number(value).toFixed(2)}`;
}

function receiptAmount(receipt: Receipt): string {
  if (receipt.taggedCurrency && receipt.taggedCurrency !== 'SGD') {
    return `${receipt.taggedCurrency} ${Number(receipt.taggedAmount).toLocaleString('en-SG')}`;
  }
  return money(receipt.taggedAmount);
}

function receiptName(receipt: Receipt): string {
  return receipt.originalName || receipt.key;
}

function claimLabel(claim: Claim): string {
  return `${claim.date} ${money(claim.amount)} ${claim.description.slice(0, 70)}${claim.accountName ? ` [${claim.accountName}]` : ''}`;
}

// Both legs of one transfer, each listed as its own claim: each leg's payee
// names the other leg's account and they share a date and amount.
function findDoubleCounted(claims: Claim[]): Array<[Claim, Claim]> {
  const pairs: Array<[Claim, Claim]> = [];
  claims.forEach((a, i) => claims.slice(i + 1).forEach((b) => {
    if (a.date === b.date && Math.abs(a.amount - b.amount) < 0.005
      && a.payee === `Transfer : ${b.accountName}` && b.payee === `Transfer : ${a.accountName}`) {
      pairs.push([a, b]);
    }
  }));
  return pairs;
}

function checkLinkedClaim(claim: Claim): Finding[] {
  const findings: Finding[] = [];
  const receipts = claim.linkedReceipts || [];

  for (const receipt of receipts) {
    if (receipt.taggedStatus !== 'ok') {
      const reason = receipt.taggedError ? `: ${receipt.taggedError.slice(0, 90)}` : '';
      findings.push({ claim, receipt, note: `AI hasn't read this receipt (status ${receipt.taggedStatus || 'not run'}${reason})` });
    }
    const date = receipt.receiptDate || receipt.detectedReceiptDate;
    if (date && dayGap(date, claim.date) > MAX_DATE_GAP_DAYS) {
      findings.push({ claim, receipt, note: `receipt dated ${date}, ${dayGap(date, claim.date)} days from the charge` });
    }
  }

  const tagged = receipts.filter((receipt) => receipt.taggedStatus === 'ok' && Number.isFinite(Number(receipt.taggedAmount)));
  if (tagged.length !== receipts.length || tagged.length === 0) return findings;

  const shared = tagged.some((receipt) => receipt.linkedClaimIds.length > 1);
  const allSgd = tagged.every((receipt) => !receipt.taggedCurrency || receipt.taggedCurrency === 'SGD');
  const allUsd = tagged.every((receipt) => receipt.taggedCurrency === 'USD' && Number.isFinite(Number(receipt.taggedAmountSgdApprox)));
  const amounts = tagged.map(receiptAmount).join(' + ');

  if (allSgd) {
    const total = tagged.reduce((sum, receipt) => sum + Number(receipt.taggedAmount), 0);
    if (shared ? claim.amount > total + 0.01 : Math.abs(total - claim.amount) > 0.01) {
      findings.push({ claim, note: `receipt shows ${amounts}, claim is ${money(claim.amount)}${shared ? ' (receipt shared with other claims)' : ''}` });
    }
  } else if (allUsd) {
    const sgd = tagged.reduce((sum, receipt) => sum + Number(receipt.taggedAmountSgdApprox), 0);
    const ratio = claim.amount / sgd;
    if (!shared && (ratio < FX_LOW || ratio > FX_HIGH)) {
      findings.push({ claim, note: `receipt shows ${amounts} (about ${money(sgd)} at the day rate), claim is ${money(claim.amount)}, ${((ratio - 1) * 100).toFixed(1)}% off` });
    }
  } else {
    findings.push({ claim, note: `receipt shows ${amounts}; check the SGD amount by hand` });
  }
  return findings;
}

function claimIdsIn(json: string | null | undefined, single?: string | null): string[] {
  try {
    const ids = JSON.parse(json || '[]');
    if (Array.isArray(ids) && ids.length) return ids.map(String);
  } catch { /* fall through to the single id */ }
  return single ? [single] : [];
}

// When a receipt was unlinked from a claim, or deleted while linked to it.
// Returns lines such as "receipt x.pdf unlinked 2026-10-02 by web app".
function lostReceipts(history: HistoryEntry[], claimId: string): string[] {
  return history.flatMap((entry) => {
    const before = entry.action === 'delete'
      ? claimIdsIn(entry.details.metadata?.linkedClaimIds, entry.details.metadata?.linkedClaimId)
      : claimIdsIn(entry.details.changes?.linkedClaimIds?.[0], entry.details.changes?.linkedClaimId?.[0]);
    const after = entry.action === 'delete' ? [] : claimIdsIn(entry.details.changes?.linkedClaimIds?.[1]);
    if (!before.includes(claimId) || after.includes(claimId)) return [];
    const who = entry.actor === 'password holder' ? entry.client : `${entry.actor} (${entry.client})`;
    const verb = entry.action === 'delete' ? 'deleted' : 'unlinked';
    return [`receipt ${entry.receiptKey} ${verb} ${entry.at.slice(0, 16).replace('T', ' ')} UTC by ${who}`];
  });
}

async function fetchLossHistory(baseUrl: string, sinceDate: string): Promise<HistoryEntry[] | null> {
  // Links change after the charge, so look a little before the claims window.
  const since = new Date(Date.parse(`${sinceDate}T00:00:00Z`) - 30 * 86_400_000).toISOString();
  const url = new URL(`${baseUrl}/history`);
  url.searchParams.set('action', 'link,unlink,delete');
  url.searchParams.set('since', since);
  url.searchParams.set('limit', '500');
  const response = await fetch(url, { headers: { ...accessHeaders(), 'X-Auth-Token': requiredEnv('R2_PASSWORD') } });
  // A worker without the history API yet: report without it.
  if (!response.ok) return null;
  return ((await response.json()) as { entries: HistoryEntry[] }).entries;
}

function printSection(title: string, findings: Finding[]) {
  console.log(`\n## ${title} (${findings.length})`);
  if (findings.length === 0) {
    console.log('(none)');
    return;
  }
  findings.forEach((finding, index) => {
    const parts = [
      finding.claim ? claimLabel(finding.claim) : undefined,
      finding.receipt ? `receipt ${receiptName(finding.receipt)}` : undefined,
      finding.note,
    ].filter(Boolean);
    console.log(`${index + 1}. ${parts.join('\n   ')}`);
    if (finding.claim?.sourceUrl) console.log(`   ${finding.claim.sourceUrl}`);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = requiredEnv('R2_WORKER_URL').replace(/\/+$/, '');
  const url = new URL(`${baseUrl}/agent/unclaimed-expenditures`);
  url.searchParams.set('backend', args.backend);
  if (args.sinceDate) url.searchParams.set('since_date', args.sinceDate);

  const response = await fetch(url, { headers: { ...accessHeaders(), 'X-Auth-Token': requiredEnv('R2_PASSWORD') } });
  if (!response.ok) throw new Error(`GET ${url.pathname} failed: ${response.status} ${await response.text()}`);
  const report = await response.json() as Report;

  const history = await fetchLossHistory(baseUrl, report.sinceDate);
  const allClaims = [...report.linkedClaims, ...report.missingReceiptClaims];
  const doubleCounted = findDoubleCounted(allClaims);
  const pairedIds = new Set(doubleCounted.flat().map((claim) => claim.id));
  const coveredByOtherLeg = new Set(doubleCounted
    .filter(([a, b]) => (a.linkedReceipts?.length || 0) + (b.linkedReceipts?.length || 0) > 0)
    .flat()
    .map((claim) => claim.id));

  const sections: Record<string, Finding[]> = {
    'Claims without a receipt': report.missingReceiptClaims
      .filter((claim) => !coveredByOtherLeg.has(claim.id))
      .map((claim) => ({
        claim,
        note: [
          pairedIds.has(claim.id) ? 'other leg of the same transfer is also listed' : 'no receipt linked',
          ...lostReceipts(history || [], claim.id),
        ].join('; '),
      })),
    'Transfers listed as two claims (claim only one leg)': doubleCounted.map(([a, b]) => ({
      claim: a,
      note: `same charge as ${claimLabel(b)}`,
    })),
    'Receipt and claim disagree': report.linkedClaims.flatMap(checkLinkedClaim),
    // HowMuch's "to confirm" flag when sent; otherwise an estimate note on a
    // charge the bank hasn't reconciled (a reconciled one has the posted amount).
    'Amounts still estimated from a foreign currency': allClaims
      .filter((claim) => typeof claim.needsConfirmation === 'boolean'
        ? claim.needsConfirmation
        : claim.cleared !== 'reconciled' && /TODO adjust|SGD est\.|\best\.? from\b/i.test(claim.description))
      .map((claim) => ({ claim, note: 'replace the estimate with the posted SGD amount' })),
    'Receipts not linked to any open claim': report.unlinkedReceipts.map((receipt) => ({
      receipt,
      note: [
        `${receipt.receiptDate || receipt.detectedReceiptDate || 'no date'} ${receiptAmount(receipt)} ${receipt.taggedVendor || ''}`.trim(),
        receipt.xeroPendingInvoiceNumber && !receipt.xeroInvoiceId
          ? `started on Xero bill "${receipt.xeroPendingInvoiceNumber}" but never marked claimed`
          : '',
      ].filter(Boolean).join('; '),
    })),
  };

  if (args.json) {
    console.log(JSON.stringify({ sinceDate: report.sinceDate, openClaims: report.summary.todoClaimCount, sections }, null, 2));
    return;
  }

  const problems = Object.values(sections).reduce((sum, findings) => sum + findings.length, 0);
  console.log(`Open claims since ${report.sinceDate}: ${report.summary.todoClaimCount} (${args.backend})`);
  console.log(`Things to look at: ${problems}`);
  if (report.summary.receiptScanTruncated) console.log('Warning: the receipt scan was truncated, so some receipts were not checked.');
  if (!history) console.log('Note: the worker has no change history yet, so lost receipt links are not shown.');
  Object.entries(sections).forEach(([title, findings]) => printSection(title, findings));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
