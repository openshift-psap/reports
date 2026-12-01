'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const policy = require('../_infra/token-policy');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = 'scope-test-secret';

function setup() {
  let now = Date.now();
  class Clock extends Date { static now() { return now; } }
  const objects = new Map([['tokens.json', { tokens: {} }], ['maintainers.json', { users: ['maintainer'] }]]);
  const calls = [], logs = [], faults = new Set(), hooks = {};
  const etags = new Map();
  const missing = () => Object.assign(new Error('Missing'), { name: 'NoSuchKey' });
  const commands = {};
  for (const name of ['GetObjectCommand', 'PutObjectCommand', 'DeleteObjectCommand', 'HeadObjectCommand', 'ListObjectsV2Command', 'DeleteObjectsCommand']) {
    commands[name] = class { constructor(input) { this.name = name; this.input = input; } };
  }
  commands.S3Client = class {
    async send(command) {
      calls.push(command);
      const { Key, Prefix, Body, IfMatch, IfNoneMatch } = command.input;
      if (hooks.send) {
        const result = await hooks.send(command);
        if (result !== undefined) return result;
      }
      if (faults.has(Key || Prefix)) throw new Error('Storage unavailable');
      if (command.name === 'GetObjectCommand') {
        if (!objects.has(Key)) throw missing();
        return { ETag: String(etags.get(Key) || 1), Body: { transformToString: async () => JSON.stringify(objects.get(Key)) } };
      }
      if (command.name === 'PutObjectCommand') {
        if (hooks.put) await hooks.put(command);
        if (IfMatch && IfMatch !== String(etags.get(Key) || 1) || IfNoneMatch === '*' && objects.has(Key)) {
          throw Object.assign(new Error('Concurrent update'), { $metadata: { httpStatusCode: 412 } });
        }
        objects.set(Key, JSON.parse(Body)); etags.set(Key, (etags.get(Key) || 1) + 1);
        return {};
      }
      if (command.name === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter(key => key.startsWith(Prefix)).map(Key => ({ Key })) };
      throw new Error(`Unexpected ${command.name}`);
    }
  };
  function load(path, env = {}) {
    const membership = structuredClone(objects.get('maintainers.json'));
    const context = { exports: {}, process: { env: { COOKIE_SECRET: SECRET, ...env } }, Buffer, URL, Date: Clock,
      console: { log: value => logs.push(value) }, require(name) {
        if (name === '@aws-sdk/client-s3') return commands;
        if (name === '@aws-sdk/s3-request-presigner') return { getSignedUrl() { throw new Error('No uploads expected'); } };
        if (name === 'google-auth-library') return { OAuth2Client: class {} };
        if (name === './token-policy') return { ...policy, tokenIsActive: info => policy.tokenIsActive(info, now) };
        if (name === './maintainers.json') {
          if (membership === undefined) throw new Error('Missing packaged configuration');
          return membership;
        }
        if (name === 'https') return { request(options, callback) {
          const request = new (require('node:events').EventEmitter)();
          request.end = () => {
            const response = new (require('node:events').EventEmitter)();
            response.statusCode = options.headers.Authorization === 'Bearer github-credential' ? (options.path === '/user' ? 200 : 204) : 401;
            callback(response);
            response.emit('data', JSON.stringify({ login: 'owner' })); response.emit('end');
          };
          return request;
        } };
        return require(name);
      } };
    vm.runInNewContext(fs.readFileSync(path, 'utf8').replaceAll('__COOKIE_SECRET__', SECRET), context);
    return context.exports.handler;
  }
  let admin = load('_infra/lambda-token-admin/index.js');
  const edge = load('_infra/lambda-auth/index.js');
  function cookie(method = 'github', subject = 'owner') {
    const value = `authenticated:${method}:${now}:${subject}`;
    return `psap_auth=${value}.${crypto.createHmac('sha256', SECRET).update(value).digest('base64url')}`;
  }
  async function api(method, path, body, auth = cookie(), query = {}) {
    const response = await admin({ httpMethod: method, path, body: JSON.stringify(body),
      headers: auth ? (auth.startsWith('Bearer ') ? { authorization: auth } : { cookie: auth }) : {}, queryStringParameters: query });
    return { ...response, data: JSON.parse(response.body) };
  }
  function view(uri, auth, method = 'GET', body) {
    return edge({ Records: [{ cf: { request: { uri, method, querystring: '',
      headers: auth ? { cookie: [{ value: auth }] } : {},
      ...(body ? { body: { data: body, encoding: 'text' } } : {}) } } }] });
  }
  function report(reportId, owner = 'owner', revisionId = reportId) {
    const path = `/private/v2/${reportId}/${revisionId}/index.html`;
    const metadata = { id: revisionId, reportId, title: reportId, author: owner, authenticated: true,
      date: '2026-12-01', isLatest: true, path: `https://reports.example${path}` };
    objects.set(`report-meta/authenticated/${revisionId}.json`, metadata);
    const doc = objects.get(`report-control-v2/${reportId}.json`) || { id: reportId, revisions: {} };
    doc.head = revisionId;
    doc.revisions[revisionId] = { state: 'COMMITTED', metadata,
      files: ['index.html', 'assets/chart.js', 'nested/dashboard.html', 'results.csv'].map(name => ({ name })),
      selectedAttempt: ATTEMPT, attempts: { [ATTEMPT]: { prefix: `report-objects-v2/${revisionId}/${ATTEMPT}/` } } };
    objects.set(`report-control-v2/${reportId}.json`, doc);
    return path;
  }
  async function issue(ids = [A], actor = 'owner') {
    return api('POST', '/tokens', { reportIds: ids }, cookie('github', actor));
  }
  async function login(token) {
    const result = await view('/_auth/token', null, 'POST', `token=${encodeURIComponent(token)}`);
    assert.equal(result.status, '302');
    return result.headers['set-cookie'][0].value.split(';')[0];
  }
  return { objects, calls, logs, faults, hooks, cookie, api, view, report, issue, login, advance: ms => { now += ms; },
    redeploy: () => { admin = load('_infra/lambda-token-admin/index.js'); } };
}

