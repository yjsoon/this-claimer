const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..', 'src');
const port = 8789;
const mime = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
};

const receiptsPageOne = [
  {
    key: 'receipt-1.pdf',
    originalName: 'Receipt One.pdf',
    uploaded: '2026-06-24T00:00:00Z',
    linkedClaimIds: [],
    taggedAmount: 12.34,
    taggedCurrency: 'SGD',
    taggedVendor: 'Vendor A',
    taggedPurpose: 'Software',
    taggedGstShown: false,
    detectedReceiptDate: '2026-06-24',
  },
  {
    key: 'receipt-2.pdf',
    originalName: 'Invoice Line.pdf',
    uploaded: '2026-06-25T00:00:00Z',
    linkedClaimIds: ['claim-1'],
    linkedClaimsBackend: 'howmuch',
    taggedAmount: 50,
    taggedCurrency: 'MYR',
    taggedAmountSgdApprox: 15,
    taggedVendor: 'Vendor B',
    taggedPurpose: 'Subscription',
    taggedGstShown: false,
    xeroPendingInvoiceId: 'pending-bill-1',
    xeroPendingInvoiceNumber: 'DRAFT-1',
    xeroPendingClaimsBackend: 'howmuch',
  },
];

const receiptsPageTwo = [
  {
    key: 'receipt-3.pdf',
    originalName: 'Paged Receipt.pdf',
    uploaded: '2026-06-26T00:00:00Z',
    linkedClaimIds: [],
    taggedAmount: 7,
    taggedCurrency: 'SGD',
    taggedVendor: 'Vendor C',
    taggedPurpose: 'Tooling',
    taggedGstShown: false,
  },
  {
    key: 'receipt-4.pdf',
    originalName: 'Already Claimed.pdf',
    uploaded: '2026-06-27T00:00:00Z',
    linkedClaimIds: ['claim-archived'],
    taggedAmount: 20,
    taggedCurrency: 'SGD',
    taggedVendor: 'Vendor D',
    taggedPurpose: 'Archived claim',
    taggedGstShown: false,
    xeroInvoiceId: 'xero-invoice-1',
  },
];

const todos = [
  {
    id: 'claim-1',
    date: '2026-06-25',
    payee: 'Vendor B',
    description: 'Subscription',
    amount: 15,
    accountName: 'Personal Visa',
    sourceUrl: 'https://howmuch.example/transactions?plan=plan-1&transaction=claim-1',
  },
  {
    id: 'claim-2',
    date: '2026-06-24',
    payee: 'Vendor A',
    description: 'Software',
    amount: 12.34,
    accountName: 'Work Refundables',
  },
  {
    id: 'claim-hidden-transfer',
    date: '2026-06-24',
    payee: 'Transfer: Work Refundables',
    description: 'Transfer duplicate',
    amount: 12.34,
    accountName: 'Work Refundables',
  },
];

