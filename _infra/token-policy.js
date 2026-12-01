'use strict';

// Packaged into both Lambdas: one definition of a valid viewing grant.
const VERSION_POLICY = 'all-published-versions';
const REPORT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function stableReportId(entry) {
  if (REPORT_ID.test(entry.reportId)) return entry.reportId;
  if (REPORT_ID.test(entry.id)) return entry.id;
  // Match publication.adopt's deterministic identity before a legacy report is
  // adopted, so an already-issued grant survives its first V2 replacement.
  const hash = require('crypto').createHash('sha256').update(`legacy:${entry.id}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
function validScope(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 100 &&
    ids.every(id => typeof id === 'string' && REPORT_ID.test(id)) && new Set(ids).size === ids.length;
}
function tokenIsActive(info, now = Date.now()) {
  if (!info || info.active !== true || info.scopeVersion !== 1 ||
      info.versionPolicy !== VERSION_POLICY || !validScope(info.reportIds)) return false;
  if (info.expires === null) return true;
  return typeof info.expires === 'string' && now < Date.parse(info.expires);
}
function tokenSubject(subject) {
  return typeof subject === 'string' && /^v1-[a-f0-9]{64}$/.test(subject)
    ? `sha256:${subject.slice(3)}` : null;
}
function validMaintainers(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== 1 || !Array.isArray(data.users)) return false;
  const names = data.users;
  return names.every(name => typeof name === 'string' &&
    /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(name) && !name.includes('--')) &&
    new Set(names.map(name => name.toLowerCase())).size === names.length;
}
module.exports = { VERSION_POLICY, stableReportId, validScope, tokenIsActive, tokenSubject, validMaintainers };
