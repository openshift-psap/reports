'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const template = fs.readFileSync('_generator/generate_index.py', 'utf8');
const start = template.indexOf('async function initAdmin(');
const end = template.indexOf('\nfunction initReportTagPicker(', start);
const initAdminSource = template.slice(start, end);

class Element {
  constructor() {
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.style = {};
    this.dataset = {};
    this.placeholder = '';
    this.href = '';
    this.disabled = false;
    this.listeners = {};
    this.selectedOptions = [];
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  scrollIntoView() {}
}

function setup(responses) {
  assert.ok(start > -1 && end > start, 'initAdmin must stay extractable for the session regression test');
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  get('admin-panel').hidden = true;
  const calls = [];
  const context = {
    document: { getElementById: get },
    window: { location: { search: '' } },
    TOKEN_API: 'https://api.example',
    URLSearchParams,
    escHtml: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    requestAnimationFrame: fn => fn(),
    alert: message => calls.push({ alert: message }),
    confirm: message => { calls.push({ confirm: message }); return true; },
    fetch: async (url, options) => {
      calls.push({ url, ...(options ? { options } : {}) });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected fetch: ${url}`);
      if (next instanceof Error) throw next;
      return next;
    },
    render: () => calls.push({ url: 'render' }),
    loadPrivateEntries: async () => calls.push({ url: 'loadPrivateEntries' }),
    renderTokenTable: tokens => calls.push({ url: 'renderTokenTable', tokens }),
    initReportTagPicker: () => calls.push({ url: 'initReportTagPicker' }),
    initReportUpload: () => calls.push({ url: 'initReportUpload' }),
  };
  vm.createContext(context);
  vm.runInContext('let currentGithubHandle = ""; let isAuthenticated = false;', context);
  vm.runInContext(initAdminSource, context);
  return { context, get, calls };
}

test('view-only Google sessions hide submission UI and never fetch token administration', async () => {
  const { context, get, calls } = setup([
    { ok: true, json: async () => ({ method: 'google', email: 'viewer@redhat.com', githubHandle: null, viewOnly: true }) },
  ]);

  await context.initAdmin();

  assert.deepEqual(calls.map(call => call.url), ['https://api.example/session', 'render', 'loadPrivateEntries']);
  assert.equal(vm.runInContext('isAuthenticated', context), true);
  assert.equal(vm.runInContext('currentGithubHandle', context), '');
  assert.equal(get('auth-status').textContent, 'Signed in as viewer@redhat.com (view only)');
  assert.equal(get('signin-link').hidden, true);
  assert.equal(get('signout-link').hidden, false);
  assert.equal(get('submit-link').hidden, true);
  assert.equal(get('submit-signin').hidden, true);
  assert.equal(get('admin-panel').hidden, true, 'view-only sessions must not open the admin panel');
  assert.equal(get('token-generate-btn').listeners.click, undefined, 'token controls must not be bound for view-only sessions');
});

test('GitHub sessions keep token administration after the session check', async () => {
  const { context, get, calls } = setup([
    { ok: true, json: async () => ({ method: 'github', email: null, githubHandle: 'owner', viewOnly: false }) },
    { ok: true, json: async () => ({ tokens: [{ id: 'psap_rht_abc...', group: 'everyone' }] }) },
    { ok: true, json: async () => ({ reports: [{ reportId: 'report-a', title: 'Report A' }] }) },
  ]);

  await context.initAdmin();

  assert.deepEqual(calls.map(call => call.url), [
    'https://api.example/session',
    'render',
    'loadPrivateEntries',
    'initReportTagPicker',
    'initReportUpload',
    'https://api.example/tokens',
    'renderTokenTable',
    'https://api.example/reports?access=authenticated&shareable=1',
  ]);
  assert.equal(get('admin-panel').hidden, false);
  assert.equal(get('auth-status').textContent, 'Signed in as owner');
  assert.equal(get('submit-link').hidden, false);
  assert.equal(get('submit-link').href, '#admin-panel');
  assert.equal(get('report-author').value, 'owner');
  assert.equal(get('report-upload-form').hidden, false);
  assert.deepEqual(calls.find(call => call.url === 'renderTokenTable').tokens, [
    { id: 'psap_rht_abc...', group: 'everyone' },
  ]);
});

test('scoped token sessions expose only report viewing and never fetch token administration', async () => {
  const { context, get, calls } = setup([
    { ok: true, json: async () => ({ method: 'token', email: null, githubHandle: null, viewOnly: true }) },
  ]);

  await context.initAdmin();

  assert.equal(get('auth-status').textContent, 'Signed in with scoped access token (view only)');
  assert.equal(get('admin-panel').hidden, true);
  assert.equal(get('token-generate-btn').listeners.click, undefined);
  assert.equal(calls.filter(call => call.url.endsWith('/tokens')).length, 0);
});

test('a failed session check still leaves the shell unauthenticated', async () => {
  const { context, get, calls } = setup([{ ok: false, json: async () => ({ error: 'Not authenticated' }) }]);

  await context.initAdmin();

  assert.deepEqual(calls.map(call => call.url), ['https://api.example/session']);
  assert.equal(vm.runInContext('isAuthenticated', context), false);
  assert.equal(get('admin-panel').hidden, true);
  assert.equal(get('signin-link').hidden, false);
});

test('issuance previews selected reports and version policy before sending their IDs', async () => {
  const { context, get, calls } = setup([
    { ok: true, json: async () => ({ method: 'github', githubHandle: 'owner' }) },
    { ok: true, json: async () => ({ tokens: [] }) },
    { ok: true, json: async () => ({ reports: [{ reportId: 'report-a', title: '<Report A>' }] }) },
    { ok: true, json: async () => ({ token: 'test-secret', expires: null }) },
    { ok: true, json: async () => ({ tokens: [] }) },
  ]);
  await context.initAdmin();
  assert.match(get('token-reports').innerHTML, /&lt;Report A>/);
  await get('token-generate-btn').listeners.click();
  assert.equal(calls.filter(call => call.options?.method === 'POST').length, 0);
  const option = get('token-reports').innerHTML.match(/<option value="([^"]+)">([^]*?)<\/option>/);
  assert.equal(option[1], 'report-a');
  get('token-reports').selectedOptions = [{ value: option[1], textContent: option[2].replaceAll('&lt;', '<') }];
  get('token-lifetime').value = '7';
  await get('token-generate-btn').listeners.click();
  const preview = calls.findIndex(call => call.confirm);
  const post = calls.findIndex(call => call.options?.method === 'POST');
  assert.ok(preview >= 0 && preview < post);
  assert.match(calls[preview].confirm, /<Report A> — report-a/);
  assert.match(calls[preview].confirm, /all published historical and future versions/);
  assert.deepEqual(JSON.parse(calls[post].options.body).reportIds, ['report-a']);
  assert.match(get('token-result').innerHTML, /test-secret/);
});

test('failed scope lookup disables issuance while preserving owner upload workflows', async () => {
  const { context, get, calls } = setup([
    { ok: true, json: async () => ({ method: 'github', githubHandle: 'owner' }) },
    { ok: true, json: async () => ({ tokens: [] }) },
    { ok: false },
  ]);
  await context.initAdmin();
  assert.equal(get('token-generate-btn').disabled, true);
  assert.match(get('token-result').textContent, /Refresh the hub/);
  assert.ok(calls.some(call => call.url === 'initReportUpload'));
});

test('pending token or selector requests do not block uploads and keep issuance disabled', async () => {
  for (const selectorPending of [false, true]) {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = setup([
      { ok: true, json: async () => ({ method: 'github', githubHandle: 'owner' }) },
      ...(selectorPending ? [{ ok: true, json: async () => ({ tokens: [] }) }] : []),
      pending,
      ...(!selectorPending ? [{ ok: true, json: async () => ({ reports: [] }) }] : []),
    ]);
    let reached;
    const requested = new Promise(resolve => { reached = resolve; });
    const fetch = f.context.fetch;
    f.context.fetch = (url, options) => {
      const response = fetch(url, options);
      if (selectorPending ? url.includes('shareable=1') : url.endsWith('/tokens')) reached();
      return response;
    };
    const initialized = f.context.initAdmin();
    await requested;
    assert.ok(f.calls.some(call => call.url === 'initReportUpload'));
    assert.ok(f.calls.some(call => call.url === 'loadPrivateEntries'));
    assert.equal(f.get('token-generate-btn').disabled, true);
    release({ ok: true, json: async () => selectorPending ? { reports: [] } : { tokens: [] } });
    await initialized;
    assert.equal(f.get('token-generate-btn').disabled, false);
  }
});

test('successful issuance stays visible when follow-up list refresh fails', async () => {
  for (const response of [new Error('Network failed'), { ok: false },
    { ok: true, json: async () => { throw new Error('Invalid JSON'); } },
    { ok: true, json: async () => ({ tokens: null }) }]) {
    const f = setup([
      { ok: true, json: async () => ({ method: 'github', githubHandle: 'owner' }) },
      { ok: true, json: async () => ({ tokens: [] }) },
      { ok: true, json: async () => ({ reports: [{ reportId: 'report-a', title: 'A' }] }) },
      { ok: true, json: async () => ({ token: 'created-secret', expires: null }) }, response,
    ]);
    await f.context.initAdmin();
    f.get('token-reports').selectedOptions = [{ value: 'report-a', textContent: 'A — report-a' }];
    await f.get('token-generate-btn').listeners.click();
    assert.match(f.get('token-result').innerHTML, /created-secret/);
    assert.equal(f.get('token-result').style.display, '');
    assert.match(f.calls.find(call => call.alert).alert, /Token created, but the token list could not be refreshed/);
    assert.equal(f.calls.filter(call => call.options?.method === 'POST').length, 1);
  }
});

test('the shell links the recovered interim privacy page without changing its wording', () => {
  assert.match(template, /<footer>Generated __GENERATED_AT__ &middot; __REPORT_COUNT__ reports indexed &middot; <a href="\/privacy.html">Privacy Policy<\/a><\/footer>/);
  const privacy = fs.readFileSync('privacy.html', 'utf8');
  assert.match(privacy, /<h1>Privacy and Use Policy<\/h1>/);
  assert.match(privacy, /Interim policy · Updated October 20, 2026/);
  assert.match(privacy, /https:\/\/github\.com\/openshift-psap\/reports\/issues\/7/);
  // Exact deployed interim page: issue #7 owns any future wording change.
  assert.equal(crypto.createHash('sha256').update(privacy).digest('hex'), '4e371b5bdd33b410f9ee8a0f40036bd3018c1851f3ecba532f086518e440aaa3');
});

test('the existing deploy workflow uploads and invalidates the privacy page without adding new infrastructure automation', () => {
  const workflow = fs.readFileSync('.github/workflows/deploy.yml', 'utf8');
  assert.match(workflow, /aws s3 cp privacy\.html "s3:\/\/\$\{BUCKET\}\/privacy\.html" --content-type text\/html --cache-control no-store/);
  assert.match(workflow, /--paths \/ \/index\.html \/admin\/index\.html \/public-reports\.json \/privacy\.html/);
  // Scope stays on the existing shell upload; no new Lambda/CI job is introduced.
  assert.doesNotMatch(workflow, /lambda/i);
});
