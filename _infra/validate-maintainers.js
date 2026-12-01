'use strict';

const fs = require('fs');
const path = require('path');
const { validMaintainers } = require('./token-policy');

try {
  const data = JSON.parse(fs.readFileSync(process.argv[2] || path.join(__dirname, 'maintainers.json'), 'utf8'));
  if (!validMaintainers(data)) throw new Error('Invalid membership schema');
  console.log(`Validated ${data.users.length} distinct maintainer accounts.`);
} catch (_) {
  console.error('Maintainer configuration must contain only a users array of valid, case-insensitively unique GitHub handles.');
  process.exitCode = 1;
}
