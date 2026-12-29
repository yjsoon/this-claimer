// Default invoice accounts: past picks and Xero bill lines win, then keywords.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const {
    accountExamples, buildGuessModel, guessAccountCode, learnedTaxType, lineGuessText, taxExamples,
  } = await import(
    pathToFileURL(path.join(__dirname, '../src/lib/account-guess.js')).href);
  const picked = (vendor, description, accountCode, extra = {}) => ({
    taggedVendor: vendor, taggedPurpose: '', linkedClaimDescription: description,
    invoiceEdits: { lines: { [`howmuch::${description}`]: { accountCode } } }, ...extra,
  });
  const receipts = [
    picked('Stratechery/Dithering', 'Stratechery', '460'),
    picked('Anthropic, PBC', 'Claude Team subscription for class', '320'),
    picked('Anthropic, PBC', 'Claude Max plan', '463'),
    picked('Grab', 'IDR 42700', '452', { taggedCurrency: 'IDR' }),
    picked('Grab', 'Car Premium ride to Airport', '452'),
    // Reviewed without touching the account is not evidence.
    { taggedVendor: 'Apple', linkedClaimDescription: 'iPhone', invoiceEdits: { lines: { 'howmuch::x': { reviewed: true, reviewedSnapshot: { accountCode: '463' } } } } },
    // Pushed unchanged: the submitted account counts.
    { taggedVendor: 'Padlet', linkedClaimDescription: 'Padlet', invoiceEdits: { lines: {}, xero: { 'howmuch::p': { invoiceID: 'bill-2', accountCode: '422' } } } },
    { key: 'billed.pdf', taggedVendor: 'Leung Ping Graphic & Printing', linkedClaimDescription: 'Namecards', xeroInvoiceId: 'bill-1', invoiceEdits: { lines: {} } },
  ];
  const billLines = [{ invoiceID: 'bill-1', description: 'Namecards — Transfer (2026-01-02)', accountCode: '454' }];
  const model = buildGuessModel(accountExamples(receipts, billLines));
  const guess = (vendor, description, currency = 'SGD', payee = 'Transfer : Work Refundables') =>
    guessAccountCode(lineGuessText({ vendor, payee, description }), model, currency);

  assert.equal(guess('Stratechery/Dithering', 'Stratechery'), '460', 'a past pick beats the "subscription" keyword');
  assert.equal(guess('Anthropic, PBC', 'Claude Max plan renewal'), '463', 'rarer shared words outweigh the shared vendor');
  assert.equal(guess('Anthropic, PBC', 'Claude Team for class'), '320');
  assert.equal(guess('Grab', 'Grab to office'), '451', 'an SGD ride stays local even when past Grab picks were overseas');
  assert.equal(guess('Grab', 'Grab to hotel', 'IDR'), '452');
  // The bill line joins to its receipt, so a new receipt from that vendor follows the account now in Xero.
  assert.equal(guess('Leung Ping Graphic & Printing', 'Stickers'), '454', 'Xero bill lines teach the vendor');
  assert.equal(guess('Apple', 'iPhone 17'), '464', 'an untouched reviewed default teaches nothing');
  assert.equal(guess('Padlet', 'Padlet renewal'), '422', 'an account submitted unchanged teaches the vendor');
  assert.equal(guess('', 'ACRA* annual filing'), '412');
  assert.equal(guess('Pizza Hut Singapore', 'Pizza Hut'), '420');
  assert.equal(guess('Zyx Labs', 'Zyx'), '463', 'unknown vendors fall back to Computer Software');

  // Tax codes: hand picks only, compared with the receipt's own printed-GST read.
  const taxPick = (vendor, description, taxType, gst, extra = {}) => ({
    taggedVendor: vendor, linkedClaimDescription: description, taggedGstShown: gst, taggedCurrency: 'SGD',
    invoiceEdits: { lines: { [`howmuch::${description}`]: { taxType, ...extra.edit } } }, ...extra.receipt,
  });
  const taxModel = buildGuessModel(taxExamples([
    taxPick('Singtel', 'Singtel line', 'NRINPUT', true),
    taxPick('Singtel', 'Singtel work line', 'NRINPUT', true),
    // The description was rewritten; the claim's own words still teach.
    taxPick('One North Caff', 'The Wok People', 'INPUTY24', false, { edit: { description: 'Lunch for Swift helpers' } }),
    // Agreed with receipts that printed GST: says nothing about one that doesn't.
    taxPick('Anthropic, PBC', 'Claude subscription for class', 'INPUTY24', true),
    taxPick('Anthropic, PBC', 'Claude Code subscription', 'INPUTY24', true),
    taxPick('Grab', 'Grab Jakarta IDR 42700', 'OPINPUT', false, { receipt: { taggedCurrency: 'IDR' } }),
    taxPick('Grab', 'Grab Jakarta IDR 9000', 'OPINPUT', false, { receipt: { taggedCurrency: 'IDR' } }),
    taxPick('Lazada Singapore', 'Lazada snacks', 'INPUTY24', false),
    taxPick('Lazada Singapore', 'Lazada cables', 'NRINPUT', true),
    // Billed: the Xero bill line, found by its description, teaches the code.
    { key: 'kopi.pdf', taggedVendor: 'Kopi Corner', linkedClaimDescription: 'Coffee with client', taggedGstShown: true,
      xeroInvoiceId: 'bill-3', invoiceEdits: { lines: {} } },
  ], [
    { invoiceID: 'bill-3', description: 'Coffee with client — Transfer (2026-11-02)', accountCode: '420', taxType: 'NRINPUT' },
    // Not traced to a receipt: may refine a code, never overrules printed GST.
    { invoiceID: 'old-bill', description: 'Padlet annual plan', accountCode: '463', taxType: 'INPUTY24' },
  ]));
  const tax = (vendor, description, receiptShowsGst, currency = 'SGD') =>
    learnedTaxType(taxModel, lineGuessText({ vendor, description }), { currency, receiptShowsGst });
  assert.equal(tax('Singtel', 'Singtel line', true), 'NRINPUT', 'a vendor claimed without GST stays non-GST though its bill prints GST');
  assert.equal(tax('The Wok People', 'The Wok People', false), 'INPUTY24', 'a vendor claimed with GST stays GST though its receipt prints none');
  assert.equal(tax('Anthropic, PBC', 'Claude subscription', false), null, 'picks that agreed with GST receipts do not add GST to a receipt without it');
  assert.equal(tax('Anthropic, PBC', 'Claude subscription', true), 'INPUTY24');
  assert.equal(tax('Grab', 'Grab to office', false), null, 'overseas rides do not teach local rides their code');
  assert.equal(tax('Grab', 'Grab Jakarta airport', false, 'IDR'), 'OPINPUT');
  assert.equal(tax('Lazada Singapore', 'Lazada', false), null, 'mixed picks leave the receipt to decide');
  assert.equal(tax('Kopi Corner', 'Coffee with client', true), 'NRINPUT', 'a bill line claimed without the printed GST teaches the vendor');
  assert.equal(tax('Padlet', 'Padlet annual plan', false), null, 'a bill line with no receipt does not add GST to a receipt without it');
  assert.equal(tax('Padlet', 'Padlet annual plan', true), 'INPUTY24');
  console.log('Account guess passed (past picks, pushed accounts, rare words, transport currency, Xero bill lines, keyword fallback, learned tax codes)');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