test('owners issue only their own reports; maintainers issue any selection; viewers cannot issue or manage', async () => {
  const f = setup(); f.report(A); f.report(B, 'other');
  assert.equal((await f.issue([A, B])).statusCode, 403);
  assert.equal(Object.keys(f.objects.get('tokens.json').tokens).length, 0);
  assert.equal((await f.issue([A])).statusCode, 201);
  assert.equal((await f.issue([A, B], 'maintainer')).statusCode, 201);
  assert.equal((await f.issue([B], 'unrelated')).statusCode, 403);
  for (const ids of [undefined, [], [A, A], ['*'], [42], 'all', [C]]) {
    assert.ok([400, 403].includes((await f.issue(ids === undefined ? null : ids)).statusCode));
  }
  const issued = await f.issue(); const tokenCookie = await f.login(issued.data.token);
  for (const auth of [tokenCookie, f.cookie('google', 'viewer@redhat.com')]) {
    for (const [method, path, body] of [['GET', '/tokens'], ['POST', '/tokens', { reportIds: [A] }],
      ['DELETE', '/tokens', { prefix: 'anything' }], ['POST', '/reports', {}], ['PATCH', '/reports', {}],
      ['DELETE', '/reports'], ['POST', `/reports/${A}/complete`], ['GET', '/uploads']]) {
      assert.equal((await f.api(method, path, body, auth)).statusCode, 403, `${method} ${path}`);
    }
  }
  assert.equal((await f.api('GET', '/tokens', undefined, '')).statusCode, 401);
});