const server = http.createServer((req, res) => {
  let pathname = new URL(req.url, `http://127.0.0.1:${port}`).pathname;
  if (pathname === '/' || pathname === '/invoices' || pathname === '/invoices/') {
    pathname = '/index.html';
  }

  const file = path.join(root, pathname);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }

  res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

async function main() {
  await new Promise((resolve) => server.listen(port, resolve));
  const browser = await chromium.launch({ headless: true });
  const previewPdf = await require('pdf-lib').PDFDocument.create();
  previewPdf.addPage().drawText('Test receipt');
  const previewPdfBytes = Buffer.from(await previewPdf.save());
  let uploadCount = 0;
  const markClaimRequests = [];
  const linkRequests = [];
  const pendingClearRequests = [];
  const receiptDeletes = [];
  const invoiceUnlinkRequests = [];
  const todoBackends = [];

  async function setupMockApi(page, mockState = {}) {
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const isAuthed = route.request().headers()['x-auth-token'] === 'test';

      if (url.pathname === '/list') {
        if (!isAuthed) return route.fulfill({ status: 401, json: { error: 'unauthorised' } });
        if (mockState.failReceiptList) return route.fulfill({ status: 500, json: { error: 'list unavailable' } });
        if (mockState.receipts) {
          const body = JSON.parse(JSON.stringify({ receipts: mockState.receipts, hasMore: false }));
          if (mockState.holdList) await mockState.holdList();
          return route.fulfill({ json: body });
        }
        const cursor = url.searchParams.get('cursor');
        const body = cursor === 'page-2'
          ? { receipts: receiptsPageTwo, hasMore: false }
          : { receipts: receiptsPageOne, hasMore: true, cursor: 'page-2' };
        if (mockState.previewNavigation && !cursor) {
          body.receipts = receiptsPageOne.map((receipt) => receipt.key === 'receipt-1.pdf'
            ? { ...receipt, linkedClaimIds: ['claim-2'], linkedClaimsBackend: 'howmuch' }
            : receipt);
        }
        return route.fulfill({ json: body });
      }

      if (url.pathname === '/upload') {
        uploadCount += 1;
        return route.fulfill({ json: { success: true, key: 'blob.png' } });
      }

      if (url.pathname === '/ynab/todos') {
        const backend = url.searchParams.get('backend');
        todoBackends.push(backend);
        if (mockState.delayedBackend === backend) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const responseTodos = mockState.labelByBackend
          ? todos.map((todo) => ({ ...todo, description: `${backend}: ${todo.description}` }))
          : todos;
        return route.fulfill({ json: { todos: mockState.todos || responseTodos, backend } });
      }
      if (url.pathname.endsWith('/invoice-edits') && route.request().method() === 'PATCH') {
        const key = decodeURIComponent(url.pathname.slice('/receipt/'.length, -'/invoice-edits'.length));
        const receipt = (mockState.receipts || [...receiptsPageOne, ...receiptsPageTwo]).find(item => item.key === key);
        const body = route.request().postDataJSON();
        if (mockState.holdInvoiceSave) await mockState.holdInvoiceSave(body);
        const current = receipt.invoiceEdits || { revision: null, lines: {} };
        if (mockState.failInvoiceSave || mockState.failInvoiceClaimId === body.claimId) return route.fulfill({ status: 503, json: { error: 'Save unavailable' } });
        if (body.revision !== current.revision) return route.fulfill({ status: 409, json: { ...current, error: 'Invoice edits changed' } });
        const id = `${body.backend}::${body.claimId}`;
        receipt.invoiceEdits = { ...current, revision: String(Number(current.revision || 0) + 1), lines: {
          ...current.lines, [id]: { ...current.lines[id], ...body.patch },
        } };
        if (Object.keys(body.patch).some(field => !field.startsWith('review')) && !Object.hasOwn(body.patch, 'reviewed')) {
          Object.assign(receipt.invoiceEdits.lines[id], { reviewed: false, reviewedSnapshot: null, reviewedSourceSnapshot: null });
        }
        return route.fulfill({ json: receipt.invoiceEdits });
      }
      if (url.pathname.startsWith('/receipt/') && route.request().method() === 'GET') {
        return route.fulfill({ contentType: 'application/pdf', body: previewPdfBytes });
      }
      if (url.pathname.startsWith('/receipt/') && route.request().method() === 'DELETE' && !url.pathname.endsWith('/link')) {
        receiptDeletes.push(url.pathname);
        return route.fulfill({ status: 500, json: { error: 'must not delete receipt files' } });
      }
      if (url.pathname.startsWith('/receipt/') && url.pathname.endsWith('/link') && route.request().method() === 'DELETE') {
        invoiceUnlinkRequests.push(url.pathname);
        const key = decodeURIComponent(url.pathname.slice('/receipt/'.length, -'/link'.length));
        const receipt = (mockState.receipts || [...receiptsPageOne, ...receiptsPageTwo]).find(item => item.key === key);
        if (receipt && (url.searchParams.get('backend') || 'ynab') !== (receipt.linkedClaimsBackend || 'ynab')) {
          return route.fulfill({ status: 400, json: { error: 'Receipt link belongs to a different claims backend.' } });
        }
        if (receipt) {
          receipt.linkedClaimIds = [];
          delete receipt.linkedClaimId;
          delete receipt.linkedClaimsBackend;
        }
        return route.fulfill({ json: { success: true } });
      }
      if (url.pathname.startsWith('/receipt/') && url.pathname.endsWith('/xero-pending') && route.request().method() === 'PATCH') {
        const key = decodeURIComponent(url.pathname.slice('/receipt/'.length, -'/xero-pending'.length));
        const body = JSON.parse(route.request().postData() || '{}');
        pendingClearRequests.push({ key, body });
        const receipt = [...receiptsPageOne, ...receiptsPageTwo].find((item) => item.key === key);
        if (receipt && body.clear === true) {
          delete receipt.xeroPendingInvoiceId;
          delete receipt.xeroPendingInvoiceNumber;
          delete receipt.xeroPendingClaimsBackend;
        }
        return route.fulfill({ json: { success: true, key, cleared: ['xeroPendingInvoiceId', 'xeroPendingInvoiceNumber', 'xeroPendingAt', 'xeroPendingClaimsBackend'] } });
      }
      if (url.pathname.startsWith('/receipt/') && url.pathname.endsWith('/link') && route.request().method() === 'PATCH') {
        const key = decodeURIComponent(url.pathname.slice('/receipt/'.length, -'/link'.length));
        const body = JSON.parse(route.request().postData() || '{}');
        const linkedIds = Array.isArray(body.linkedClaims)
          ? body.linkedClaims.map((claim) => claim.id).filter(Boolean)
          : [];
        const receipt = [...receiptsPageOne, ...receiptsPageTwo].find((item) => item.key === key);
        if (receipt) {
          receipt.linkedClaimIds = linkedIds;
          receipt.linkedClaimId = linkedIds[0] || undefined;
          receipt.linkedClaimsBackend = body.backend;
        }
        linkRequests.push({ key, linkedIds, backend: body.backend });
        return route.fulfill({ json: { success: true } });
      }
      if (url.pathname === '/ai/settings') {
        return route.fulfill({ json: { providers: [], visionProvider: 'minimax', claudeModel: 'claude-opus-5-5', claudeModels: [] } });
      }
      if (url.pathname === '/xero/status') return route.fulfill({ json: { connected: true, tenantName: 'Test Xero' } });
      if (url.pathname === '/xero/meta') {
        return route.fulfill({
          json: {
            accounts: [
              { code: '999', name: 'Zulu Expenses' },
              { code: '463', name: 'Computer Software' },
              { code: '111', name: 'alpha Expenses' },
            ],
            taxRates: [
              { taxType: 'INPUTY24', name: 'Standard-Rated Purchases' },
              { taxType: 'NONE', name: 'No Tax' },
              { taxType: 'NRINPUT', name: 'Purchases from Non-GST Registered Suppliers' },
              { taxType: 'OPINPUT', name: 'Out Of Scope Purchases' },
            ],
          },
        });
      }
      if (url.pathname === '/xero/invoices/mark-claimed') {
        const body = JSON.parse(route.request().postData() || '{}');
        markClaimRequests.push(body);
        if (mockState.delayMarkClaimed) await new Promise((resolve) => setTimeout(resolve, 100));
        return route.fulfill({
          json: {
            success: true,
            claimedDate: '2026-07-02',
            taggedReceipts: [{ key: 'receipt-2.pdf', status: 'tagged' }],
            claimedYnab: [{ id: 'claim-1', status: 'claimed' }],
          },
        });
      }
      if (url.pathname === '/amount-tags/pending') return route.fulfill({ json: { processed: 0, remaining: 0, tagged: 0 } });
      return route.continue();
    });
  }

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  // Exercise both experimental API locations using a registration harness.
  // The rest of this suite runs without WebMCP, covering progressive enhancement.
  for (const apiOwner of ['document', 'navigator']) {
    const toolPage = await browser.newPage();
    await toolPage.addInitScript((owner) => {
      window.registeredTools = {};
      Object.defineProperty(document, 'modelContext', { value: undefined, configurable: true });
      Object.defineProperty(navigator, 'modelContext', { value: undefined, configurable: true });
      Object.defineProperty(owner === 'document' ? document : navigator, 'modelContext', {
        value: { registerTool(tool) { window.registeredTools[tool.name] = tool; } },
      });
    }, apiOwner);
    await setupMockApi(toolPage);
    await toolPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await toolPage.waitForFunction(() => Object.keys(window.registeredTools).length === 3);
    assert.equal(await toolPage.getByLabel('Password', { exact: true }).count(), 1);
    assert.equal(await toolPage.getByLabel('Upload receipts', { exact: true }).count(), 1);
    assert.equal(await toolPage.getByTitle('Receipt PDF preview', { exact: true }).count(), 1);
    const call = (name, input) => toolPage.evaluate(async ({ name, input }) => {
      return window.registeredTools[name].execute(input);
    }, { name, input });
    const unpack = (result) => {
      assert.notEqual(result.isError, true, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const requests = [];
    toolPage.on('request', request => requests.push({ method: request.method(), url: new URL(request.url()) }));
    assert.equal((await call('list_receipts', {})).isError, true);
    assert.equal(requests.length, 0, 'logged-out tools must not fetch');
    await toolPage.evaluate(() => sessionStorage.setItem('claim_manager_auth', 'test'));
    for (const invalid of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '2' }, { cursor: 2 }, { extra: true }, { toString: 'x' }]) {
      assert.equal((await call('list_receipts', invalid)).isError, true);
    }
    for (const invalid of [{}, { backend: 'other' }, { backend: 'ynab&write=true' }]) {
      assert.equal((await call('list_pending_claims', invalid)).isError, true);
    }
    assert.equal(requests.length, 0, 'invalid input must not fetch');
    const first = unpack(await call('list_receipts', { limit: 1 }));
    assert.equal(first.receipts[0].key, 'receipt-1.pdf');
    assert.equal(first.nextCursor, 'page-2');
    assert.equal(requests.at(-1).url.searchParams.get('limit'), '1');
    const second = unpack(await call('list_receipts', { limit: 100, cursor: first.nextCursor }));
    assert.equal(second.receipts[0].key, 'receipt-3.pdf');
    assert.equal(second.nextCursor, null);
    assert.equal(requests.at(-1).url.searchParams.get('limit'), '100');
    for (const backend of ['ynab', 'howmuch']) {
      const claims = unpack(await call('list_pending_claims', { backend }));
      assert.equal(claims.backend, backend);
      assert.equal(claims.claims[1].amount, 12.34);
      assert.equal(claims.amountUnit, 'dollars');
      assert.equal(claims.claims.length, 3, 'hidden transfer must not disappear');
    }
    assert.deepEqual(unpack(await call('get_xero_status', {})), { connected: true, tenantName: 'Test Xero' });
    assert(requests.every(request => request.method === 'GET'), 'read tools must never write');
    assert(requests.every(request => ['/list', '/ynab/todos', '/xero/status'].includes(request.url.pathname)));
    const failureRoute = '**/list?*';
    await toolPage.route(failureRoute, route => route.fulfill({ status: 503, body: 'secret-upstream-detail' }));
    const failure = await call('list_receipts', {});
    assert.equal(failure.isError, true);
    assert(!JSON.stringify(failure).includes('secret-upstream-detail'));
    await toolPage.unroute(failureRoute);
    await toolPage.route('**/ynab/todos?*', route => route.fulfill({ json: { backend: 'howmuch', todos: [] } }));
    assert.equal((await call('list_pending_claims', { backend: 'ynab' })).isError, true);
    for (const backend of ['ynab', 'howmuch']) {
      await toolPage.route('**/ynab/todos?*', route => route.fulfill({
        status: 401,
        json: { error: backend === 'ynab' ? 'YNAB API error' : 'HowMuch API error', details: 'private upstream details' },
      }));
      const upstreamFailure = await call('list_pending_claims', { backend });
      assert.equal(upstreamFailure.isError, true);
      assert(!JSON.stringify(upstreamFailure).includes('private upstream details'));
      assert.equal(await toolPage.evaluate(() => sessionStorage.getItem('claim_manager_auth')), 'test',
        'upstream 401 must preserve valid app authentication');
      assert.equal(unpack(await call('list_receipts', {})).receipts[0].key, 'receipt-1.pdf');
    }
    await toolPage.route(failureRoute, route => route.fulfill({ status: 401, json: { error: 'Unauthorized' } }));
    assert.equal((await call('list_receipts', {})).isError, true);
    assert.equal(await toolPage.evaluate(() => sessionStorage.getItem('claim_manager_auth')), null);
    assert.equal(await toolPage.getByLabel('Password', { exact: true }).isVisible(), true);
    await toolPage.close();
  }
  todoBackends.length = 0;
  console.log('WebMCP browser contract passed (both API locations, auth, validation, pagination, backend isolation, read-only requests)');
  const failedSubresources = [];
  page.on('response', (response) => {
    const type = response.request().resourceType();
    if (response.status() >= 400 && ['document', 'script', 'stylesheet'].includes(type)) {
      failedSubresources.push(`${response.status()} ${response.url()}`);
    }
  });

  await page.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
    localStorage.setItem('claim_manager_claim_filter', JSON.stringify({
      text: '',
      quickFilters: ['Transfer'],
    }));
  });
  const primaryMockState = {};
  await setupMockApi(page, primaryMockState);

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  if (await page.locator('#claimsBackend').inputValue() !== 'howmuch') {
    throw new Error('HowMuch should be the default claims backend');
  }
  if (todoBackends[0] !== 'howmuch') throw new Error(`expected HowMuch request, got ${todoBackends[0]}`);
  primaryMockState.delayedBackend = 'ynab';
  primaryMockState.labelByBackend = true;
  await page.locator('#claimsBackend').selectOption('ynab');
  if (await page.locator('#matchReviewSection').isVisible()) {
    throw new Error('backend change should immediately invalidate stale match suggestions');
  }
  if (await page.locator('.linked-pair-unlink').count() !== 0) {
    throw new Error('backend change should immediately remove stale unlink actions');
  }
  await page.locator('#claimsBackend').selectOption('howmuch');
  await page.waitForTimeout(250);
  const visibleBackendClaim = await page.locator('#todoList .todo-item[data-claim-id="claim-2"] .todo-payee').textContent();
  if (visibleBackendClaim !== 'howmuch: Software') {
    throw new Error(`stale backend response replaced current claims: ${visibleBackendClaim}`);
  }
  primaryMockState.delayedBackend = null;
  primaryMockState.labelByBackend = false;
  await page.locator('#claimsBackend').selectOption('ynab');
  await page.locator('#claimsBackend').selectOption('howmuch');
  if (!todoBackends.includes('ynab')) throw new Error('backend selector did not request YNAB');
  await page.waitForSelector('#matchReviewSection:not([hidden]) .match-review-item');
  const matchCountText = await page.locator('#matchReviewCount').textContent();
  if (matchCountText !== '(1)') throw new Error(`expected one match suggestion, got ${matchCountText}`);
  const matchKindText = await page.locator('.match-review-item .match-review-chip').textContent();
  if (matchKindText !== 'Ambiguous') {
    throw new Error(`hidden matching claims must still make a suggestion ambiguous, got ${matchKindText}`);
  }
  if (await page.locator('#acceptAllClearBtn').isVisible()) {
    throw new Error('hidden matching claims must prevent bulk acceptance');
  }
  await page.locator('.match-review-item .match-reject-btn').click();
  await page.waitForFunction(() => document.querySelectorAll('#matchReviewList .match-review-item').length === 0);
  await page.locator('#findMatchesBtn').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('No matches'));
  await page.locator('#clearDismissedMatchesBtn').click();
  await page.waitForSelector('#matchReviewSection:not([hidden]) .match-review-item');
  // Leave the suggestion in place for now so invoice counts stay stable; Change opens claim-link flow.
  await page.locator('.match-review-item .match-change-btn').click();
  await page.waitForSelector('#linkingDock:not([hidden])');
  const receiptChecked = await page.locator('#receiptList li[data-key="receipt-1.pdf"]').evaluate((el) => el.classList.contains('checked'));
  if (!receiptChecked) throw new Error('Change should pre-select the suggested receipt');
  await page.locator('#cancelSelection').click();

  await page.locator('.tab-btn[data-tab="receipts"]').click();
  await page.waitForSelector('#receiptList li[data-key="receipt-3.pdf"]', { state: 'attached' });

  const countText = await page.locator('#count').textContent();
  if (countText !== '(2)') throw new Error(`expected paginated receipts to load, got count ${countText}`);
  const readyCountText = await page.locator('#linkedCount').textContent();
  if (readyCountText !== '(1)') throw new Error(`invoiced receipts should not count as ready, got ${readyCountText}`);
  const invoiceBadgeText = await page.locator('#invoicesNavBadge').textContent();
  if (invoiceBadgeText !== '1') throw new Error(`invoice badge should ignore invoiced receipts, got ${invoiceBadgeText}`);
  const invoicedReadyVisible = await page.locator('#linkedList li[data-receipt-key="receipt-4.pdf"]').count();
  if (invoicedReadyVisible !== 0) throw new Error('invoiced receipt should not appear in Ready to Claim');

  const compact = await page.locator('#dropzone').evaluate((el) => el.classList.contains('is-compact'));
  if (!compact) throw new Error('dropzone did not compact with outstanding work');

  await page.locator('#fileInput').setInputFiles({
    name: 'blob',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  await page.waitForFunction(() => document.querySelector('#status')?.classList.contains('success'));
  if (uploadCount !== 1) throw new Error('extensionless image upload was not attempted');

  // The status line stays until dismissed, never moves the page, and stays on screen when scrolled.
  await page.locator('#status .status-dismiss').click();
  assert.equal(await page.locator('#status').isHidden(), true, 'Dismiss should hide the status line');
  const toolbarBeforeStatus = await page.locator('#findMatchesBtn').boundingBox();
  await page.locator('#fileInput').setInputFiles({
    name: 'receipt.exe',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  await page.waitForFunction(() => document.querySelector('#status')?.classList.contains('error'));
  if (uploadCount !== 1) throw new Error('disallowed extension should fail before upload');
  assert.deepEqual(await page.locator('#findMatchesBtn').boundingBox(), toolbarBeforeStatus,
    'a status message appearing must not move the controls below it');
  await page.evaluate(() => {
    document.querySelector('.container').style.minHeight = '3000px';
    window.scrollTo(0, 1500);
  });
  const scrolledStatus = await page.locator('#status').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, viewportHeight: innerHeight, scrollY };
  });
  assert.ok(scrolledStatus.scrollY > 0 && scrolledStatus.top >= 0 && scrolledStatus.bottom <= scrolledStatus.viewportHeight,
    `the status line must stay on screen when the page is scrolled: ${JSON.stringify(scrolledStatus)}`);
  await page.evaluate(() => {
    document.querySelector('.container').style.minHeight = '';
    window.scrollTo(0, 0);
  });

  await page.locator('#receiptList li[data-key="receipt-1.pdf"] .link-btn').click();
  await page.waitForSelector('#linkingDock:not([hidden])');
  await page.locator('#todoList .todo-item[data-claim-id="claim-2"]').click();
  const confirmVisible = await page.locator('#confirmSelection:not([hidden])').isVisible();
  if (!confirmVisible) throw new Error('link confirm button did not become visible');
  await page.locator('#cancelSelection').click();

  await page.locator('#findMatchesBtn').click();
  await page.waitForSelector('#matchReviewSection:not([hidden]) .match-accept-btn');
  await page.locator('.match-review-item .match-accept-btn').click();
  await page.waitForFunction(() => document.querySelector('#matchReviewSection')?.hidden);
  if (linkRequests.length !== 1 || linkRequests[0].key !== 'receipt-1.pdf' || linkRequests[0].linkedIds[0] !== 'claim-2') {
    throw new Error(`expected accept to link receipt-1 to claim-2, got ${JSON.stringify(linkRequests)}`);
  }
  if (linkRequests[0].backend !== 'howmuch') throw new Error('linked receipt should retain HowMuch provenance');

  // Restore unlinked state for invoice tests that expect the original ready set.
  const receiptOne = receiptsPageOne.find((item) => item.key === 'receipt-1.pdf');
  if (receiptOne) {
    receiptOne.linkedClaimIds = [];
    delete receiptOne.linkedClaimId;
  }

  await page.goto(`http://127.0.0.1:${port}/invoices/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  const sectionTitle = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-section-title').textContent();
  if (sectionTitle.trim() !== 'Non-GST') {
    throw new Error(`invoice section title should be the bucket name only, got: ${sectionTitle}`);
  }
  const invoicesCopy = await page.locator('#invoicesView').innerText();
  if (/\bin Xero\b/i.test(invoicesCopy) || /still TODO/i.test(invoicesCopy) || /not yet pushed/i.test(invoicesCopy)) {
    throw new Error(`invoices view must not invent an in-Xero status, got: ${invoicesCopy}`);
  }
  const intro = await page.locator('.invoices-intro').textContent();
  if (!intro.includes('still here, it is not claimed') || !intro.includes('TODO')) {
    throw new Error(`invoice intro should say listed lines are not claimed, got: ${intro}`);
  }
  if (await page.locator('.invoice-section[data-bucket="nongst"] .inv-draft-chip, .invoice-section[data-bucket="nongst"] .inv-ready-chip').count()) {
    throw new Error('pending metadata must not appear as a status chip');
  }
  const meta = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-section-meta').textContent();
  if (!meta.includes('1 bill line ·') || !meta.includes('0/1 reviewed') || /in Xero/i.test(meta)) {
    throw new Error(`unexpected invoice meta: ${meta}`);
  }
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.invoice-section[data-bucket="nongst"] .invoice-clear-stamps-btn').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('Cleared leftover draft stamps'));
  if (pendingClearRequests.length !== 1 || pendingClearRequests[0].key !== 'receipt-2.pdf' || pendingClearRequests[0].body.clear !== true) {
    throw new Error(`expected one PATCH xero-pending clear, got ${JSON.stringify(pendingClearRequests)}`);
  }
  if (receiptDeletes.length) {
    throw new Error(`must never DELETE receipt files, got ${receiptDeletes.join(', ')}`);
  }
  // The success status is shown before the view refreshes, so wait for the re-render.
  const stampsCleared = await page.waitForFunction(
    () => !document.querySelector('.invoice-section[data-bucket="nongst"] .invoice-clear-stamps-btn'),
    null,
    { timeout: 5000 },
  ).then(() => true, () => false);
  if (!stampsCleared) {
    throw new Error('clear-stamps control should hide after leftover metadata is gone');
  }
  const invoiceReceipt = receiptsPageOne.find((item) => item.key === 'receipt-2.pdf');
  invoiceReceipt.xeroPendingInvoiceId = 'pending-bill-1';
  invoiceReceipt.xeroPendingInvoiceNumber = 'DRAFT-1';
  delete invoiceReceipt.xeroPendingClaimsBackend;
  await page.locator('#invoicesRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#invoicesSections')?.getAttribute('aria-busy') !== 'true');
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] .invoice-clear-stamps-btn');
  if (await page.locator('.invoice-section[data-bucket="nongst"] tr[data-id]').count() !== 1) {
    throw new Error('a leftover stamp without xeroPendingClaimsBackend must not hide a HowMuch-linked line');
  }

  const disabledBefore = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled();
  if (!disabledBefore) throw new Error('push should be disabled before review');

  const rowActions = page.locator('.invoice-section[data-bucket="nongst"] .inv-row-actions');
  assert.equal(
    await page.locator('.invoice-section[data-bucket="nongst"] thead th').first().textContent(),
    'Actions',
    'Actions should be the leftmost invoice column',
  );
  assert.equal(
    await page.locator('.invoice-section[data-bucket="nongst"] tbody tr[data-id] td').first().getAttribute('class'),
    'col-actions',
    'row actions should be in the leftmost cell',
  );
  const sourceLink = rowActions.locator('..').locator('.inv-source-link');
  assert.equal(await sourceLink.textContent(), 'HowMuch');
  assert.equal(await sourceLink.getAttribute('href'), 'https://howmuch.example/transactions?plan=plan-1&transaction=claim-1');
  assert.equal(await sourceLink.getAttribute('target'), '_blank');
  const partyCell = page.locator('.invoice-section[data-bucket="nongst"] .inv-cell-payee');
  const partySelect = page.locator('.invoice-section[data-bucket="nongst"]').getByRole('combobox', { name: 'Show' });
  assert.equal(await partyCell.textContent(), 'Personal Visa', 'show the source account by default');
  assert.equal(await partyCell.getAttribute('data-label'), 'Source');
  assert.notEqual(await partyCell.evaluate(cell => getComputedStyle(cell, '::before').display), 'none', 'mobile cards must identify the displayed party even when the selector is offscreen');
  await partySelect.selectOption('destination');
  assert.equal(
    await partyCell.textContent(),
    'Vendor B',
    'destination shows the original payee, including non-transfers',
  );
  assert.equal(await partyCell.getAttribute('data-label'), 'Destination');
  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] th.col-payee').textContent(), 'Destination');
  assert.deepEqual(await page.locator('.invoice-party-select').evaluateAll(selects => selects.map(select => select.value)), ['destination', 'destination', 'destination']);
  await partySelect.selectOption('source');
  assert.equal(await partyCell.textContent(), 'Personal Visa');
  console.log('Invoice source/destination display passed (default source, destination, labels, synchronized sections, switch back)');
  assert.equal(
    await page.locator('.invoice-section[data-bucket="nongst"] .inv-description-memo').evaluate((element) => element.closest('td')?.className),
    'inv-cell-memo',
    'Memo should have its own invoice field column',
  );
  assert.equal(
    await page.locator('.invoice-section[data-bucket="nongst"] .inv-description-memo').textContent(),
    'Subscription',
  );
  assert.equal(
    await page.locator('.invoice-section[data-bucket="nongst"] .inv-description-remark').textContent(),
    'Remark: MYR 50.00',
  );
  const memoCell = page.locator('.invoice-section[data-bucket="nongst"] .inv-cell-memo');
  const memoBoundsBeforeEdit = await memoCell.boundingBox();
  await memoCell.locator('.inv-description-memo').click();
  assert.equal(await memoCell.locator('.inv-edit-input').count(), 0, 'single-click should not edit memo');
  await memoCell.locator('.inv-description-memo').dblclick();
  await memoCell.locator('.inv-edit-input').waitFor();
  const memoBoundsDuringEdit = await memoCell.boundingBox();
  assert.ok(
    memoBoundsBeforeEdit && memoBoundsDuringEdit && Math.abs(memoBoundsBeforeEdit.width - memoBoundsDuringEdit.width) <= 1,
    `memo column should remain stable during editing: ${JSON.stringify({ memoBoundsBeforeEdit, memoBoundsDuringEdit })}`,
  );
  await page.keyboard.press('Escape');
  assert.deepEqual(
    await rowActions.locator('button').evaluateAll((buttons) => buttons.map((button) => button.className)),
    ['inv-preview-btn', 'inv-review-btn', 'inv-unlink-btn'],
    'preview, review, and unlink actions should be grouped in that order',
  );
  assert.match(await rowActions.locator('.inv-unlink-btn').innerText(), /Unlink/);
  assert.match(await rowActions.locator('.inv-preview-btn').innerText(), /Preview/);
  assert.match(await rowActions.locator('.inv-review-btn').innerText(), /Review/);
  let unlinkConfirmShown = false;
  page.once('dialog', async (dialog) => {
    unlinkConfirmShown = true;
    await dialog.dismiss();
  });
  await rowActions.locator('.inv-unlink-btn').click();
  assert.equal(unlinkConfirmShown, true, 'unlink should require confirmation');
  assert.equal(invoiceUnlinkRequests.length, 0, 'canceling unlink must not send a request');

  const amountCell = page.locator('.invoice-section[data-bucket="nongst"] [data-field="amount"]');
  await amountCell.click();
  await amountCell.locator('input').fill('23.67');
  await rowActions.locator('.inv-preview-btn').click();
  await page.waitForSelector('#previewOverlay.active');
  assert.equal(await page.locator('#previewAmountInput').inputValue(), '23.67', 'preview should commit and show the active amount edit');
  await page.locator('#previewReviewBtn').click();
  await page.waitForSelector('#previewOverlay:not(.active)');
  const disabledAfter = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled();
  if (disabledAfter) throw new Error('preview check should review the line and enable push');

  let defaultBillReference = '';
  page.once('dialog', async (dialog) => {
    defaultBillReference = dialog.defaultValue();
    await dialog.dismiss();
  });
  await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').click();
  assert.equal(defaultBillReference, 'Non-GST - YJ Jun-Jun 2026', 'bill reference should use the claim type and month range');

  invoiceReceipt.linkedClaimsBackend = 'ynab';
  invoiceReceipt.xeroPendingClaimsBackend = 'ynab';
  await page.locator('#claimsBackend').selectOption('ynab');
  await page.locator('#invoicesRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#invoicesSections')?.getAttribute('aria-busy') !== 'true');
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  if (!await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled()) {
    throw new Error('saved HowMuch review must not apply to the same receipt and claim IDs in YNAB');
  }
  const persistedBackends = await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('claim_manager_invoice_edits') || '{}');
    return {
      howmuch: store['howmuch::receipt-2.pdf::claim-1']?.claimsBackend,
      ynab: store['ynab::receipt-2.pdf::claim-1']?.claimsBackend,
    };
  });
  if (persistedBackends.howmuch !== 'howmuch' || persistedBackends.ynab !== undefined) {
    throw new Error(`invoice edit provenance crossed backends: ${JSON.stringify(persistedBackends)}`);
  }
  invoiceReceipt.linkedClaimsBackend = 'howmuch';
  invoiceReceipt.xeroPendingClaimsBackend = 'howmuch';
  await page.locator('#claimsBackend').selectOption('howmuch');
  await page.locator('#invoicesRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#invoicesSections')?.getAttribute('aria-busy') !== 'true');
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  if (await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled()) {
    const state = await page.evaluate(() => localStorage.getItem('claim_manager_invoice_edits'));
    const sectionMeta = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-section-meta').textContent();
    throw new Error(`HowMuch review should survive switching to YNAB and back: ${sectionMeta} ${state}`);
  }

  primaryMockState.delayedBackend = 'ynab';
  await page.locator('#claimsBackend').selectOption('ynab');
  if (await page.locator('.invoice-push-btn').count() !== 0) {
    throw new Error('backend change should immediately remove stale invoice actions');
  }
  await page.locator('#claimsBackend').selectOption('howmuch');
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  primaryMockState.delayedBackend = null;

  const accountText = await page.locator('.invoice-section[data-bucket="nongst"] [data-label="Account"] .inv-cell-text').textContent();
  if (accountText !== 'Computer Software - 463') throw new Error(`account label should be name-code, got ${accountText}`);
  await page.locator('.invoice-section[data-bucket="nongst"] [data-label="Account"]').click();
  const accountOptions = await page.locator('.invoice-section[data-bucket="nongst"] .inv-edit-select option').allTextContents();
  assert.deepEqual(accountOptions, [
    'alpha Expenses - 111',
    'Computer Software - 463',
    'Zulu Expenses - 999',
  ], 'invoice account options should be alphabetical by category name');
  await page.keyboard.press('Escape');

  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] .invoice-claim-checked-btn').isDisabled(), true);
  if (markClaimRequests.length !== 0) {
    throw new Error('leftover xeroPending stamps must not be enough to mark claimed');
  }

  await page.evaluate(() => {
    localStorage.setItem('claim_manager_invoice_push_history', JSON.stringify({
      byLine: {
        'howmuch::receipt-2.pdf::claim-1': {
          invoiceID: 'session-bill-1',
          invoiceNumber: 'SESSION-1',
          claimsBackend: 'howmuch',
          bucket: 'nongst',
          savedAt: '2026-09-12T00:00:00Z',
        },
      },
    }));
  });

  await page.locator('#invoicesRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#invoicesSections')?.getAttribute('aria-busy') !== 'true');
  primaryMockState.delayMarkClaimed = true;
  await page.locator('.invoice-section[data-bucket="nongst"] .invoice-claim-checked-btn').click();
  await page.locator('#claimsBackend').selectOption('ynab');
  await page.locator('#claimsBackend').selectOption('howmuch');
  await page.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('Marked 1 checked Non-GST item claimed'));
  if (markClaimRequests.length !== 1) throw new Error(`expected one mark-claimed request, got ${markClaimRequests.length}`);
  if (markClaimRequests[0].invoiceID !== 'session-bill-1') {
    throw new Error(`mark claimed should use this browser's remembered push, got ${markClaimRequests[0].invoiceID}`);
  }
  if (markClaimRequests[0].backend !== 'howmuch') {
    throw new Error(`mark claimed should use HowMuch, got ${markClaimRequests[0].backend}`);
  }
  if (markClaimRequests[0].lineItems[0].claimsBackend !== 'howmuch') {
    throw new Error(`mark claimed line should retain HowMuch provenance, got ${markClaimRequests[0].lineItems[0].claimsBackend}`);
  }
  if (markClaimRequests[0].lineItems[0].claimDescription !== 'Subscription') {
    throw new Error(`mark claimed line should retain the original claim description, got ${markClaimRequests[0].lineItems[0].claimDescription}`);
  }
  primaryMockState.delayMarkClaimed = false;
  // The mock leaves the claimed receipt visible for the independent legacy
  // review-snapshot scenarios below; remove its fake pushed history too.
  await page.evaluate(() => localStorage.removeItem('claim_manager_invoice_push_history'));

  let taxCell = page.locator('.invoice-section[data-bucket="nongst"] [data-label="Tax"]');
  const taxText = await taxCell.locator('.inv-cell-text').textContent();
  if (!taxText.startsWith('OPINPUT')) throw new Error(`foreign non-GST tax type should be OPINPUT, got ${taxText}`);

  await taxCell.click();
  const taxOptions = await taxCell.locator('select option').evaluateAll((options) => options.map((option) => option.value));
  if (taxOptions.join(',') !== 'NRINPUT,INPUTY24,OPINPUT') {
    throw new Error(`tax type dropdown should only show purchase tax types, got ${taxOptions.join(',')}`);
  }
  await page.keyboard.press('Escape');
  await taxCell.locator('.inv-cell-text').waitFor();

  // Simulate an existing, pre-server browser review for legacy migration.
  delete invoiceReceipt.invoiceEdits;
  await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('claim_manager_invoice_edits') || '{}');
    const entry = store['howmuch::receipt-2.pdf::claim-1'];
    if (!entry) throw new Error('missing persisted invoice review');
    entry.reviewedSourceSnapshot = {
      ...entry.reviewedSourceSnapshot,
      accountCode: '999',
      taxType: 'LEGACYTAX',
      section: 'gst',
    };
    delete entry.reviewedSourceSnapshot.sourceAccount;
    localStorage.setItem('claim_manager_invoice_edits', JSON.stringify(store));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  const metaAfterReload = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-section-meta').textContent();
  if (!metaAfterReload.includes('1/1 reviewed')) {
    throw new Error(`review should survive a legacy snapshot without a source account, got ${metaAfterReload}`);
  }
  const disabledAfterReload = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled();
  if (disabledAfterReload) throw new Error('push should remain enabled after legacy derived snapshot differences');

  todos[0].accountName = 'Personal Mastercard';
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  assert.equal(await partyCell.textContent(), 'Personal Mastercard');
  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] .inv-review-btn').getAttribute('aria-pressed'), 'false', 'changing only the source account must invalidate review');
  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled(), true);
  await page.locator('.invoice-section[data-bucket="nongst"] .inv-review-btn').click();
  await partySelect.selectOption('destination');
  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] .inv-review-btn').getAttribute('aria-pressed'), 'true', 'switching display mode must not invalidate review');

  delete invoiceReceipt.invoiceEdits;
  await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('claim_manager_invoice_edits') || '{}');
    const entry = store['howmuch::receipt-2.pdf::claim-1'];
    delete entry.reviewedSourceSnapshot.sourceAccount;
    entry.reviewedSnapshot.amount = '99.99';
    localStorage.setItem('claim_manager_invoice_edits', JSON.stringify(store));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  assert.equal(await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled(), true, 'legacy migration must not preserve an inconsistent effective review');
  await page.locator('.invoice-section[data-bucket="nongst"] .inv-review-btn').click();

  const sortSelect = page.locator('.invoice-section[data-bucket="nongst"] .invoice-sort-select');
  await sortSelect.selectOption('date-desc');
  const storedSort = await page.evaluate(() => JSON.parse(localStorage.getItem('claim_manager_invoice_sorts') || '{}').nongst);
  if (storedSort !== 'date-desc') throw new Error(`invoice sort choice should persist, got ${storedSort}`);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  const selectedSort = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-sort-select').inputValue();
  if (selectedSort !== 'date-desc') throw new Error(`invoice sort choice should restore after reload, got ${selectedSort}`);

  taxCell = page.locator('.invoice-section[data-bucket="nongst"] [data-label="Tax"]');
  await taxCell.click();
  await taxCell.locator('select').selectOption('NRINPUT');
  const editedTaxText = await taxCell.locator('.inv-cell-text').textContent();
  if (!editedTaxText.startsWith('NRINPUT')) throw new Error(`tax type should be editable to NRINPUT, got ${editedTaxText}`);

  // A hand edit is the reviewer's own decision: the line stays reviewed, the
  // stored snapshot follows the edit, and that survives a reload.
  const disabledAfterTaxEdit = await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled();
  if (disabledAfterTaxEdit) throw new Error('editing the tax type must not untick a reviewed line');
  if (await page.locator('.invoice-section[data-bucket="nongst"] .inv-row-note').count() !== 0) {
    throw new Error('a hand edit must not show the "data changed" notice');
  }
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  if (await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled()) {
    throw new Error('review after a hand edit should survive reload');
  }
  // A legacy snapshot must not hide a real change to previously tracked data.
  await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('claim_manager_invoice_edits') || '{}');
    delete store['howmuch::receipt-2.pdf::claim-1'].reviewedSourceSnapshot.sourceAccount;
    localStorage.setItem('claim_manager_invoice_edits', JSON.stringify(store));
  });
  invoiceReceipt.taggedAmount = 51;
  invoiceReceipt.taggedAmountSgdApprox = 16;
  todos.find((todo) => todo.id === 'claim-1').amount = 16;
  await page.locator('#invoicesRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#invoicesSections')?.getAttribute('aria-busy') !== 'true');
  await page.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  if (await page.locator('.invoice-section[data-bucket="nongst"] .inv-row-note').count() !== 1) {
    throw new Error('a claim amount change should flag the reviewed line');
  }
  if (!await page.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').isDisabled()) {
    throw new Error('push should be disabled after source data changed');
  }
  if (failedSubresources.length > 0) throw new Error(`subresource load failures: ${failedSubresources.join(', ')}`);

  const initialLoadingPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await initialLoadingPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  await setupMockApi(initialLoadingPage, { delayedBackend: 'howmuch' });
  await initialLoadingPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'domcontentloaded' });
  if (!await initialLoadingPage.locator('#invoicesLoading').isVisible()) {
    throw new Error('initial Invoices load should show its loading state');
  }
  if (await initialLoadingPage.locator('#invoicesEmpty').isVisible()) {
    throw new Error('Invoices empty state must stay hidden until initial data finishes loading');
  }
  await initialLoadingPage.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');

  const authPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await setupMockApi(authPage);
  await authPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  const promptStatus = '.auth-modal #status:not([hidden]) .status-text';
  const promptControls = async () => ({
    password: await authPage.locator('#passwordInput').boundingBox(),
    submit: await authPage.locator('#authSubmit').boundingBox(),
  });
  const promptStatusOnTop = () => authPage.locator('#status').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.left + 20, rect.top + rect.height / 2));
  });
  const controlsBeforeError = await promptControls();
  await authPage.locator('#passwordInput').fill('wrong');
  await authPage.locator('#authSubmit').click();
  await authPage.locator(promptStatus).waitFor({ state: 'visible' });
  assert.equal((await authPage.locator(promptStatus).textContent()).trim(), 'Invalid password');
  assert.equal(await promptStatusOnTop(), true, 'a wrong-password message must be readable over the password prompt, not under it');
  assert.deepEqual(await promptControls(), controlsBeforeError, 'a wrong-password message must not move the password field or Submit');
  await authPage.locator('#passwordInput').fill('test');
  await authPage.locator('#authSubmit').click();
  await authPage.waitForSelector('.invoice-section[data-bucket="nongst"] tr[data-id]');
  assert.equal(await authPage.locator('.auth-modal #status').count(), 0, 'the status line should return to the page after sign-in');
  assert.equal(await authPage.locator('#status').isVisible(), false, 'a prompt message must not outlive the prompt');

  // A session that expires during Detect GST: the stop reason replaces the
  // progress text, is readable over the prompt, and is gone after sign-in.
  let gstTagRequests = 0;
  await authPage.route('**/gst-tags/pending*', (route) => {
    gstTagRequests++;
    return route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
  });
  await authPage.locator('#detectGstBtn').click();
  await authPage.locator('#authOverlay').waitFor({ state: 'visible' });
  await authPage.locator(promptStatus).waitFor({ state: 'visible' });
  assert.equal((await authPage.locator(promptStatus).textContent()).trim(), 'GST detection stopped. Sign in and try again.');
  assert.equal(await promptStatusOnTop(), true, 'the GST stop reason must be readable over the password prompt');
  assert.deepEqual(await promptControls(), controlsBeforeError, 'the GST stop reason must not move the password field or Submit');
  assert.equal(gstTagRequests, 1);
  await authPage.locator('#passwordInput').fill('test');
  await authPage.locator('#authSubmit').click();
  await authPage.locator('#authOverlay').waitFor({ state: 'hidden' });
  assert.equal(await authPage.locator('#status').isVisible(), false, 'no "Detecting GST" or "Sign in" text may remain after sign-in');
  assert.equal(await authPage.locator('#detectGstBtn').isDisabled(), false);

  // An outcome that was already on the page is not hidden by the prompt and
  // is not lost by signing in.
  const statusPlace = () => authPage.locator('#status').evaluate((element) => ({
    slot: element.parentElement.dataset.statusSlot,
    text: element.querySelector('.status-text').textContent,
    shown: !element.hidden,
  }));
  await authPage.evaluate(async () => {
    const core = await import('/lib/core.js');
    core.showStatus('success', 'Receipt deleted');
    core.showPasswordPrompt();
  });
  assert.deepEqual(await statusPlace(), { slot: 'auth', text: 'Receipt deleted', shown: true });
  assert.equal(await promptStatusOnTop(), true, 'an outcome from before the prompt must be readable over it');
  await authPage.locator('#passwordInput').fill('test');
  await authPage.locator('#authSubmit').click();
  await authPage.locator('#authOverlay').waitFor({ state: 'hidden' });
  assert.deepEqual(await statusPlace(), { slot: 'page', text: 'Receipt deleted', shown: true },
    'an outcome that was not about the prompt must survive sign-in');
  // The preview has no reserved line, so it leaves an older outcome on the page
  // instead of laying it over the receipt.
  await authPage.locator('.invoice-section .inv-preview-btn').first().click();
  await authPage.waitForSelector('#previewOverlay.active');
  assert.equal((await statusPlace()).slot, 'page');
  await authPage.locator('#previewClose').click();
  await authPage.waitForSelector('#previewOverlay:not(.active)');
  assert.deepEqual(await statusPlace(), { slot: 'page', text: 'Receipt deleted', shown: true });

  const receiptFailurePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await receiptFailurePage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
    localStorage.setItem('claim_manager_rejected_matches', JSON.stringify(['claim-2::receipt-1.pdf']));
  });
  const receiptFailureState = { failReceiptList: false };
  await setupMockApi(receiptFailurePage, receiptFailureState);
  await receiptFailurePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  await receiptFailurePage.waitForSelector('#matchReviewSection:not([hidden]) .match-review-item');
  receiptFailureState.failReceiptList = true;
  await receiptFailurePage.locator('#refreshBtn').click();
  await receiptFailurePage.waitForSelector('#receiptList .empty-state', { state: 'attached' });
  await receiptFailurePage.waitForFunction(() => (
    document.querySelectorAll('#matchReviewList .match-review-item').length === 0
  ));
  await receiptFailurePage.waitForTimeout(250);
  const rejectedAfterListFailure = await receiptFailurePage.evaluate(() => (
    JSON.parse(localStorage.getItem('claim_manager_rejected_matches') || '[]')
  ));
  if (rejectedAfterListFailure.join(',') !== 'claim-2::receipt-1.pdf') {
    throw new Error('failed receipt loads must not erase dismissed matches');
  }

  const desktopPage = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await desktopPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  const desktopMemo = 'ANTHROPIC CLAUDE TEAM – December workshop licences';
  await setupMockApi(desktopPage, {
    todos: [
      { ...todos[0], description: desktopMemo },
      { ...todos[1], description: 'InternationalDesignConferenceRegistrationForTeachers2026' },
    ],
  });
  await desktopPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  const invoiceContainerWidth = await desktopPage.locator('.container').evaluate((element) => element.getBoundingClientRect().width);
  assert.equal(invoiceContainerWidth, 1240, 'Invoices should use the shared desktop container width');
  const desktopRow = desktopPage.locator('.invoice-section[data-bucket="nongst"] tr[data-id]');
  const rowLayout = () => desktopRow.evaluate((row) => ({
    height: row.getBoundingClientRect().height,
    cells: [...row.children].map((cell) => {
      const { x, width } = cell.getBoundingClientRect();
      return { x, width };
    }),
  }));
  const desktopViewLayout = await rowLayout();
  const actionOverflow = await desktopRow.evaluate((row) => {
    const cell = row.querySelector('td.col-actions').getBoundingClientRect();
    return Math.max(...[...row.querySelectorAll('.inv-row-actions button')].map((button) => button.getBoundingClientRect().right - cell.right));
  });
  assert.ok(actionOverflow <= 0, `labelled invoice actions must stay inside the Actions cell, overflow ${actionOverflow}px`);
  await desktopRow.locator('.inv-description-memo').dblclick();
  await desktopRow.locator('.inv-edit-input').waitFor();
  const desktopEditLayout = await rowLayout();
  assert.ok(Math.abs(desktopViewLayout.height - desktopEditLayout.height) <= 1, 'Memo editing should not change row height');
  assert.deepEqual(desktopEditLayout.cells, desktopViewLayout.cells, 'Memo editing should not move or resize invoice columns');
  const memoInput = desktopRow.locator('.inv-edit-input');
  assert.equal(await memoInput.inputValue(), desktopMemo);
  assert.ok(await memoInput.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
    'A full invoice memo should be visible while editing, without scrolling');
  await desktopPage.keyboard.press('Escape');
  await desktopPage.setViewportSize({ width: 1024, height: 768 });
  for (const field of ['description', 'remark', 'date', 'amount']) {
    const cell = desktopRow.locator(`[data-field="${field}"]`);
    const isText = field === 'description' || field === 'remark';
    if (isText) await cell.dblclick();
    else await cell.click();
    const { width, clipped } = await cell.evaluate(el => {
      const wrap = el.closest('.invoice-section-table-wrap');
      return { width: el.querySelector('.inv-edit-input').clientWidth, clipped: wrap.scrollWidth > wrap.clientWidth };
    });
    assert.ok(width >= (isText ? 300 : 120) && !clipped, `${field} editor squeezed or clipped at 1024px: ${width}px`);
    await cell.locator('.inv-edit-cancel').click();
  }
  const desktopAmount = desktopRow.locator('[data-field="amount"]');
  const originalAmount = await desktopAmount.innerText();
  await desktopAmount.click();
  await desktopAmount.locator('input').fill('');
  await desktopPage.keyboard.press('Enter');
  assert.ok(await desktopAmount.locator('input').isVisible(), 'a blank amount must not silently save as zero');
  await desktopPage.keyboard.press('Escape');
  assert.equal(await desktopAmount.innerText(), originalAmount);
  for (const width of [1600, 1024, 390]) {
    await desktopPage.setViewportSize({ width, height: 900 });
    for (const field of ['accountCode', 'section', 'taxType']) {
      const cell = desktopRow.locator(`[data-field="${field}"]`);
      await cell.click();
      const bounds = await cell.evaluate((element) => {
        const cellRect = element.getBoundingClientRect();
        const selectRect = element.querySelector('select').getBoundingClientRect();
        return { left: cellRect.left, right: cellRect.right, selectLeft: selectRect.left, selectRight: selectRect.right };
      });
      assert.ok(bounds.selectLeft >= bounds.left && bounds.selectRight <= bounds.right,
        `${field} dropdown must stay inside its cell at ${width}px: ${JSON.stringify(bounds)}`);
      await desktopPage.keyboard.press('Escape');
    }
  }
  await desktopPage.setViewportSize({ width: 1600, height: 900 });
  await desktopPage.locator('#navClaims').click();
  const claimsContainerWidth = await desktopPage.locator('.container').evaluate((element) => element.getBoundingClientRect().width);
  assert.equal(claimsContainerWidth, 1240, 'Claims should share the same desktop width as Invoices so the layout does not jump between tabs');
  const longClaim = desktopPage.locator('.todo-item[data-claim-id="claim-2"]');
  assert.ok(await longClaim.locator('.todo-payee').evaluate(el => el.scrollWidth <= el.clientWidth),
    'a long claim must not overlap its date and amount');
  await desktopPage.locator('#findMatchesBtn').click();
  await desktopPage.locator('.match-change-btn').click();
  const selectedReceipt = desktopPage.locator('#receiptList li[data-key="receipt-1.pdf"]');
  assert.ok(await selectedReceipt.evaluate(el => el.getBoundingClientRect().bottom <= document.getElementById('linkingDock').getBoundingClientRect().top),
    'Change should show the suggested receipt above the linking bar');
  assert.ok(await longClaim.locator('.claim-link-btn').isDisabled(), 'starting the same link again would erase the selection');
  const receiptCheck = selectedReceipt.getByRole('checkbox');
  assert.ok(await receiptCheck.isChecked());
  await receiptCheck.press('Space');
  assert.ok(await desktopPage.locator('#confirmSelection').isDisabled());
  await desktopPage.locator('#cancelSelection').click();
  await selectedReceipt.locator('.link-btn').click();
  await longClaim.locator('.claim-link-btn').click();
  assert.ok(await selectedReceipt.locator('.link-btn').isDisabled());
  assert.ok(await desktopPage.locator('#confirmSelection').isEnabled());

  const shortPage = await browser.newPage({ viewport: { width: 568, height: 390 } });
  await shortPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  await setupMockApi(shortPage);
  await shortPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  await shortPage.locator('.invoice-section[data-bucket="nongst"] .inv-preview-btn').click();
  const shortReviewBounds = await shortPage.locator('#previewReviewBtn').boundingBox();
  if (!shortReviewBounds || shortReviewBounds.y < 0 || shortReviewBounds.y + shortReviewBounds.height > 390) {
    throw new Error(`preview review action must fit a short viewport: ${JSON.stringify(shortReviewBounds)}`);
  }
  await shortPage.locator('#previewReviewBtn').click();
  await shortPage.waitForSelector('#previewOverlay:not(.active)');

  // Earlier browser contexts now share review state; start this shortcut
  // scenario explicitly unreviewed rather than relying on empty localStorage.
  delete invoiceReceipt.invoiceEdits;
  const navigationPage = await browser.newPage();
  await navigationPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  await setupMockApi(navigationPage, { previewNavigation: true });
  await navigationPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  const previewRows = navigationPage.locator('.invoice-section tr[data-id]');
  assert.equal(await previewRows.count(), 2);
  await previewRows.first().locator('.inv-preview-btn').click();
  await navigationPage.waitForFunction(() => document.querySelector('#previewPdf').src.startsWith('blob:'));
  await navigationPage.getByRole('button', { name: 'Previous invoice', exact: true }).waitFor();
  // The preview is one size whatever it holds, so its controls do not move
  // while a receipt loads or from one receipt to the next.
  await navigationPage.waitForFunction(() => {
    const transform = getComputedStyle(document.querySelector('.preview-container')).transform;
    return transform === 'none' || transform === 'matrix(1, 0, 0, 1, 0, 0)';
  });
  const previewControls = () => navigationPage.evaluate(() => ['previewPrevious', 'previewNext', 'previewClose', 'previewReviewBtn'].map((id) => {
    const rect = document.getElementById(id).getBoundingClientRect();
    return [id, Math.round(rect.x), Math.round(rect.y)];
  }));
  const showPreviewMedia = (kind) => navigationPage.evaluate(async (shown) => {
    const pdf = document.getElementById('previewPdf');
    const image = document.getElementById('previewImage');
    pdf.classList.toggle('visible', shown === 'pdf');
    image.classList.toggle('visible', shown === 'image');
    if (shown === 'image') {
      image.src = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/%3E';
      await image.decode();
    } else {
      image.removeAttribute('src');
    }
  }, kind);
  await showPreviewMedia('none');
  const controlsWhileLoading = await previewControls();
  await showPreviewMedia('image');
  assert.deepEqual(await previewControls(), controlsWhileLoading, 'a small receipt image must not move the preview controls');
  await showPreviewMedia('pdf');
  assert.deepEqual(await previewControls(), controlsWhileLoading, 'a loaded PDF must not move the preview controls');
  // An outcome raised over the preview is on top and clear of the controls.
  await navigationPage.evaluate(async () => (await import('/lib/core.js')).showStatus('error', 'Save unavailable. Local backup kept.'));
  const previewStatus = await navigationPage.locator('#status').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const footer = document.getElementById('previewReview').getBoundingClientRect();
    return {
      slot: element.parentElement.dataset.statusSlot,
      onTop: element.contains(document.elementFromPoint(rect.left + 20, rect.top + rect.height / 2)),
      clearOfFooter: rect.bottom <= footer.top,
    };
  });
  assert.deepEqual(previewStatus, { slot: 'preview', onTop: true, clearOfFooter: true });
  await navigationPage.locator('#status .status-dismiss').click();
  assert.equal(await navigationPage.getByRole('button', { name: 'Previous invoice', exact: true }).isDisabled(), true);
  assert.equal(await navigationPage.getByRole('button', { name: 'Next invoice', exact: true }).isEnabled(), true);
  const firstFilename = await navigationPage.locator('#previewFilename').textContent();
  await navigationPage.getByRole('button', { name: 'Next invoice', exact: true }).press('Enter');
  assert.notEqual(await navigationPage.locator('#previewFilename').textContent(), firstFilename, 'Enter on a focused navigation button must navigate, not confirm');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'false');
  await navigationPage.getByRole('button', { name: 'Previous invoice', exact: true }).press('Space');
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), firstFilename);
  await navigationPage.keyboard.press('ArrowLeft');
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), firstFilename, 'left at the first line should stop');
  await navigationPage.keyboard.press('Enter');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'Enter should review the current line');
  assert.equal(await navigationPage.locator('#previewOverlay.active').count(), 1, 'Enter should keep the preview open');
  await navigationPage.keyboard.press('Enter');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'Enter again should unreview the line');
  await navigationPage.keyboard.press('ArrowRight');
  await navigationPage.waitForFunction(() => document.querySelector('#previewPdf').src.startsWith('blob:'));
  const secondFilename = await navigationPage.locator('#previewFilename').textContent();
  assert.notEqual(secondFilename, firstFilename, 'right should follow displayed row order');
  await navigationPage.keyboard.press('Enter');
  assert.equal(await previewRows.last().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'Enter after navigation must review the new line');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'false');
  await navigationPage.keyboard.press('ArrowRight');
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), secondFilename, 'right at the last line should stop');
  await navigationPage.keyboard.press('ArrowLeft');
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), firstFilename);
  assert.equal(await navigationPage.locator('#previewReviewBtn').getAttribute('aria-pressed'), 'false');
  await navigationPage.locator('#previewClose').press('Enter');
  assert.equal(await navigationPage.locator('#previewOverlay.active').count(), 0, 'Enter on Close must close the preview');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'closing must not review the line');
  await previewRows.first().locator('.inv-preview-btn').click();
  await navigationPage.keyboard.press('Escape');
  assert.equal(await previewRows.first().locator('.inv-preview-btn:focus').count(), 1, 'Escape returns focus to the opener');
  await navigationPage.keyboard.press('Enter');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'reopening must not review the line');
  await navigationPage.keyboard.press('Escape');

  await previewRows.last().locator('.inv-review-btn').click();
  await previewRows.first().locator('.inv-preview-btn').click();
  await navigationPage.getByRole('button', { name: 'Confirm invoice line and open the next one' }).waitFor();
  await navigationPage.locator('#previewReviewBtn').dblclick();
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'tick must confirm the original line');
  assert.equal(await navigationPage.locator('#previewOverlay.active').count(), 1, 'tick should keep the next preview open');
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), secondFilename, 'tick should advance in the same order as ArrowRight');
  assert.equal(await navigationPage.locator('#previewReviewBtn').getAttribute('aria-pressed'), 'false', 'advancing must not review the next line');
  await navigationPage.locator('#previewReviewBtn').click();
  await navigationPage.waitForSelector('#previewOverlay:not(.active)');
  assert.equal(await previewRows.last().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'last tick should confirm and close without wrapping');
  await previewRows.last().locator('.inv-preview-btn').click();
  await navigationPage.locator('#previewReviewBtn').click();
  await navigationPage.waitForSelector('#previewOverlay:not(.active)');
  assert.equal(await previewRows.last().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'tick on an already reviewed line must not toggle it off');
  await navigationPage.waitForFunction(() => document.querySelectorAll('.invoice-section .invoice-push-btn:disabled').length === 0);
  await navigationPage.reload({ waitUntil: 'networkidle' });
  assert.equal(await navigationPage.locator('.inv-review-btn[aria-pressed="true"]').count(), 2, 'both confirmations must persist across reload');

  await previewRows.first().locator('.inv-preview-btn').click();
  const previewAmountInput = navigationPage.getByRole('spinbutton', { name: 'Registered amount (SGD)' });
  await previewAmountInput.fill('19.87');
  await previewAmountInput.press('Enter');
  assert.equal(await navigationPage.locator('#previewOverlay.active').count(), 1, 'saving amount with Enter must not confirm or advance');
  assert.equal(await previewRows.first().locator('[data-field="amount"]').innerText(), 'S$19.87');
  assert.equal(await previewRows.first().locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'manual preview edits must preserve reviewed snapshots just like table edits');
  await previewAmountInput.fill('-1');
  await navigationPage.getByRole('button', { name: 'Next invoice', exact: true }).click();
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), firstFilename, 'invalid amounts must not save or navigate');
  await previewAmountInput.press('Escape');
  assert.equal(await previewAmountInput.inputValue(), '19.87', 'Escape cancels the unsaved amount without closing');
  await previewAmountInput.fill('20.96');
  await navigationPage.getByRole('button', { name: 'Next invoice', exact: true }).click();
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), secondFilename);
  assert.equal(await previewRows.first().locator('[data-field="amount"]').innerText(), 'S$20.96', 'navigation must save the outgoing line');
  assert.equal(await previewAmountInput.inputValue(), '16.00', 'the next invoice must show its own registered amount');
  assert.equal(await navigationPage.getByRole('button', { name: 'Next invoice', exact: true }).isDisabled(), true);
  await previewAmountInput.fill('27.43');
  await navigationPage.getByRole('button', { name: 'Previous invoice', exact: true }).click();
  assert.equal(await previewAmountInput.inputValue(), '20.96');
  await previewAmountInput.fill('999');
  await previewAmountInput.press('Escape');
  await navigationPage.keyboard.press('Escape');
  await navigationPage.waitForLoadState('networkidle');
  await navigationPage.reload({ waitUntil: 'networkidle' });
  assert.equal(await previewRows.first().locator('[data-field="amount"]').innerText(), 'S$20.96');
  assert.equal(await previewRows.last().locator('[data-field="amount"]').innerText(), 'S$27.43', 'preview edits must persist to their own lines');
  assert.equal(await navigationPage.locator('.inv-review-btn[aria-pressed="true"]').count(), 2);

  // The preview edits description, account, type and tax code like the table,
  // and Confirm & next still follows the opening order after the line moves.
  const editedId = await previewRows.first().getAttribute('data-id');
  const editedRow = navigationPage.locator(`tr[data-id="${editedId}"]`);
  const fieldPatches = [];
  navigationPage.on('request', (request) => {
    if (request.url().endsWith('/invoice-edits') && request.method() === 'PATCH') fieldPatches.push(request.postDataJSON().patch);
  });
  await editedRow.locator('.inv-preview-btn').click();
  const previewDescription = navigationPage.getByRole('textbox', { name: 'Description' });
  await previewDescription.fill('Team lunch for class');
  await previewDescription.press('Enter');
  assert.equal(await navigationPage.locator('#previewOverlay.active').count(), 1, 'saving the description with Enter must not confirm or advance');
  assert.match(await editedRow.locator('[data-field="description"]').innerText(), /Team lunch for class/);
  const accountSaved = navigationPage.waitForRequest((request) => request.url().endsWith('/invoice-edits')
    && request.method() === 'PATCH' && request.postDataJSON().patch.accountCode === '111');
  await navigationPage.getByRole('combobox', { name: 'Account' }).selectOption('111');
  await accountSaved;
  assert.equal(await editedRow.locator('[data-field="accountCode"]').innerText(), 'alpha Expenses - 111');
  const otherType = (await navigationPage.getByRole('combobox', { name: 'Bill type' }).inputValue()) === 'transport' ? 'gst' : 'transport';
  await navigationPage.getByRole('combobox', { name: 'Bill type' }).selectOption(otherType);
  if (otherType === 'transport') {
    assert.equal(await navigationPage.getByRole('combobox', { name: 'Account' }).inputValue(), '451', 'a transport line shows the account the type switched it to');
  } else {
    assert.equal(await navigationPage.getByRole('combobox', { name: 'Tax code' }).inputValue(), 'INPUTY24', 'a GST line shows the tax code the type switched it to');
  }
  assert.equal(await editedRow.locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'preview field edits keep the line reviewed');
  await navigationPage.locator('#previewReviewBtn').click();
  assert.equal(await navigationPage.locator('#previewFilename').textContent(), secondFilename, 'Confirm & next follows the order the preview opened with');
  await navigationPage.keyboard.press('Escape');
  await navigationPage.waitForLoadState('networkidle');
  assert.ok(fieldPatches.some((patch) => patch.description === 'Team lunch for class'), 'description saves through invoice edits');
  await navigationPage.reload({ waitUntil: 'networkidle' });
  assert.match(await editedRow.locator('[data-field="description"]').innerText(), /Team lunch for class/);
  assert.equal(await editedRow.locator('[data-field="section"]').innerText(), otherType === 'transport' ? 'Transport' : 'GST');
  await navigationPage.close();

  const conflictReceipts = [1, 2, 3].map(n => ({
    key: `conflict-${n}.pdf`, originalName: `Conflict ${n}.pdf`,
    linkedClaimIds: [`conflict-claim-${n}`], linkedClaimsBackend: 'howmuch',
    taggedAmount: n * 11, taggedCurrency: 'SGD', taggedGstShown: false,
  }));
  let releasePreviewSave;
  const previewSaveGate = new Promise(resolve => { releasePreviewSave = resolve; });
  let previewSaveStarted;
  const previewSaveStart = new Promise(resolve => { previewSaveStarted = resolve; });
  const conflictPage = await browser.newPage();
  await conflictPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  await setupMockApi(conflictPage, {
    receipts: conflictReceipts,
    todos: [1, 2, 3].map(n => ({ id: `conflict-claim-${n}`, date: `2026-06-2${n}`, description: `Conflict ${n}`, amount: n * 11 })),
    holdInvoiceSave: async body => {
      if (body.claimId === 'conflict-claim-1') { previewSaveStarted(); await previewSaveGate; }
    },
  });
  await conflictPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  const conflictRows = conflictPage.locator('.invoice-section tr[data-id]');
  await conflictRows.first().locator('.inv-preview-btn').click();
  await conflictPage.locator('#previewReviewBtn').click();
  await previewSaveStart;
  assert.equal(await conflictPage.locator('#previewFilename').textContent(), 'Conflict 2.pdf');
  conflictReceipts[0].invoiceEdits = { revision: '100', lines: { 'howmuch::conflict-claim-1': { remark: 'Agent decision' } } };
  const oldSecondRow = await conflictRows.nth(1).elementHandle();
  releasePreviewSave();
  await conflictPage.waitForFunction(row => !row.isConnected, oldSecondRow);
  assert.equal(await conflictPage.locator('#previewOverlay.active').count(), 0, 'a conflict rebuild must close the preview before its captured row becomes stale');
  await conflictPage.keyboard.press('ArrowRight');
  await conflictPage.keyboard.press('Enter');
  assert.equal(conflictReceipts[0].invoiceEdits.revision, '100', 'conflicted review must not be blindly retried');
  await conflictRows.nth(1).locator('.inv-preview-btn').click();
  await conflictPage.locator('#previewReviewBtn').click();
  assert.equal(await conflictRows.nth(1).locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'reopened preview must target the live row');
  assert.equal(await conflictPage.locator('#previewFilename').textContent(), 'Conflict 3.pdf', 'reopened preview must advance using the rebuilt rows');
  await conflictPage.keyboard.press('Escape');
  await conflictPage.close();

  const compactPage = await browser.newPage({ viewport: { width: 320, height: 700 } });
  await compactPage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  await setupMockApi(compactPage);
  await compactPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
  const compactLayout = await compactPage.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: innerWidth,
    themeRight: document.querySelector('#themeToggle')?.getBoundingClientRect().right || Infinity,
    backendVisible: Boolean(document.querySelector('#claimsBackend')?.getBoundingClientRect().width),
  }));
  if (compactLayout.bodyWidth > compactLayout.viewportWidth || compactLayout.themeRight > compactLayout.viewportWidth) {
    throw new Error(`320px header overflowed: ${JSON.stringify(compactLayout)}`);
  }
  if (!compactLayout.backendVisible) throw new Error('backend selector should be visible on compact Invoices view');

  // Labelled header controls must fit at every layout, including with "Needs attention" showing.
  await compactPage.evaluate(() => { document.querySelector('#settingsAlert').hidden = false; });
  for (const width of [320, 375, 430, 600, 601, 700, 701, 1000, 1001, 1024, 1180, 1280]) {
    await compactPage.setViewportSize({ width, height: 700 });
    const header = await compactPage.evaluate(() => {
      const rects = [...document.querySelectorAll('.app-brand, .app-nav, .app-header-controls > *')]
        .filter((element) => element.getBoundingClientRect().width > 1)
        .map((element) => element.getBoundingClientRect());
      const overlap = rects.some((a, i) => rects.some((b, j) => j > i
        && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5));
      return { pageWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, right: Math.max(...rects.map((rect) => rect.right)), overlap };
    });
    assert.ok(header.pageWidth <= header.viewportWidth && header.right <= header.viewportWidth && !header.overlap,
      `header controls must fit at ${width}px: ${JSON.stringify(header)}`);
  }
  await compactPage.evaluate(() => { document.querySelector('#settingsAlert').hidden = true; });

  // Row labels must not squeeze the names, and the labelled Close keeps its icon on a phone.
  await compactPage.locator('#navClaims').click();
  await compactPage.waitForSelector('#receiptList li[data-key] .delete-btn', { state: 'attached' });
  for (const width of [1280, 1024, 768]) {
    await compactPage.setViewportSize({ width, height: 700 });
    const narrowest = await compactPage.evaluate(() => Math.min(...[...document.querySelectorAll('#receiptList li[data-key] .receipt-info, #todoList .todo-item .todo-content')]
      .map((element) => element.getBoundingClientRect().width)));
    assert.ok(narrowest >= 150, `row text must keep a readable width beside Link and Delete at ${width}px, got ${narrowest}px`);
  }
  await compactPage.setViewportSize({ width: 320, height: 700 });
  await compactPage.locator('#settingsBtn').click();
  await compactPage.waitForSelector('#settingsDialog[open]');
  const settingsCloseParts = await compactPage.locator('#settingsClose').evaluate((button) => {
    const box = button.getBoundingClientRect();
    return [...button.children].map((child) => {
      const rect = child.getBoundingClientRect();
      return { width: rect.width, inside: rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 };
    });
  });
  assert.ok(settingsCloseParts.length === 2 && settingsCloseParts.every((part) => part.width >= 12 && part.inside),
    `Settings Close must show its icon and its word on a phone: ${JSON.stringify(settingsCloseParts)}`);
  await compactPage.locator('#settingsClose').click();

  const foodKey = '2026-10-21_140217_0f8c6339_2026-09-29_foodpanda_219.30.pdf';
  const foodLineId = `howmuch::${foodKey}::food-claim`;
  const food = { key: foodKey, originalName: '2026-09-29_foodpanda_219.30.pdf',
    uploaded: '2026-10-21T14:02:17Z', linkedClaimIds: ['food-claim'], linkedClaimsBackend: 'howmuch',
    taggedAmount: 219.30, taggedCurrency: 'SGD', taggedGstShown: true, taggedGstAmount: 0.12, taggedGstSource: 'fixture-ai' };
  const foodState = { receipts: [food], todos: [{ id: 'food-claim', date: '2026-09-29',
    payee: 'Foodpanda', description: 'ABC meetup #10', amount: 219.30, accountName: 'Personal Visa' }] };
  const foodPage = async (legacy) => {
    const p = await browser.newPage({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2 });
    await p.addInitScript(({ legacy, foodLineId }) => {
      localStorage.setItem('claim_manager_auth', 'test');
      localStorage.setItem('claim_manager_remember', 'true');
      if (legacy) localStorage.setItem('claim_manager_invoice_edits', JSON.stringify({ [foodLineId]: legacy }));
    }, { legacy, foodLineId });
    await setupMockApi(p, foodState);
    await p.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
    return p;
  };
  const mac = await foodPage({ section: 'nongst', gstShown: false, taxType: 'NRINPUT', remark: 'Platform-fee GST only' });
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].taxType, 'NRINPUT', 'legacy edits should migrate to the server');
  const other = await foodPage({ section: 'gst', gstShown: true, taxType: 'INPUTY24' });
  const foodRow = p => p.locator('.invoice-section[data-bucket="nongst"] tr[data-id]');
  assert.match(await foodRow(other).locator('[data-field="taxType"]').innerText(), /^NRINPUT\b/);
  assert.match(await foodRow(other).innerText(), /S\$219\.30/);
  assert.equal(await other.evaluate(id => JSON.parse(localStorage.getItem('claim_manager_invoice_edits'))[id].taxType, foodLineId), 'INPUTY24', 'old local edits remain backed up, but do not beat shared overrides');
  await foodRow(mac).locator('.inv-description-remark').dblclick();
  await foodRow(mac).getByLabel('Remark').fill('Shared platform-fee exception');
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    foodRow(mac).getByLabel('Remark').press('Enter'),
  ]);
  await other.reload({ waitUntil: 'networkidle' });
  assert.match(await foodRow(other).innerText(), /Shared platform-fee exception/);
  await Promise.all([
    other.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    foodRow(other).locator('.inv-review-btn').click(),
  ]);
  await mac.reload({ waitUntil: 'networkidle' });
  assert.equal(await foodRow(mac).locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'review state syncs across browser contexts');

  const beforeNoOps = food.invoiceEdits.revision;
  for (const field of ['description', 'remark', 'date', 'amount']) {
    const cell = foodRow(mac).locator(`[data-field="${field}"]`);
    if (field === 'description' || field === 'remark') await cell.dblclick();
    else await cell.click();
    await cell.locator('.inv-edit-input').press('Enter');
  }
  for (const field of ['accountCode', 'taxType']) {
    await foodRow(mac).locator(`[data-field="${field}"]`).click();
    await mac.keyboard.press('Tab');
    await foodRow(mac).locator(`[data-field="${field}"] select`).waitFor({ state: 'detached' });
  }
  await mac.waitForLoadState('networkidle');
  assert.equal(food.invoiceEdits.revision, beforeNoOps, 'unchanged field commits must not write or erase shared review');
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].reviewed, true);

  const dateCell = foodRow(mac).locator('[data-field="date"]');
  await dateCell.click();
  await dateCell.locator('input').fill('');
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    dateCell.locator('input').press('Enter'),
  ]);
  await other.reload({ waitUntil: 'networkidle' });
  assert.equal(await foodRow(other).locator('[data-field="date"]').innerText(), '—', 'cleared dates must stay cleared in another browser');
  await dateCell.click();
  await dateCell.locator('input').fill('2026-09-29');
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    dateCell.locator('input').press('Enter'),
  ]);

  let releaseList;
  const listGate = new Promise(resolve => { releaseList = resolve; });
  const listStarted = new Promise(resolve => {
    foodState.holdList = async () => { resolve(); await listGate; };
  });
  await mac.locator('#invoicesRefreshBtn').click();
  await listStarted;
  // Programmatic callbacks can still finish during Refresh, even though the
  // busy table now blocks both pointer and keyboard interaction.
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    foodRow(mac).locator('.inv-review-btn').dispatchEvent('click'),
  ]);
  delete foodState.holdList;
  releaseList();
  await mac.waitForFunction(() => !document.querySelector('#invoicesSections').hasAttribute('aria-busy'));
  assert.equal(await foodRow(mac).locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'a delayed list must not replace a newer completed edit');
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    foodRow(mac).locator('.inv-review-btn').click(),
  ]);

  if (process.env.SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
    await mac.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'invoice-shared-nongst.png') });
  }
  // Simulate an agent editing after this browser's last read.
  food.invoiceEdits = { revision: '100', lines: { 'howmuch::food-claim': {
    section: 'nongst', gstShown: false, taxType: 'NRINPUT', remark: 'Newer agent decision',
  } } };
  await foodRow(other).locator('[data-field="section"]').click();
  await foodRow(other).locator('select').selectOption('gst');
  await other.waitForFunction(() => document.querySelector('#status').textContent.includes('Local backup kept'));
  await foodRow(other).waitFor();
  assert.match(await foodRow(other).innerText(), /Newer agent decision/);
  assert.equal(food.invoiceEdits.revision, '100', 'stale write must not replace agent state');
  assert.equal(await other.evaluate(id => JSON.parse(localStorage.getItem('claim_manager_invoice_edits'))[id].section, foodLineId), 'gst');
  if (process.env.SCREENSHOT_DIR) await other.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'invoice-shared-conflict.png') });
  foodState.failReceiptList = true;
  await other.locator('#invoicesRefreshBtn').click();
  await other.waitForFunction(() => !document.querySelector('#invoicesSections').hasAttribute('aria-busy'));
  assert.match(await foodRow(other).innerText(), /Newer agent decision/, 'failed refresh must retain the last known conflict state');
  assert.equal(await foodRow(other).locator('.inv-review-btn').getAttribute('aria-pressed'), 'false');
  await foodRow(other).locator('.inv-review-btn').click();
  await other.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn').click();
  await other.waitForFunction(() => document.querySelector('#status').textContent.includes('resolve them before pushing'));
  delete foodState.failReceiptList;
  await other.reload({ waitUntil: 'networkidle' });
  foodState.failInvoiceSave = true;
  await foodRow(other).locator('[data-field="section"]').click();
  await foodRow(other).locator('select').selectOption('gst');
  await other.waitForFunction(() => document.querySelector('#status').textContent.includes('Save unavailable'));
  assert.equal(food.invoiceEdits.revision, '100');
  await other.locator('.invoice-section[data-bucket="gst"] .inv-review-btn').click();
  await other.locator('.invoice-section[data-bucket="gst"] .invoice-push-btn').click();
  await other.waitForFunction(() => document.querySelector('#status').textContent.includes('resolve them before pushing'));
  foodState.failInvoiceSave = false;
  let releaseRecoveryList;
  const recoveryListGate = new Promise(resolve => { releaseRecoveryList = resolve; });
  const recoveryListStarted = new Promise(resolve => {
    foodState.holdList = async () => { resolve(); await recoveryListGate; };
  });
  await other.locator('#invoicesRefreshBtn').click();
  await recoveryListStarted;
  const failedReviewButton = other.locator('.invoice-section[data-bucket="gst"] .inv-review-btn');
  await failedReviewButton.focus();
  assert.equal(await failedReviewButton.evaluate(button => document.activeElement === button), false,
    'Refresh must block keyboard focus on failed lines, not accept edits that cannot be shared');
  assert.equal(await other.locator('#invoicesSections').evaluate(el => el.inert), true);
  delete foodState.holdList;
  releaseRecoveryList();
  await other.waitForFunction(() => !document.querySelector('#invoicesSections').hasAttribute('aria-busy'));
  assert.equal(await other.locator('#invoicesSections').evaluate(el => el.inert), false);
  await foodRow(other).locator('.inv-review-btn').focus();
  await Promise.all([
    other.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    other.keyboard.press('Enter'),
  ]);
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].reviewed, true,
    'keyboard edits after successful recovery must be shared');
  await other.reload({ waitUntil: 'networkidle' });
  await foodRow(other).waitFor();
  // A reset tombstone must ignore old browser overrides, then a deliberate
  // Type edit must persist the complete normalized tax/account decision.
  foodState.failInvoiceSave = false;
  food.invoiceEdits = { revision: '101', lines: { 'howmuch::food-claim': {} } };
  await mac.reload({ waitUntil: 'networkidle' });
  const gstRow = mac.locator('.invoice-section[data-bucket="gst"] tr[data-id]');
  await gstRow.waitFor();
  await gstRow.locator('[data-field="section"]').click();
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    gstRow.locator('select').selectOption('nongst'),
  ]);
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].section, 'nongst');
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].gstShown, false);
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].taxType, 'NRINPUT');
  await other.reload({ waitUntil: 'networkidle' });
  await foodRow(other).waitFor();
  assert.equal(food.taggedGstShown, true);
  assert.equal(food.taggedGstAmount, 0.12);
  assert.equal(food.taggedGstSource, 'fixture-ai');
  await Promise.all([
    mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.status() === 200),
    foodRow(mac).locator('.inv-review-btn').click(),
  ]);
  foodState.todos[0].amount = 220.30;
  await other.reload({ waitUntil: 'networkidle' });
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].reviewed, false, 'source changes must persist review invalidation');
  foodState.todos[0].amount = 219.30;
  await mac.reload({ waitUntil: 'networkidle' });
  assert.equal(await foodRow(mac).locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'an old review must not resurrect when source data reverts');

  // Reverse completion order: refreshed source arrives before a review save.
  let releaseEarlyList;
  const earlyListGate = new Promise(resolve => { releaseEarlyList = resolve; });
  const earlyListStarted = new Promise(resolve => {
    foodState.holdList = async () => { resolve(); await earlyListGate; };
  });
  let releaseReview;
  const reviewGate = new Promise(resolve => { releaseReview = resolve; });
  const reviewStarted = new Promise(resolve => {
    foodState.holdInvoiceSave = async body => {
      if (body.patch.reviewed === true) { resolve(); await reviewGate; }
    };
  });
  foodState.todos[0].amount = 220.30;
  await mac.locator('#invoicesRefreshBtn').click();
  await earlyListStarted;
  await foodRow(mac).locator('.inv-review-btn').dispatchEvent('click');
  await reviewStarted;
  const earlyListReturned = mac.waitForResponse(r => new URL(r.url()).pathname === '/list');
  delete foodState.holdList;
  releaseEarlyList();
  await earlyListReturned;
  await mac.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  releaseReview();
  await mac.waitForFunction(() => !document.querySelector('#invoicesSections').hasAttribute('aria-busy'));
  await mac.waitForLoadState('networkidle');
  assert.equal(food.invoiceEdits.lines['howmuch::food-claim'].reviewed, false, 'source invalidation must persist after a delayed review save');
  delete foodState.holdInvoiceSave;
  foodState.todos[0].amount = 219.30;
  await mac.reload({ waitUntil: 'networkidle' });
  assert.equal(await foodRow(mac).locator('.inv-review-btn').getAttribute('aria-pressed'), 'false', 'delayed review must not resurrect after source reversion');

  food.linkedClaimIds.push('food-sibling');
  foodState.todos.push({ ...foodState.todos[0], id: 'food-sibling', description: 'Second linked claim' });
  await mac.reload({ waitUntil: 'networkidle' });
  const siblingRow = mac.locator(`tr[data-id="howmuch::${foodKey}::food-sibling"]`);
  const firstRow = mac.locator(`tr[data-id="${foodLineId}"]`);
  let releaseSave;
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  const saveStarted = new Promise(resolve => {
    foodState.holdInvoiceSave = async body => {
      if (body.claimId === 'food-claim') { resolve(); await saveGate; }
    };
  });
  foodState.failInvoiceClaimId = 'food-claim';
  await firstRow.locator('.inv-description-remark').dblclick();
  await firstRow.getByLabel('Remark').fill('Failed first-line edit');
  await firstRow.getByLabel('Remark').press('Enter');
  await saveStarted;
  await siblingRow.locator('.inv-description-remark').dblclick();
  await siblingRow.getByLabel('Remark').fill('Keep sibling edit');
  await siblingRow.getByLabel('Remark').press('Enter');
  const siblingSaved = mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.request().postDataJSON().claimId === 'food-sibling' && r.status() === 200, { timeout: 5000 });
  releaseSave();
  await siblingSaved;
  assert.equal(food.invoiceEdits.lines['howmuch::food-sibling'].remark, 'Keep sibling edit', 'one failed line must not discard sibling writes');
  delete foodState.failInvoiceClaimId;
  delete foodState.holdInvoiceSave;
  await mac.reload({ waitUntil: 'networkidle' });
  let releaseConflict;
  const conflictGate = new Promise(resolve => { releaseConflict = resolve; });
  const conflictStarted = new Promise(resolve => {
    foodState.holdInvoiceSave = async body => {
      if (body.claimId === 'food-claim') { resolve(); await conflictGate; }
    };
  });
  await firstRow.locator('.inv-description-remark').dblclick();
  await firstRow.getByLabel('Remark').fill('Stale first edit');
  await firstRow.getByLabel('Remark').press('Enter');
  await conflictStarted;
  await siblingRow.locator('.inv-description-remark').dblclick();
  await siblingRow.getByLabel('Remark').fill('Stale sibling edit');
  await siblingRow.getByLabel('Remark').press('Enter');
  food.invoiceEdits = { revision: '200', lines: {
    'howmuch::food-claim': { section: 'nongst', remark: 'Agent first decision' },
    'howmuch::food-sibling': { section: 'nongst', remark: 'Agent sibling decision' },
  } };
  const siblingConflict = mac.waitForResponse(r => r.url().endsWith('/invoice-edits') && r.request().postDataJSON().claimId === 'food-sibling' && r.status() === 409);
  releaseConflict();
  await siblingConflict;
  await mac.waitForFunction(() => document.querySelector('#invoicesSections').textContent.includes('Agent sibling decision'));
  assert.equal(food.invoiceEdits.revision, '200', 'queued siblings must not silently rebase onto a conflict revision');
  delete foodState.holdInvoiceSave;
  await mac.reload({ waitUntil: 'networkidle' });
  // Another writer reviews the sibling against a different source snapshot.
  // Learning that snapshot from a 409 must durably invalidate its review,
  // without requiring another user edit to restart the save queue.
  food.invoiceEdits = { revision: '201', lines: {
    ...food.invoiceEdits.lines,
    'howmuch::food-sibling': { ...food.invoiceEdits.lines['howmuch::food-sibling'],
      reviewed: true, reviewedSnapshot: {}, reviewedSourceSnapshot: {},
    },
  } };
  const siblingInvalidated = mac.waitForResponse(r => r.url().endsWith('/invoice-edits')
    && r.request().postDataJSON().claimId === 'food-sibling' && r.status() === 200, { timeout: 5000 });
  await firstRow.locator('.inv-description-remark').dblclick();
  await firstRow.getByLabel('Remark').fill('Conflicting edit triggers rebuild');
  await firstRow.getByLabel('Remark').press('Enter');
  await siblingInvalidated;
  assert.equal(food.invoiceEdits.lines['howmuch::food-sibling'].reviewed, false,
    'review invalidation queued by a conflict rebuild must reach shared storage');
  await mac.close();
  await other.close();
  console.log('Shared Foodpanda overrides passed (legacy migration, stale local backup, two browsers, review, agent conflict, failed save, unchanged AI GST)');

  const subsetState = {
    receipts: [
      { key: 'shared-subset.pdf', originalName: 'Shared receipt.pdf', linkedClaimIds: ['subset-a', 'subset-b'], linkedClaimsBackend: 'howmuch', taggedGstShown: true },
      { key: 'later-subset.pdf', originalName: 'Later receipt.pdf', linkedClaimIds: ['subset-c'], linkedClaimsBackend: 'howmuch', taggedGstShown: true },
    ],
    todos: [
      { id: 'subset-a', date: '2026-10-01', description: 'First workshop', amount: 10.90 },
      { id: 'subset-b', date: '2026-10-02', description: 'Second workshop', amount: 21.80 },
      { id: 'subset-c', date: '2026-10-03', description: 'Later workshop', amount: 7 },
    ],
  };
  const subsetBills = [];
  async function subsetBrowser() {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      localStorage.setItem('claim_manager_auth', 'test');
      localStorage.setItem('claim_manager_remember', 'true');
    });
    const p = await context.newPage();
    await setupMockApi(p, subsetState);
    await p.route('**/xero/invoices/push', async route => {
      const payload = route.request().postDataJSON();
      subsetBills.push(payload);
      const invoiceID = `subset-bill-${subsetBills.length}`;
      for (const item of payload.lineItems) {
        const receipt = subsetState.receipts.find(r => r.key === item.receiptKey);
        receipt.invoiceEdits.xero = { ...receipt.invoiceEdits.xero,
          [`${item.claimsBackend}::${item.ynabClaimId}`]: { pushKey: invoiceID, invoiceID } };
        receipt.invoiceEdits.revision = String(Number(receipt.invoiceEdits.revision) + 1);
      }
      await route.fulfill({ json: { invoiceID, invoiceNumber: invoiceID, attachments: [], allAttached: true } });
    });
    await p.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
    await p.waitForSelector('.invoice-section tr[data-id]');
    return p;
  }
  let subsetPage = await subsetBrowser();
  const subsetPush = () => subsetPage.locator('.invoice-section[data-bucket="gst"] .invoice-push-btn');
  const subsetRow = id => subsetPage.locator(`tr[data-id="howmuch::shared-subset.pdf::${id}"]`);
  assert.equal(await subsetPush().isDisabled(), true);
  await subsetRow('subset-a').locator('.inv-review-btn').click();
  assert.equal(await subsetPush().isEnabled(), true);
  subsetPage.once('dialog', dialog => dialog.accept('First subset'));
  await subsetPush().click();
  await subsetPage.waitForFunction(() => document.querySelector('#status').textContent.includes('Created draft bill subset-bill-1'));
  assert.deepEqual(subsetBills[0].lineItems.map(item => [item.ynabClaimId, item.amount, item.taxType]), [['subset-a', 10.90, 'INPUTY24']]);
  assert.ok(subsetBills[0].lineItems[0].description.includes('Receipt: p. 1'));
  assert.equal((await require('pdf-lib').PDFDocument.load(Buffer.from(subsetBills[0].receiptPdf.base64, 'base64'))).getPageCount(), 1);
  const draftClaim = subsetPage.locator('[data-action="mark-checked-claimed"]');
  await subsetRow('subset-a').getByText('Draft pushed', { exact: true }).waitFor();
  await subsetRow('subset-a').locator('.inv-review-btn').click();
  assert.ok(await draftClaim.isDisabled(), 'removing the last review must disable claiming this draft');
  await subsetRow('subset-a').locator('.inv-review-btn').click();
  assert.ok(await draftClaim.isEnabled());
  assert.match(await draftClaim.textContent(), /\(1\)/);
  await subsetPage.getByRole('button', { name: 'Start new draft', exact: true }).click({ timeout: 3000 });
  assert.equal(subsetBills.length, 1, 'starting a draft must not send anything');
  assert.equal(await subsetPage.locator('.inv-review-btn:focus').count(), 1, 'restart must focus a remaining review control');
  assert.equal(await subsetPage.locator('.invoice-section-status .invoice-push-result').count(), 0);
  await subsetPage.locator('#invoicePushHistory summary').click();
  assert.equal(await subsetPage.locator('#invoicePushHistory').getByRole('link', { name: 'subset-bill-1', exact: true }).count(), 1);
  assert.ok((await subsetPage.locator('#invoicePushHistory').textContent()).includes('1 line · S$10.90'));
  assert.equal(await subsetPush().isDisabled(), true, 'starting over must not offer the already-pushed selection again');
  await subsetPage.reload({ waitUntil: 'networkidle' });
  assert.equal(await subsetPage.locator('.invoice-section-status .invoice-push-result').count(), 0, 'new draft state must survive reload');
  await subsetPage.locator('#invoicePushHistory summary').click();
  assert.equal(await subsetPage.locator('#invoicePushHistory').getByRole('link', { name: 'subset-bill-1', exact: true }).count(), 1);
  // A fresh browser has no local push history. Shared ownership must still
  // suppress the first line while keeping its unchecked sibling available.
  await subsetPage.context().close();
  subsetPage = await subsetBrowser();
  assert.equal(await subsetRow('subset-a').getByText('Draft pushed', { exact: true }).count(), 1);
  assert.equal(await subsetPush().isDisabled(), true, 'already pushed review is not a new selection in another browser');
  assert.equal(await subsetRow('subset-b').locator('.inv-review-btn').getAttribute('aria-pressed'), 'false');
  await subsetRow('subset-b').locator('.inv-review-btn').click();
  const beforeMixedClaim = markClaimRequests.length;
  await subsetPage.locator('.invoice-section[data-bucket="gst"] .invoice-claim-checked-btn').click();
  await subsetPage.waitForFunction(() => document.querySelector('#status').textContent.includes('Marked 1 checked GST item claimed'));
  assert.equal(markClaimRequests.length, beforeMixedClaim + 1);
  assert.deepEqual(markClaimRequests.at(-1).lineItems.map(item => item.ynabClaimId), ['subset-a'], 'claim action must exclude checked lines not yet pushed');
  assert.equal(await subsetRow('subset-b').locator('.inv-review-btn').getAttribute('aria-pressed'), 'true', 'unchecked-for-push sibling stays reviewed for its later draft');
  await subsetPage.locator('tr[data-id="howmuch::later-subset.pdf::subset-c"] .inv-review-btn').click();
  subsetPage.once('dialog', dialog => dialog.accept('Remaining subset'));
  await subsetPush().click();
  await subsetPage.waitForFunction(() => document.querySelector('#status').textContent.includes('Created draft bill subset-bill-2'));
  assert.deepEqual(subsetBills[1].lineItems.map(item => item.ynabClaimId), ['subset-b', 'subset-c']);
  assert.equal(subsetBills[1].lineItems.reduce((sum, item) => sum + item.amount, 0), 28.80);
  assert.equal((await require('pdf-lib').PDFDocument.load(Buffer.from(subsetBills[1].receiptPdf.base64, 'base64'))).getPageCount(), 2);
  await subsetPage.reload({ waitUntil: 'networkidle' });
  assert.equal(await subsetPush().isDisabled(), true, 'all pushed lines must stay excluded after reload');
  assert.equal(await subsetPage.getByText('Draft pushed', { exact: true }).count(), 3);
  await subsetPage.getByRole('button', { name: 'Start new draft', exact: true }).click();
  assert.equal(await subsetPush().isDisabled(), true, 'starting with no remaining lines must not resend old lines');
  assert.equal(await subsetPage.locator('#invoicesRefreshBtn:focus').count(), 1);
  assert.equal(subsetBills.length, 2);
  await subsetPage.locator('#invoicePushHistory summary').click();
  assert.equal(await subsetPage.locator('#invoicePushHistory').getByRole('link', { name: 'subset-bill-2', exact: true }).count(), 1);
  subsetState.todos = [];
  await subsetPage.reload({ waitUntil: 'networkidle' });
  assert.equal(await subsetPage.locator('.invoice-section').count(), 0);
  await subsetPage.locator('#invoicePushHistory summary').click();
  assert.equal(await subsetPage.locator('#invoicePushHistory').getByRole('link', { name: 'subset-bill-2', exact: true }).count(), 1, 'history must survive an empty invoice list');
  subsetState.todos = [{ id: 'subset-d', date: '2026-10-04', description: 'New workshop', amount: 13.70 }];
  subsetState.receipts.push({ key: 'new-subset.pdf', linkedClaimIds: ['subset-d'], linkedClaimsBackend: 'howmuch', taggedGstShown: true });
  await subsetPage.reload({ waitUntil: 'networkidle' });
  await subsetPage.locator('tr[data-id="howmuch::new-subset.pdf::subset-d"] .inv-review-btn').click();
  subsetPage.once('dialog', dialog => dialog.accept('New draft after sending'));
  await subsetPush().click();
  await subsetPage.waitForFunction(() => document.querySelector('#status').textContent.includes('Created draft bill subset-bill-3'));
  assert.deepEqual(subsetBills[2].lineItems.map(item => item.ynabClaimId), ['subset-d']);
  await subsetPage.getByRole('button', { name: 'Start new draft', exact: true }).click();
  assert.equal(await subsetPage.locator('#invoicePushHistory a').count(), 2, 'starting a later draft must retain both sent records in this browser');
  await subsetPage.context().close();
  console.log('Invoice subset browser contract passed (zero, partial, payload/tax/PDF, fresh browser, subsequent/all, restart without resend, retained history/empty list, reload)');

  for (const [selectedBackend, linkedBackend, readyOnly] of [
    ['howmuch', 'howmuch', false],
    ['ynab', 'ynab', false],
    ['ynab', undefined, false],
    ['howmuch', undefined, true],
  ]) {
    const unlinkPage = await browser.newPage();
    await unlinkPage.addInitScript(backend => {
      localStorage.setItem('claim_manager_auth', 'test');
      localStorage.setItem('claim_manager_remember', 'true');
      localStorage.setItem('claim_manager_backend', backend);
    }, selectedBackend);
    const unlinkState = { receipts: [{
      key: 'unlink.pdf', originalName: 'Unlink receipt.pdf',
      linkedClaimIds: [readyOnly ? 'receipt-ready:unlink.pdf' : 'claim-1'],
      linkedClaimsBackend: linkedBackend, taggedAmount: 15, taggedCurrency: 'SGD',
    }] };
    await setupMockApi(unlinkPage, unlinkState);
    await unlinkPage.goto(`http://127.0.0.1:${port}/invoices`, { waitUntil: 'networkidle' });
    await unlinkPage.waitForSelector('.inv-unlink-btn');
    unlinkPage.once('dialog', dialog => dialog.accept());
    const responsePromise = unlinkPage.waitForResponse(response => response.request().method() === 'DELETE');
    await unlinkPage.locator('.inv-unlink-btn').click();
    const response = await responsePromise;
    assert.equal(response.status(), 200, `invoice unlink: selected=${selectedBackend}, stored=${linkedBackend}, readyOnly=${readyOnly}: ${await response.text()}`);
    await unlinkPage.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Unlinked '));
    await unlinkPage.waitForFunction(() => document.querySelectorAll('.inv-unlink-btn').length === 0);
    assert.equal(await unlinkPage.locator('#invoicesEmpty').isVisible(), true, 'unlinked receipt should leave the invoice list');
    await unlinkPage.close();
  }
  console.log('Invoice unlink browser contract passed (HowMuch, YNAB, legacy YNAB, legacy ready-only under HowMuch)');

  const badgePage = await browser.newPage();
  await badgePage.addInitScript(() => {
    localStorage.setItem('claim_manager_auth', 'test');
    localStorage.setItem('claim_manager_remember', 'true');
  });
  const badgeState = {
    receipts: [
      { key: 'two-claims.pdf', linkedClaimIds: ['claim-1', 'claim-2'], linkedClaimsBackend: 'howmuch' },
      { key: 'ready.pdf', linkedClaimId: 'receipt-ready:ready.pdf', taggedAmount: 8, taggedCurrency: 'SGD' },
      { key: 'no-amount.pdf', linkedClaimId: 'receipt-ready:no-amount.pdf' },
      { key: 'stale.pdf', linkedClaimId: 'no-longer-pending', linkedClaimsBackend: 'howmuch' },
      { key: 'other-backend.pdf', linkedClaimId: 'claim-1', linkedClaimsBackend: 'ynab' },
      { key: 'billed.pdf', linkedClaimId: 'claim-1', linkedClaimsBackend: 'howmuch', xeroInvoiceId: 'already-billed' },
    ],
  };
  await setupMockApi(badgePage, badgeState);
  await badgePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  assert.equal(await badgePage.locator('#invoicesNavBadge').textContent(), '3',
    'badge should count submittable bill lines, including multiple claims per receipt and ready-only items, not stale, other-backend, billed or amountless links');
  await badgePage.locator('#navInvoices').click();
  await badgePage.waitForSelector('.invoice-section tr[data-id]');
  assert.equal(await badgePage.locator('#invoicesNavBadge').textContent(), '3');
  assert.equal(await badgePage.locator('.invoice-section tr[data-id]').count(), 3);
  // A Gmail/amount-tagging refresh must not detach row editors from the submitted model.
  await badgePage.locator('.invoice-section .inv-preview-btn').first().click();
  await badgePage.waitForSelector('#previewOverlay.active');
  await badgePage.evaluate(async () => {
    const { loadReceipts } = await import('/claims.js?v=20261229-preview-fields');
    await loadReceipts();
  });
  await badgePage.waitForSelector('#previewOverlay:not(.active)');
  const readyRow = badgePage.locator('tr[data-id="ynab::ready.pdf::receipt-ready:ready.pdf"]');
  await readyRow.locator('[data-field="amount"]').click();
  await readyRow.locator('[data-field="amount"] input').fill('13');
  await badgePage.keyboard.press('Enter');
  await readyRow.locator('.inv-preview-btn').click();
  await badgePage.locator('#previewReviewBtn').click();
  await badgePage.keyboard.press('Escape');
  const unreviewedRows = badgePage.locator('.invoice-section .inv-review-btn[aria-pressed="false"]');
  while (await unreviewedRows.count()) await unreviewedRows.first().click();
  const badgePush = badgePage.locator('.invoice-section[data-bucket="nongst"] .invoice-push-btn');
  assert.equal(await badgePush.isEnabled(), true, 'review after background refresh must update the submitted model');
  // Review only one of two claims sharing a receipt. The sibling and ready-only
  // line must not leak into the bill or its receipt page plan.
  const firstClaimRow = badgePage.locator('tr[data-id="howmuch::two-claims.pdf::claim-1"]');
  const secondClaimRow = badgePage.locator('tr[data-id="howmuch::two-claims.pdf::claim-2"]');
  await firstClaimRow.locator('.inv-review-btn').click();
  await secondClaimRow.locator('.inv-review-btn').click();
  await readyRow.locator('.inv-review-btn').click();
  assert.equal(await badgePush.isDisabled(), true, 'zero checked lines must not enable Push');
  await firstClaimRow.locator('.inv-review-btn').click();
  assert.equal(await badgePush.isEnabled(), true, 'one checked line must enable a subset push');
  let subsetSummary = '';
  badgePage.once('dialog', async dialog => { subsetSummary = dialog.message(); await dialog.dismiss(); });
  await badgePush.click();
  assert.ok(subsetSummary.includes('1 line · S$16.00'), 'confirmation must total only the checked subset');
  assert.ok(subsetSummary.includes('2 unreviewed'), 'confirmation must explicitly leave unreviewed lines for later');
  await secondClaimRow.locator('.inv-review-btn').click();
  await readyRow.locator('.inv-review-btn').click();
  let pushSummary = '';
  badgePage.once('dialog', async (dialog) => {
    pushSummary = dialog.message();
    await dialog.dismiss();
  });
  await badgePush.click();
  assert.ok(pushSummary.includes('3 lines · S$41.34'), 'submission confirmation must use the edited amount after background refresh');
  let releasePush;
  let pushStarted;
  const pendingPush = new Promise((resolve) => { releasePush = resolve; });
  const startedPush = new Promise((resolve) => { pushStarted = resolve; });
  const submittedBills = [];
  await badgePage.route('**/xero/invoices/push', async (route) => {
    submittedBills.push(route.request().postDataJSON());
    pushStarted();
    await pendingPush;
    await route.fulfill(submittedBills.length === 1
      ? { status: 500, json: { error: 'Test push failed' } }
      : { json: { invoiceID: 'retry-bill', invoiceNumber: 'RETRY', attachments: [], allAttached: true } });
  });
  let releaseReviewSave;
  const pendingReviewSave = new Promise(resolve => { releaseReviewSave = resolve; });
  let reviewSaveStarted;
  const startedReviewSave = new Promise(resolve => { reviewSaveStarted = resolve; });
  badgeState.holdInvoiceSave = async body => {
    if (body.claimId === 'receipt-ready:ready.pdf') {
      reviewSaveStarted();
      await pendingReviewSave;
    }
  };
  await readyRow.locator('.inv-review-btn').click();
  await startedReviewSave;
  await readyRow.locator('.inv-review-btn').click();
  let pushConfirmations = 0;
  const acceptPendingBill = dialog => {
    pushConfirmations++;
    return dialog.accept('Pending bill');
  };
  badgePage.on('dialog', acceptPendingBill);
  await badgePush.dblclick();
  releaseReviewSave();
  await startedPush;
  await badgePage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(pushConfirmations, 1, 'two Push clicks waiting on one save must show only one confirmation');
  assert.equal(submittedBills.length, 1, 'two Push clicks waiting on one save must create only one draft');
  badgePage.removeListener('dialog', acceptPendingBill);
  delete badgeState.holdInvoiceSave;
  await badgePage.evaluate(async () => {
    const { loadReceipts } = await import('/claims.js?v=20261229-preview-fields');
    await loadReceipts();
  });
  assert.equal(await badgePush.isDisabled(), true, 'background refresh must preserve the in-flight push lock');
  await readyRow.locator('[data-field="amount"]').click();
  await readyRow.locator('[data-field="amount"] input').fill('14');
  await badgePage.keyboard.press('Enter');
  assert.equal(await badgePush.isDisabled(), true, 'editing must not re-enable a pending push');
  assert.equal(submittedBills.length, 1);
  assert.equal(submittedBills[0].lineItems.reduce((sum, line) => sum + line.amount, 0), 41.34);
  releasePush();
  await badgePage.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('Test push failed'));
  assert.equal(await badgePush.isEnabled(), true, 'failed push must release the current button for retry');
  badgePage.once('dialog', (dialog) => dialog.accept('Retry bill'));
  await badgePush.click();
  await badgePage.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('Created draft bill RETRY'));
  await badgePage.waitForFunction(() => document.querySelector('.invoice-section[data-bucket="nongst"] .invoice-push-btn')?.disabled);
  assert.equal(submittedBills.length, 2, 'retry should send one new request after the failure');
  assert.equal(submittedBills[1].lineItems.reduce((sum, line) => sum + line.amount, 0), 42.34);
  assert.equal(await badgePush.isDisabled(), true, 'successfully pushed lines must not be offered for another draft');
  await badgePage.locator('.invoice-section[data-bucket="nongst"] .invoice-claim-checked-btn').click();
  await badgePage.waitForFunction(() => document.querySelector('#status').textContent.includes('Marked 3 checked'));
  assert.equal(markClaimRequests.at(-1).lineItems.find(item => item.receiptKey === 'ready.pdf').claimsBackend, 'ynab',
    'receipt-only claimed state must use the same line identity as its push, even with HowMuch selected');

  await readyRow.locator('.inv-preview-btn').click();
  await badgePage.waitForSelector('#previewOverlay.active');
  await badgePage.goBack();
  assert.equal(await badgePage.locator('#claimsView').isVisible(), true);
  assert.equal(await badgePage.locator('#previewOverlay').evaluate((el) => el.classList.contains('active')), false,
    'leaving Invoices with browser Back must close its preview');
  await badgePage.keyboard.press('Enter');
  await badgePage.locator('#navInvoices').click();
  await badgePage.waitForSelector('.invoice-section tr[data-id]');
  await badgePage.locator('#claimsBackend').selectOption('ynab');
  await badgePage.waitForFunction(() => document.querySelectorAll('.invoice-section tr[data-id]').length === 2);
  assert.equal(await badgePage.locator('#invoicesNavBadge').textContent(), '2',
    'badge should follow the selected backend just like submitted lines');
  badgeState.receipts = [];
  await badgePage.locator('#invoicesRefreshBtn').click();
  await badgePage.waitForSelector('#invoicesEmpty:not([hidden])');
  assert.equal(await badgePage.locator('#invoicesNavBadge').isVisible(), false,
    'badge should hide when there are no bill lines to submit');
  await badgePage.close();

  // Untrusted provider fields must round-trip as data in every shared-encoder
  // attribute context, including when an invoice editor focuses its input.
  const attack = `quote" onfocus="window.securityFailure=1" onmouseover="window.securityFailure=1" data-tail="<&'`;
  const securityPage = await browser.newPage();
  await securityPage.addInitScript(() => localStorage.setItem('claim_manager_auth', 'test'));
  await setupMockApi(securityPage, {
    receipts: [
      { ...receiptsPageOne[0], originalName: attack },
      { ...receiptsPageOne[1], originalName: attack, linkedClaimIds: [attack], xeroPendingInvoiceId: undefined },
    ],
    todos: [{ ...todos[0], id: attack, description: attack }, { ...todos[1], description: attack }],
  });
  await securityPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  assert.equal(await securityPage.locator('#receiptList li[data-key]').first().getAttribute('data-name'), attack);
  assert.equal(await securityPage.locator('#todoList .todo-item').first().getAttribute('data-description'), attack);
  assert.equal(await securityPage.locator('[data-receipt-name]').first().getAttribute('data-receipt-name'), attack);
  await securityPage.getByRole('button', { name: 'Find matches', exact: true }).click();
  await securityPage.waitForSelector('.match-preview-btn');
  assert.equal(await securityPage.locator('.match-preview-btn').first().getAttribute('aria-label'), `Preview receipt for ${attack}`);
  assert.equal(await securityPage.locator('[onmouseover], [onfocus]').count(), 0);
  await securityPage.locator('#navInvoices').click();
  const securityRow = securityPage.locator('.invoice-section tr[data-id]').first();
  await securityRow.waitFor();
  assert.ok((await securityRow.getAttribute('data-id')).endsWith(attack));
  await securityRow.locator('[data-field="description"]').dblclick();
  assert.equal(await securityRow.getByLabel('Memo', { exact: true }).inputValue(), attack);
  assert.equal(await securityPage.locator('[onmouseover], [onfocus]').count(), 0);
  assert.equal(await securityPage.evaluate(() => window.securityFailure), undefined);
  await securityPage.keyboard.press('Escape');
  // Legacy HTML named .pdf must not execute in the application's origin.
  await securityPage.route('**/receipt/receipt-2.pdf', route => route.fulfill({
    contentType: 'text/html', body: '<script>parent.securityFailure=1</script>',
  }));
  await securityRow.locator('.inv-preview-btn').click();
  await securityPage.waitForFunction(() => document.querySelector('#previewFilename').textContent.endsWith('(failed to load)'));
  assert.equal(await securityPage.locator('#previewPdf').getAttribute('src'), null);
  assert.equal(await securityPage.evaluate(() => window.securityFailure), undefined);
  await securityPage.close();
  console.log('Security browser contracts passed: six attribute sinks and legacy active-content preview');

  await browser.close();
  server.close();
  console.log('frontend smoke passed');
}

main().catch(async (err) => {
  console.error(err);
  server.close();
  process.exit(1);
});
