// Default invoice accounts: past picks and Xero bill lines win, then keywords.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const { accountExamples, buildAccountModel, guessAccountCode, lineGuessText } = await import(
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
  const model = buildAccountModel(accountExamples(receipts, billLines));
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
  console.log('Account guess passed (past picks, pushed accounts, rare words, transport currency, Xero bill lines, keyword fallback)');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