test('session is token-bound, read-only; listings and history expose only allowed report IDs', async () => {
  const f = setup(); f.report(A); f.report(B, 'other');
  const issued = await f.issue(); const auth = await f.login(issued.data.token);
  assert.match(auth, /authenticated:token:\d+:v1-[a-f0-9]{64}/);
  assert.ok(!auth.includes(issued.data.token));
  const session = await f.api('GET', '/session', undefined, auth);
  assert.equal(session.data.viewOnly, true); assert.equal(session.data.canIssueTokens, false);
  for (const query of [{ access: 'authenticated' }, { access: 'authenticated', history: '1' }]) {
    const response = await f.api('GET', '/reports', undefined, auth, query);
    assert.deepEqual(response.data.reports.map(r => r.reportId), [A]);
    const denied = await f.api('GET', '/reports', undefined, auth, { ...query, reportId: B });
    assert.deepEqual(denied.data.reports, []);
  }
  for (const path of ['/tokens.json', '/maintainers.json', '/report-meta/authenticated/' + B + '.json', '/_admin-api/tokens']) {
    assert.equal((await f.view(path, auth)).status, '403');
  }
  assert.equal((await f.view('/_admin-api/reports', auth)).uri, '/_admin-api/reports');
});

test('every V2 HTML, asset, download and cross-report URL is scoped before cache lookup', async () => {
  const f = setup(); const allowed = f.report(A); const denied = f.report(B, 'other');
  const auth = await f.login((await f.issue()).data.token);
  for (const file of ['index.html', 'assets/chart.js', 'nested/dashboard.html', 'results.csv']) {
    for (const method of ['GET', 'HEAD']) {
      assert.match((await f.view(allowed.replace('index.html', file), auth, method)).uri, /^\/report-objects-v2\//);
      assert.equal((await f.view(denied.replace('index.html', file), auth, method)).status, '404');
    }
  }
  assert.equal((await f.view(allowed.replace('index.html', 'missing.html'), auth)).status, '404');
  for (const path of [`/public/../${denied.slice(1)}`, `/public/%2e%2e/${denied.slice(1)}`, '/%2570rivate/a', '/report-objects-v2/file']) {
    assert.ok(['400', '403'].includes((await f.view(path, auth)).status));
  }
  assert.equal((await f.view(allowed, auth, 'POST')).status, '400');
});

test('scope follows historical and future revisions, but deletion/uncommitted publication denies reads', async () => {
  const f = setup(); const oldPath = f.report(A);
  const auth = await f.login((await f.issue()).data.token);
  const newPath = f.report(A, 'owner', C);
  for (const path of [oldPath, newPath]) assert.match((await f.view(path, auth)).uri, /^\/report-objects-v2\//);
  const history = await f.api('GET', '/reports', undefined, auth, { access: 'authenticated', history: '1' });
  assert.equal(history.data.reports.length, 2);
  f.objects.get(`report-control-v2/${A}.json`).revisions[C].state = 'DELETING';
  assert.equal((await f.view(newPath, auth)).status, '404');
  assert.match((await f.view(oldPath, auth)).uri, /^\/report-objects-v2\//);
});

test('revocation affects existing edge sessions within 60 seconds and direct API sessions immediately', async () => {
  const f = setup(); const path = f.report(A);
  const issued = await f.issue(); const auth = await f.login(issued.data.token);
  assert.match((await f.view(path, auth)).uri, /^\/report-objects/);
  const listed = (await f.api('GET', '/tokens')).data.tokens;
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].reportIds, [A]);
  assert.equal(listed[0].versionPolicy, 'all-published-versions');
  assert.ok(!JSON.stringify(listed).includes(issued.data.token));
  assert.equal((await f.api('DELETE', '/tokens', { prefix: listed[0].revokePrefix })).statusCode, 200);
  assert.equal((await f.api('GET', '/reports', undefined, auth, { access: 'authenticated' })).statusCode, 401);
  f.advance(60001);
  assert.equal((await f.view(path, auth)).uri, undefined);
  assert.ok(!f.logs.join('\n').includes(issued.data.token));
});

test('expiry, invalid scope, legacy cookies, and unavailable token storage fail closed', async () => {
  const f = setup(); const path = f.report(A);
  const issued = await f.issue(); const auth = await f.login(issued.data.token);
  const record = Object.values(f.objects.get('tokens.json').tokens)[0];
  record.expires = new Date(Date.now() - 1000).toISOString();
  f.advance(60001);
  assert.equal((await f.view(path, auth)).uri, undefined);
  for (const scope of [undefined, [], ['*'], [null]]) {
    record.expires = null; record.reportIds = scope; f.advance(60001);
    assert.equal((await f.api('GET', '/session', undefined, auth)).statusCode, 401);
    assert.equal((await f.view(path, auth)).uri, undefined);
  }
  for (const old of [f.cookie('token', ''), f.cookie('token', 'owner')]) {
    assert.equal((await f.api('GET', '/session', undefined, old)).statusCode, 401);
    assert.equal((await f.view(path, old)).uri, undefined);
  }
  record.reportIds = [A]; f.faults.add('tokens.json'); f.advance(60001);
  assert.equal((await f.view(path, auth)).uri, undefined);
  assert.equal((await f.api('GET', '/session', undefined, auth)).statusCode, 502);
});

test('deployed membership removal applies to existing sessions; invalid packages fail closed without blocking owners', async () => {
  const f = setup(); f.report(A); f.report(B, 'other');
  const auth = f.cookie('github', 'maintainer');
  assert.equal((await f.api('GET', '/session', undefined, auth)).data.maintainer, true);
  f.objects.set('maintainers.json', { users: [] });
  assert.equal((await f.api('GET', '/session', undefined, auth)).data.maintainer, true, 'editing source does not change a running deployment');
  f.redeploy();
  assert.equal((await f.issue([B], 'maintainer')).statusCode, 403);
  assert.equal((await f.api('GET', '/session', undefined, auth)).data.maintainer, false);
  for (const data of [{ users: '*' }, { users: ['maintainer', 42] }, { users: ['maintainer', 'Maintainer'] }, null]) {
    f.objects.set('maintainers.json', data);
    f.redeploy();
    assert.equal((await f.issue([B], 'maintainer')).statusCode, 403);
  }
  f.objects.delete('maintainers.json');
  f.redeploy();
  assert.equal((await f.issue([B], 'maintainer')).statusCode, 403);
  assert.equal((await f.issue([A])).statusCode, 201);
});

test('issuers manage their own tokens; maintainers manage all, including revoked history', async () => {
  const f = setup(); f.report(A); f.report(B, 'other');
  await f.issue([A]); await f.issue([B], 'other');
  const ownerTokens = (await f.api('GET', '/tokens')).data.tokens;
  const all = (await f.api('GET', '/tokens', undefined, f.cookie('github', 'maintainer'))).data.tokens;
  assert.equal(ownerTokens.length, 1); assert.equal(all.length, 2);
  const other = all.find(t => t.issuer === 'other');
  assert.equal((await f.api('DELETE', '/tokens', { prefix: other.revokePrefix })).statusCode, 404);
  assert.equal((await f.api('DELETE', '/tokens', { prefix: other.revokePrefix }, f.cookie('github', 'maintainer'))).statusCode, 200);
  assert.equal((await f.api('GET', '/tokens', undefined, f.cookie('github', 'other'))).data.tokens[0].revoked, true);
});

test('legacy bundle paths resolve to stable IDs, including adopted revisions, with ambiguous paths denied', async () => {
  const f = setup();
  f.objects.set(`report-meta/authenticated/${A}.json`, { id: A, reportId: A, author: 'owner', title: 'Legacy',
    path: 'https://reports.example/private/ci/legacy/index.html' });
  f.objects.set(`report-meta/authenticated/${B}.json`, { id: B, reportId: B, author: 'other', title: 'Other',
    path: 'https://reports.example/private/ci/other/index.html' });
  const auth = await f.login((await f.issue()).data.token);
  for (const path of ['/private/ci/legacy/index.html', '/private/ci/legacy/assets/chart.js']) assert.equal((await f.view(path, auth)).uri, path);
  assert.equal((await f.view('/private/ci/other/index.html', auth)).status, '403');
  assert.equal((await f.view('/private/ci/legacy-suffix/index.html', auth)).status, '403');
  f.objects.set(`report-locators-v2/${A}.json`, { reportId: A });
  f.objects.set(`report-control-v2/${A}.json`, { id: A, revisions: { [A]: { state: 'COMMITTED' } } });
  assert.equal((await f.view('/private/ci/legacy/index.html', auth)).uri, '/private/ci/legacy/index.html');
  f.objects.get(`report-control-v2/${A}.json`).revisions[A].state = 'DELETED';
  assert.equal((await f.view('/private/ci/legacy/index.html', auth)).status, '403');
  f.objects.get(`report-control-v2/${A}.json`).revisions[A].state = 'COMMITTED';
  f.objects.get(`report-meta/authenticated/${B}.json`).path = 'https://reports.example/private/ci/legacy/other.html';
  assert.equal((await f.view('/private/ci/legacy/index.html', auth)).status, '403');
});

test('legacy identity remains stable across first adoption and future V2 replacement', async () => {
  const f = setup();
  const legacy = { id: 'legacy-abcdef1234', author: 'owner', title: 'Legacy', authenticated: true,
    path: 'https://reports.example/private/ci/legacy/index.html' };
  f.objects.set(`report-meta/authenticated/${legacy.id}.json`, legacy);
  const listed = await f.api('GET', '/reports', undefined, f.cookie(), { access: 'authenticated', shareable: '1' });
  const id = listed.data.reports[0].reportId;
  assert.match(id, /^[a-f0-9-]{36}$/);
  const auth = await f.login((await f.issue([id])).data.token);
  assert.equal((await f.view('/private/ci/legacy/index.html', auth)).uri, '/private/ci/legacy/index.html');
  const publication = require('./helpers/publication-fixture').fixture();
  const adoptedId = await publication.service.adopt(legacy, 'owner', 'private/ci/legacy/');
  assert.equal(id, adoptedId, 'scope identity must match the publication service');
  f.objects.set(`report-locators-v2/${legacy.id}.json`, { reportId: id });
  f.objects.set(`report-control-v2/${id}.json`, (await publication.store.get(`report-control-v2/${id}.json`)).value);
  const newPath = f.report(id, 'owner', C);
  assert.equal((await f.view('/private/ci/legacy/index.html', auth)).uri, '/private/ci/legacy/index.html');
  assert.match((await f.view(newPath, auth)).uri, /^\/report-objects-v2\//);
});

test('conditional token writes cannot undo a concurrent revocation', async () => {
  const f = setup(); f.report(A);
  await f.issue();
  const token = (await f.api('GET', '/tokens')).data.tokens[0];
  let reached, release;
  const blocked = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  f.hooks.put = async command => {
    if (Object.keys(JSON.parse(command.input.Body).tokens).length === 2) { reached(); await resume; }
  };
  const pendingIssue = f.issue();
  await blocked;
  assert.equal((await f.api('DELETE', '/tokens', { prefix: token.revokePrefix })).statusCode, 200);
  release();
  assert.equal((await pendingIssue).statusCode, 502);
  const records = Object.values(f.objects.get('tokens.json').tokens);
  assert.equal(records.length, 1); assert.equal(records[0].active, false);
});

test('legacy replacement inherits its root scope before and after publication adoption', async () => {
  const f = setup();
  const root = { id: 'legacy-abcdef1234', author: 'owner', title: 'Root', authenticated: true,
    category: 'ci', version: 1, isLatest: true, path: 'https://reports.example/private/ci/legacy/index.html' };
  f.objects.set(`report-meta/authenticated/${root.id}.json`, root);
  const scope = policy.stableReportId(root);
  const auth = await f.login((await f.issue([scope])).data.token);
  const replacement = await f.api('POST', '/reports', { parentId: root.id, title: 'Replacement', category: 'ci',
    access: 'authenticated', externalUrl: 'https://example.org/report' });
  assert.equal(replacement.statusCode, 201);
  const revision = replacement.data.report;
  assert.notEqual(revision.id, scope);
  assert.equal(policy.stableReportId(revision), scope);
  const history = await f.api('GET', '/reports', undefined, auth, { access: 'authenticated', history: '1', reportId: scope });
  assert.equal(history.data.reports.length, 2);
  assert.ok(history.data.reports.every(entry => entry.reportId === scope && entry.versionCount === 2));
  const publication = require('./helpers/publication-fixture').fixture();
  assert.equal(await publication.service.adopt({ ...root, isLatest: false }, 'owner', 'private/ci/legacy/'), scope);
  assert.equal(await publication.service.adopt(revision, 'owner', null), scope);
  const doc = (await publication.store.get(`report-control-v2/${scope}.json`)).value;
  assert.equal(doc.head, revision.id);
  assert.deepEqual(Object.keys(doc.revisions).sort(), [root.id, revision.id].sort());
  assert.equal(policy.stableReportId({ reportId: A, id: B }), A);
  assert.equal(policy.stableReportId({ id: B }), B);
});

test('locator GET 403 permits legacy access only after a complete exact-prefix absence proof', async () => {
  for (const mode of ['absent', 'present', 'listing-error', 'truncated', 'repeated', 'later-page-present', 'out-of-prefix']) {
    const f = setup();
    f.objects.set(`report-meta/authenticated/${A}.json`, { id: A, author: 'owner', title: 'Legacy',
      path: 'https://reports.example/private/ci/legacy/index.html' });
    const auth = await f.login((await f.issue()).data.token);
    const key = `report-locators-v2/${A}.json`;
    let pages = 0;
    f.hooks.send = command => {
      if (command.name === 'GetObjectCommand' && command.input.Key === key) {
        throw Object.assign(new Error('Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      }
      if (command.name === 'ListObjectsV2Command' && command.input.Prefix === key) {
        pages++;
        if (mode === 'listing-error') throw new Error('Listing unavailable');
        if (mode === 'present' || mode === 'later-page-present' && pages === 2) return { Contents: [{ Key: key }] };
        if (mode === 'out-of-prefix') return { Contents: [{ Key: 'unrelated' }] };
        if (mode === 'truncated') return { Contents: [], IsTruncated: true };
        if (mode === 'repeated' || mode === 'later-page-present' || mode === 'absent' && pages === 1) {
          return { Contents: [{ Key: key + '.backup' }], IsTruncated: true, NextContinuationToken: 'next' };
        }
        return { Contents: [] };
      }
    };
    const path = '/private/ci/legacy/index.html';
    const response = await f.view(path, auth);
    if (mode === 'absent') { assert.equal(response.uri, path); assert.equal(pages, 2); }
    else assert.equal(response.status, '403', mode);
  }
});

test('CLI bearer authentication permits token listing/revocation but not issuance', async () => {
  const f = setup(); f.report(A); f.report(B, 'other');
  await f.issue([A]);
  const listed = await f.api('GET', '/tokens', undefined, 'Bearer github-credential');
  assert.equal(listed.statusCode, 200);
  assert.equal((await f.api('DELETE', '/tokens', { prefix: listed.data.tokens[0].revokePrefix }, 'Bearer github-credential')).statusCode, 200);
  assert.equal((await f.api('POST', '/tokens', { reportIds: [A] }, 'Bearer github-credential')).statusCode, 401);
  assert.equal((await f.api('POST', '/tokens', { reportIds: [B] }, 'Bearer github-credential')).statusCode, 401);
  assert.equal((await f.api('GET', '/tokens', undefined, 'Bearer psap_rht_viewing-token')).statusCode, 401);
});
