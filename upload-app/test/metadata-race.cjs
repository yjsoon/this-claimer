// Race test for receipt metadata writes: the background AI read that follows
// an upload must not undo a link or a manual date made while it was reading.
// Runs the bundled worker against Miniflare's R2, whose conditional writes
// behave like R2's: a metadata-only rewrite keeps the file's etag, so an
// etag check alone cannot see that someone else wrote in between.
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { buildSync } = require('esbuild');
const { getPlatformProxy } = require('wrangler');

const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-race-test-'));
const manifestStub = path.join(outdir, 'manifest.js');
fs.writeFileSync(manifestStub, 'export default "{}";');
buildSync({
  entryPoints: [path.join(__dirname, '..', 'worker', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(outdir, 'worker.cjs'),
  alias: { __STATIC_CONTENT_MANIFEST: manifestStub },
  logLevel: 'silent',
});
const worker = require(path.join(outdir, 'worker.cjs')).default;

function memoryKv() {
  const store = new Map();
  return {
    async get(key, type) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
    async list() { return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

// Records history rows so the test can check what each write claimed to change.
function memoryHistory(rows) {
  return {
    prepare() {
      return { bind: (...values) => ({ async run() { rows.push(values); } }) };
    },
  };
}

// The AI's first answer waits until the test opens the gate, so the test can
// make its edits while the read is in flight.
let aiStarted;
const aiCalled = new Promise((resolve) => { aiStarted = resolve; });
let openGate;
const gate = new Promise((resolve) => { openGate = resolve; });
const answer = {
  amount: 120.06, currency: 'SGD', confidence: 0.95,
  receiptDate: '2026-11-30', receiptDateConfidence: 0.9,
  vendor: 'Singtel', purpose: 'Phone bill',
  gstShown: true, gstAmount: 9.91,
};
global.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  assert.ok(url.startsWith('https://openrouter.ai/'), `unexpected fetch ${url}`);
  aiStarted();
  await gate;
  return new Response(JSON.stringify({ model: 'test-model', choices: [{ message: { content: JSON.stringify(answer) } }] }), {
    headers: { 'content-type': 'application/json' },
  });
};

async function main() {
  const proxy = await getPlatformProxy({ configPath: path.join(__dirname, '..', 'wrangler.toml'), persist: false });
  try {
    const history = [];
    // Runs `beforeAiWrite` once, just before the AI read stores its findings:
    // after its last read of the receipt and before its write, which is where
    // the Singtel bill's link landed.
    const r2 = proxy.env.RECEIPTS;
    let beforeAiWrite;
    const RECEIPTS = {
      get: (...args) => r2.get(...args),
      head: (...args) => r2.head(...args),
      list: (...args) => r2.list(...args),
      delete: (...args) => r2.delete(...args),
      async put(key, body, options) {
        if (beforeAiWrite && options?.customMetadata?.taggedStatus) {
          const hook = beforeAiWrite;
          beforeAiWrite = undefined;
          await hook();
        }
        return r2.put(key, body, options);
      },
    };
    const env = {
      RECEIPTS,
      APP_SETTINGS: memoryKv(),
      XERO_TOKENS: memoryKv(),
      GMAIL_STATE: memoryKv(),
      HISTORY: memoryHistory(history),
      AUTH_PASSWORD: 'test-auth',
      OPENROUTER_API_KEY: 'test-openrouter-key',
      VISION_PROVIDER: 'openrouter',
    };
    const background = [];
    const ctx = { waitUntil(promise) { background.push(promise); }, passThroughOnException() {} };
    const call = async (route, init = {}) => {
      const response = await worker.fetch(new Request(`http://localhost${route}`, {
        ...init,
        headers: { 'X-Auth-Token': 'test-auth', ...(init.headers || {}) },
      }), env, ctx);
      const body = await response.json();
      assert.equal(response.status, 200, `${route}: ${JSON.stringify(body)}`);
      return body;
    };
    const json = (body) => ({ method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const form = new FormData();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    form.append('file', new File([png], 'singtel.png', { type: 'image/png' }));
    const { key } = await call('/upload', { method: 'POST', body: form });

    // While the AI reads, someone fixes the date; then the link lands just
    // before the AI writes.
    await aiCalled;
    await call(`/receipt/${encodeURIComponent(key)}/receipt-date`, json({ receiptDate: '2026-12-01' }));
    beforeAiWrite = () => call(`/receipt/${encodeURIComponent(key)}/link`, json({
      backend: 'howmuch',
      linkedClaims: [{ id: 'claim-singtel', description: 'Singtel November', amount: 120.06, date: '2026-12-01' }],
    }));

    openGate();
    await Promise.all(background);

    assert.equal(beforeAiWrite, undefined, 'the link must land inside the AI write');
    const meta = (await r2.head(key)).customMetadata;
    // The person's edits survive the AI read...
    assert.equal(meta.linkedClaimId, 'claim-singtel');
    assert.equal(meta.linkedClaimIds, '["claim-singtel"]');
    assert.equal(meta.linkedClaimDescription, 'Singtel November');
    assert.equal(meta.linkedClaimsBackend, 'howmuch');
    assert.equal(meta.receiptDate, '2026-12-01');
    assert.equal(meta.receiptDateSource, 'manual');
    // ...and the AI's findings are still stored alongside them.
    assert.equal(meta.taggedStatus, 'ok');
    assert.equal(meta.taggedAmount, '120.06');
    assert.equal(meta.taggedVendor, 'Singtel');
    assert.equal(meta.detectedReceiptDate, '2026-11-30');
    assert.equal(meta.taggedGstShown, 'true');

    // The history's AI entry lists only AI fields, never the link or date.
    const aiRead = history.filter((row) => row[2] === 'ai-read').map((row) => JSON.parse(row[5]).changes);
    assert.equal(aiRead.length, 1);
    for (const field of ['linkedClaimId', 'linkedClaimIds', 'receiptDate', 'receiptDateSource']) {
      assert.ok(!(field in aiRead[0]), `ai-read must not change ${field}`);
    }
  } finally {
    await proxy.dispose();
  }
  console.log('metadata race test passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
