// Default Xero account for an invoice line. Past choices win: lines whose
// account was picked by hand and lines on earlier Xero bills. A line that looks
// like none of them falls back to keyword hints, then Computer Software.
// Pure (no DOM), so scripts can replay it against real data.

export const FALLBACK_ACCOUNT_CODE = '463';

const OVERSEAS_TRAVEL_RE = /\b(flight|airline|airlines|airways|hotel|airbnb|agoda|booking\.com)\b/i;

// First match wins, so transport and "for class" cues come before the
// product keywords they often appear with ("Grab to IMDA Vibe", "Claude for class").
const ACCOUNT_HINTS = [
  { code: '451', re: /\b(grab|gojek|gocar|taxi|cab|comfort|cdg|zig|ez-?link|simplygo|mrt|bus|transport|ride|fare|tada|ryde)\b/i },
  { code: '452', re: OVERSEAS_TRAVEL_RE },
  { code: '320', re: /\b(class|classes|course|workshop|students?|imda vibe|vibe)\b/i },
  { code: '412', re: /\b(acra|bizfile|lawyer|legal|accounting|audit|corppass)\b/i },
  { code: '420', re: /\b(lunch|dinner|breakfast|meal|food|foodpanda|grabfood|deliveroo|restaurant|cafe|coffee|pizza|mcdonald'?s|kfc|bakery|catering|refreshments|snacks?|fairprice|cold storage|sheng siong|giant|don don donki)\b/i },
  { code: '464', re: /\b(hardware|cable|adapter|charger|keyboard|mouse|monitor|case|ipad|iphone|macbook|imac|mac mini|airpods|laptop|ssd|usb|dongle|battery|webcam|headphones?)\b/i },
  { code: '460', re: /\b(book|books|magazine|journal|ebook|kindle)\b/i },
  { code: '456', re: /\b(print|printing|namecards?|name cards?)\b/i },
  { code: '400', re: /\b(ads|advertising|ad spend|marketing|sponsored)\b/i },
  { code: '465', re: /\b(hosting|dreamhost|vercel|netlify|digitalocean|aws|domain|dns)\b/i },
  { code: '467', re: /\b(phone|mobile|telco|singtel|starhub|m1|internet|broadband|data plan|sim)\b/i },
  { code: '463', re: /\b(subscription|software|saas|app|ai|api|github|openai|chatgpt|claude|anthropic|lovable|figma|notion|adobe|cloud)\b/i },
];

// Words that say nothing about the account: memo boilerplate, FX notes,
// HowMuch's transfer payee and card names.
const STOP_WORDS = new Set(`
  a an and the for to from of in on at by with via after before is it my our
  usd sgd idr myr eur gbp jpy fx adjust adjusted using check rate update todo est
  transfer work refundables refundable payment paid receipt invoice remark
  pte ltd llc inc incorporated pbc co sg com www https http us
  trust cashback citi smrt rewards hsbc live maybank mine uob evol dbs ocbc amex visa card
`.split(/\s+/).filter(Boolean));

export function accountGuessTokens(text) {
  return [...new Set(String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length > 1 && !/^\d+$/.test(token) && !STOP_WORDS.has(token)))];
}

export function keywordAccountCode(text) {
  const hay = String(text || '');
  return ACCOUNT_HINTS.find(hint => hint.re.test(hay))?.code || null;
}

// examples: [{ text, accountCode, weight }]. Rare shared words count for more
// than common ones, so "Lovable credits for IMDA Vibe" follows earlier
// IMDA Vibe lines rather than every Lovable line.
export function buildAccountModel(examples) {
  const docs = examples
    .map(example => ({ tokens: accountGuessTokens(example.text), accountCode: example.accountCode, weight: example.weight || 1 }))
    .filter(doc => doc.tokens.length && doc.accountCode);
  const docFrequency = new Map();
  docs.forEach(doc => doc.tokens.forEach(token => docFrequency.set(token, (docFrequency.get(token) || 0) + 1)));
  const idf = token => Math.log(1 + docs.length / (docFrequency.get(token) || 0.5));
  docs.forEach((doc) => {
    doc.norm = Math.sqrt(doc.tokens.reduce((sum, token) => sum + idf(token) ** 2, 0));
  });
  return { docs, idf };
}

const MIN_SIMILARITY = 0.3;
const NEIGHBOURS = 5;

export function learnedAccountCode(model, text) {
  if (!model?.docs.length) return null;
  const tokens = accountGuessTokens(text);
  if (!tokens.length) return null;
  const query = new Set(tokens);
  const queryNorm = Math.sqrt(tokens.reduce((sum, token) => sum + model.idf(token) ** 2, 0));
  const neighbours = model.docs
    .map((doc) => {
      const shared = doc.tokens.reduce((sum, token) => sum + (query.has(token) ? model.idf(token) ** 2 : 0), 0);
      return { doc, similarity: shared / (doc.norm * queryNorm) };
    })
    .filter(item => item.similarity >= MIN_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, NEIGHBOURS);
  if (!neighbours.length) return null;
  const scores = new Map();
  neighbours.forEach(({ doc, similarity }) => {
    scores.set(doc.accountCode, (scores.get(doc.accountCode) || 0) + similarity * doc.weight);
  });
  return [...scores].sort((a, b) => b[1] - a[1])[0][0];
}

// HowMuch reports most claims as "Transfer : Work Refundables", so the
// receipt's vendor and purpose carry the signal the payee doesn't.
export function lineGuessText({ vendor, payee, description, purpose }) {
  const realPayee = /^\s*transfer\s*:/i.test(payee || '') ? '' : payee;
  return [vendor, realPayee, description, purpose].filter(Boolean).join(' ');
}

// Learns from accounts picked by hand on any receipt (billed or not), accounts
// lines were pushed to Xero with, and lines on earlier Xero claim bills.
// Reviewing a line without editing or pushing it is not evidence.
export function accountExamples(receipts, xeroBillLines = []) {
  const examples = [];
  receipts.forEach((receipt) => {
    const lines = receipt.invoiceEdits?.lines || {};
    const pushed = receipt.invoiceEdits?.xero || {};
    new Set([...Object.keys(lines), ...Object.keys(pushed)]).forEach((id) => {
      const edit = lines[id] || {};
      // A hand pick corrects a default; an account submitted unchanged confirms one.
      const accountCode = edit.accountCode || (pushed[id]?.invoiceID && pushed[id].accountCode);
      if (!accountCode) return;
      examples.push({
        text: lineGuessText({
          vendor: receipt.taggedVendor,
          description: edit.description || receipt.linkedClaimDescription,
          purpose: receipt.taggedPurpose,
        }),
        accountCode,
        weight: edit.accountCode ? 2 : 1,
      });
    });
  });
  const receiptsByBill = new Map();
  receipts.forEach((receipt) => {
    if (!receipt.xeroInvoiceId) return;
    if (!receiptsByBill.has(receipt.xeroInvoiceId)) receiptsByBill.set(receipt.xeroInvoiceId, []);
    receiptsByBill.get(receipt.xeroInvoiceId).push(receipt);
  });
  xeroBillLines.forEach((line) => {
    if (!line?.accountCode || !line.description) return;
    const lower = line.description.toLowerCase();
    const receipt = (receiptsByBill.get(line.invoiceID) || []).find(candidate => (
      [candidate.linkedClaimDescription, candidate.taggedPurpose]
        .some(text => text && lower.startsWith(text.toLowerCase()))
    ));
    examples.push({
      text: lineGuessText({ vendor: receipt?.taggedVendor, description: line.description, purpose: receipt?.taggedPurpose }),
      accountCode: line.accountCode,
      weight: 1,
    });
  });
  return examples;
}

// A Grab ride is local or overseas by where it was paid, not by which past
// ride it resembles, so the currency settles 451 against 452.
export function guessAccountCode(text, model = null, currency = 'SGD') {
  const code = learnedAccountCode(model, text) || keywordAccountCode(text) || FALLBACK_ACCOUNT_CODE;
  if (code !== '451' && code !== '452') return code;
  const foreign = !['SGD', 'UNKNOWN', ''].includes(String(currency || 'SGD').toUpperCase());
  return foreign || OVERSEAS_TRAVEL_RE.test(text) ? '452' : '451';
}
