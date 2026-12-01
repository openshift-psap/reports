# Report-scoped token authorization and rollout

## Policy

- Owners issue read-only tokens for their own internal reports. Maintainers may
  select any internal reports. Every issuance validates the whole selection;
  unauthorized or unknown IDs reject the request without creating a token.
- Grants contain `scopeVersion: 1`, a nonempty distinct `reportIds` allowlist
  (maximum 100), and `versionPolicy: "all-published-versions"`. Stable IDs cover
  all published historical and future revisions. Scope cannot be edited.
- Viewing is not issuance authority. Google/token principals cannot upload,
  modify/delete reports, list uploads, or administer tokens, including through
  the direct API Gateway endpoint. Issuers manage their own tokens; maintainers
  manage all tokens. Public resources remain public.
- Token records use SHA-256 digest keys; secrets appear only in the issuance
  response. Signed cookies contain a versioned digest reference, not the secret
  or a copied authorization scope. Legacy identity-less cookies are rejected.
- Edge requests resolve the token's current grant using a cache bounded to
  60 seconds, with expiry checked on every request. API requests read current
  token state without a cache. Failed refreshes never reuse expired cache data.
  Revocation therefore applies within 60 seconds at the edge and immediately
  at the API. Session lifetime is at most seven days. Previously downloaded
  content cannot be recalled.
- V2 authorization runs at viewer-request, before cache lookup and physical-key
  rewriting, against the committed file manifest. Legacy bundle paths resolve
  through trusted private metadata; ambiguous/unknown paths fail closed and
  adopted revisions also require committed publication state. Legacy lookups
  scan metadata; V2 URLs avoid this scan.
  A locator GET returning 403 requires a complete exact-prefix listing to prove
  absence; denied existing locators and failed/incomplete listings fail closed.
  Legacy listings expose the same deterministic UUID used by publication
  adoption, derived from the inherited root identity across legacy replacements,
  so grants issued before the first V2 replacement retain their scope.
- Private listing/history responses are filtered server-side and `no-store`.
  Raw auth, membership, metadata, control, and physical-object keys are not
  served through CloudFront. Public listings contain only public metadata.
- Missing, empty, malformed, or unrecognized scope never implies blanket access.
  Expiry requires a valid timestamp or explicit `null`. Old tokens were already
  invalidated; no compatibility migration or unscoped fallback is supported.
- Token writes use S3 conditional writes to prevent concurrent issuance or
  revocation from overwriting newer state. A conflict returns a storage error;
  refresh/retry rather than assuming issuance or revocation succeeded.

## Maintainer membership (the sharing subset of #37)

Membership lives in the version-controlled `_infra/maintainers.json` file and is
packaged at the API Lambda ZIP root, not fetched from GitHub or S3 per request.
The initial accounts were confirmed in [issue #37](https://github.com/openshift-psap/reports/issues/37#issuecomment-7183189245):

```json
{"users": ["thameem-abbas", "acalhounRH", "ashishkamra"]}
```

Changes require a reviewed repository pull request and a successful backend
deployment. CI and both deployment paths validate the exact schema, handle
syntax, and case-insensitive uniqueness using `node _infra/validate-maintainers.js`.
There is no browser membership writer and no S3 membership permission.
Membership is case-insensitive, checked on each relevant API request, and never
trusted from UI capabilities or embedded in a browser cookie. Removal takes
effect for existing sessions once the updated backend deployment is serving
requests. Merging alone does not revoke access if deployment fails; during a
rolling deployment the old backend may still serve requests with its old list.
Missing/unreadable/malformed
configuration confers no maintainer privileges; report owners retain their own
sharing rights. A maintainer still needs an eligible GitHub sign-in (organization
membership, or the existing browser allowlist).

Onboarding and offboarding update this file through a reviewed PR. Review
ownership and branch-protection/CODEOWNERS enforcement must be confirmed before
production rollout; this change does not configure repository governance.
For urgent removal, prioritize the reviewed change and deploy the updated API,
then verify the old session no longer receives maintainer capabilities. If all
maintainers are removed, repository reviewers and infrastructure administrators
can repair the file and deploy using existing administrative access. Do not
broaden the general GitHub viewer allowlist to recover maintainer
permissions. Issued viewing grants remain independent of membership changes;
revoke them explicitly when offboarding requires it.

This implements #37's authorization boundary for token sharing, membership
failure/removal behavior, derived session capabilities, and direct-API checks.
The broader administrative dashboard/analytics capability set and cross-owner
report mutations remain work for #37 and its consumers.

## Deployment

Production backend deployment is performed only by the GitHub Actions **Deploy
PSAP Reports Full Stack** workflow (`.github/workflows/deploy.yml`). After merge
to `main`, it runs tests, exercises isolated validation, deploys the backend,
and then publishes the shell. A workflow dispatch on `main` uses the same path.
The steps below describe that release's requirements, not a manual deployment.

1. Keep token issuance closed to users during the cutover. All old tokens are
   already invalidated; do not create replacement tokens until both backends
   are deployed. A mixed old/new edge and API is not a supported serving state.
2. Apply the updated IAM policies/template. The edge needs prefix-scoped
   reads/listing for legacy metadata and locators as well as V2 control records.
   Validate the repository-managed maintainer file; no membership S3 object is
   provisioned.
3. Package **`_infra/token-policy.js` at the ZIP root of both Lambdas** alongside
   their existing code/dependencies, plus **`_infra/maintainers.json` at the API
   ZIP root only**. The release packager and standalone deploy
   scripts do this automatically. Deploy the API and edge and wait for complete
   CloudFront propagation. Old token-session cookies then require fresh login.
4. Verify an owner and maintainer can issue scoped tokens and that existing
   sessions lose protected access on revocation. Check denied assets, another
   report's history, and direct API token-management requests from a viewer.
5. The workflow publishes the new hub shell after backend readiness succeeds.
   Distribute new scoped tokens only after the full-stack deployment succeeds.

Do not roll back to an authorizer that treats scoped tokens as blanket access.
If rollback is necessary, invalidate newly issued tokens and retain the new
fail-closed edge/API authorization until a compatible fix is deployed.

Local proof: `node --test tests/*.test.js` and
`python3 -m unittest discover -s tests -p 'test_*.py'`.
