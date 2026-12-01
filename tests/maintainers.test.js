'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { validMaintainers } = require('../_infra/token-policy');

test('membership schema rejects invalid handles, unknown fields, and case-insensitive duplicates', () => {
  for (const data of [null, [], {}, { users: 'all' }, { users: ['owner', 'Owner'] },
    { users: ['owner'], unrestricted: true }, { users: [' owner'] }, { users: ['-owner'] },
    { users: ['owner-'] }, { users: ['a--b'] }, { users: ['a'.repeat(40)] }, { users: [42] }]) {
    assert.equal(validMaintainers(data), false, JSON.stringify(data));
  }
  assert.equal(validMaintainers({ users: [] }), true);
  assert.equal(validMaintainers({ users: ['Owner', 'a-b', 'a'] }), true);
});

test('the confirmed repository membership passes deployment validation; missing config fails', () => {
  const data = require('../_infra/maintainers.json');
  assert.deepEqual(data.users, ['thameem-abbas', 'acalhounRH', 'ashishkamra']);
  assert.equal(spawnSync(process.execPath, ['_infra/validate-maintainers.js']).status, 0);
  assert.equal(spawnSync(process.execPath, ['_infra/validate-maintainers.js', '/nonexistent-maintainers.json']).status, 1);
  assert.equal(spawnSync(process.execPath, ['_infra/validate-maintainers.js', '_generator/s3_config.json']).status, 1);
});
