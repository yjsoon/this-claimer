// Default Xero account and tax code for an invoice line. Past lines win, by
// vendor and description: lines edited by hand, lines pushed to Xero, and
// lines on earlier Xero claim bills. A line that looks like none of them falls
// back to keyword hints, then Computer Software, for its account, and to the
// receipt's printed GST for its tax code.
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

// examples: [{ text, label, weight }], where the label is an account code or a
// tax code. Rare shared words count for more than common ones, so "Lovable
// credits for IMDA Vibe" follows earlier IMDA Vibe lines rather than every
// Lovable line.
export function buildGuessModel(examples) {
  const docs = examples
    .map(example => ({ ...example, tokens: accountGuessTokens(example.text), weight: example.weight || 1 }))
    .filter(doc => doc.tokens.length && doc.label);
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

// The past lines most like this one, among those keep() accepts.
function nearestDocs(model, text, keep = () => true) {
  if (!model?.docs.length) return [];
  const tokens = accountGuessTokens(text);
  if (!tokens.length) return [];
  const query = new Set(tokens);
  const queryNorm = Math.sqrt(tokens.reduce((sum, token) => sum + model.idf(token) ** 2, 0));
  return model.docs
    .filter(keep)
    .map((doc) => {
      const shared = doc.tokens.reduce((sum, token) => sum + (query.has(token) ? model.idf(token) ** 2 : 0), 0);
      const similarity = shared / (doc.norm * queryNorm);
      return { doc, similarity, score: similarity * doc.weight };
    })
    .filter(item => item.similarity >= MIN_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, NEIGHBOURS);
}

const totalScore = items => items.reduce((sum, item) => sum + item.score, 0);

// The label with the most weighted votes among the nearest past lines.
function votedLabel(neighbours) {
  const scores = new Map();
  neighbours.forEach(({ doc, score }) => scores.set(doc.label, (scores.get(doc.label) || 0) + score));
  return [...scores].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

function learnedLabel(model, text) {
  return votedLabel(nearestDocs(model, text));
}

// HowMuch reports most claims as "Transfer : Work Refundables", so the
// receipt's vendor and purpose carry the signal the payee doesn't.
export function lineGuessText({ vendor, payee, description, purpose }) {
  const realPayee = /^\s*transfer\s*:/i.test(payee || '') ? '' : payee;
  return [vendor, realPayee, description, purpose].filter(Boolean).join(' ');
}

// New lines are guessed from the claim's own description, so a line keeps it
// next to a rewritten one: "Lunch for Swift helpers" still teaches "The Wok People".
function savedLineText(receipt, edit) {
  return lineGuessText({
    vendor: receipt.taggedVendor,
    description: [receipt.linkedClaimDescription, edit.description].filter(Boolean).join(' '),
    purpose: receipt.taggedPurpose,
  });
}

// Past lines teach by their descriptions as well as their vendor: lines edited
// on any receipt (billed or not), lines pushed to Xero, and lines on earlier
// Xero claim bills, joined to their receipt when the description shows which.
function pastLines(receipts, xeroBillLines) {
  const past = [];
  receipts.forEach((receipt) => {
    const lines = receipt.invoiceEdits?.lines || {};
    const pushed = receipt.invoiceEdits?.xero || {};
    new Set([...Object.keys(lines), ...Object.keys(pushed)]).forEach((id) => {
      const edit = lines[id] || {};
      past.push({ receipt, edit, pushed: pushed[id]?.invoiceID ? pushed[id] : null, text: savedLineText(receipt, edit) });
    });
  });
  const receiptsByBill = new Map();
  receipts.forEach((receipt) => {
    if (!receipt.xeroInvoiceId) return;
    if (!receiptsByBill.has(receipt.xeroInvoiceId)) receiptsByBill.set(receipt.xeroInvoiceId, []);
    receiptsByBill.get(receipt.xeroInvoiceId).push(receipt);
  });
  xeroBillLines.forEach((line) => {
    if (!line?.description) return;
    const lower = line.description.toLowerCase();
    const receipt = (receiptsByBill.get(line.invoiceID) || []).find(candidate => (
      [candidate.linkedClaimDescription, candidate.taggedPurpose,
        ...Object.values(candidate.invoiceEdits?.lines || {}).map(edit => edit.description)]
        .some(text => text && lower.startsWith(text.toLowerCase()))
    ));
    past.push({
      receipt,
      billLine: line,
      text: lineGuessText({ vendor: receipt?.taggedVendor, description: line.description, purpose: receipt?.taggedPurpose }),
    });
  });
  return past;
}

// A hand pick corrects a default; an account submitted unchanged confirms one.
// Reviewing a line without editing or pushing it is not evidence.
export function accountExamples(receipts, xeroBillLines = []) {
  return pastLines(receipts, xeroBillLines).map(({ edit, pushed, billLine, text }) => ({
    text,
    label: billLine ? billLine.accountCode : edit.accountCode || pushed?.accountCode,
    weight: edit?.accountCode ? 2 : 1,
  })).filter(example => example.label);
}

const TAX_TYPES = ['INPUTY24', 'NRINPUT', 'OPINPUT'];

const isForeignCurrency = currency => !['SGD', 'UNKNOWN', ''].includes(String(currency || 'SGD').toUpperCase());

// Tax codes learn from codes set by hand and from tax codes on Xero claim
// bills, which already hold every pushed line. Each example remembers whether
// it overruled its receipt's printed-GST read; a bill line not traced to its
// receipt never counts as overruling one.
export function taxExamples(receipts, xeroBillLines = []) {
  return pastLines(receipts, xeroBillLines).map(({ receipt, edit, billLine, text }) => {
    const taxType = billLine ? billLine.taxType : edit.taxType;
    return {
      text,
      label: TAX_TYPES.includes(taxType) ? taxType : null,
      weight: edit?.taxType ? 2 : 1,
      foreign: isForeignCurrency(receipt?.taggedCurrency),
      overruledReceipt: Boolean(receipt) && (taxType === 'INPUTY24') !== (receipt.taggedGstShown === true),
    };
  }).filter(example => example.label);
}

const CLEAR_SHARE = 2 / 3;

// The tax code clear past lines give this line, or null to follow the receipt.
// Only lines paid in the same kind of currency count, since SGD and foreign
// charges take different non-GST codes. They switch the receipt's printed-GST
// read only when they overruled their own receipts the same way: Singtel bills
// print GST but are claimed without it, and The Wok People's receipts print
// none but are claimed with it. Lines that merely agreed with their receipts,
// like most Anthropic ones, leave a different receipt to decide.
export function learnedTaxType(model, text, { currency, receiptShowsGst }) {
  const foreign = isForeignCurrency(currency);
  const neighbours = nearestDocs(model, text, doc => doc.foreign === foreign);
  const label = votedLabel(neighbours);
  if (!label) return null;
  const voters = neighbours.filter(item => item.doc.label === label);
  if (totalScore(voters) < CLEAR_SHARE * totalScore(neighbours)) return null;
  if ((label === 'INPUTY24') === receiptShowsGst) return label;
  const overrulers = voters.filter(item => item.doc.overruledReceipt);
  return totalScore(overrulers) >= CLEAR_SHARE * totalScore(voters) ? label : null;
}

// A Grab ride is local or overseas by where it was paid, not by which past
// ride it resembles, so the currency settles 451 against 452.
export function guessAccountCode(text, model = null, currency = 'SGD') {
  const code = learnedLabel(model, text) || keywordAccountCode(text) || FALLBACK_ACCOUNT_CODE;
  if (code !== '451' && code !== '452') return code;
  return isForeignCurrency(currency) || OVERSEAS_TRAVEL_RE.test(text) ? '452' : '451';
}
