#!/bin/bash
set -euo pipefail

FUNCTION_NAME="psap-reports-auth"
ROLE_NAME="psap-reports-lambda-edge-role"
REGION="us-east-1"
DIST_ID="E3URYTY8ICV8ON"

# Check required env vars
: "${GITHUB_CLIENT_ID:?Set GITHUB_CLIENT_ID}"
: "${GITHUB_CLIENT_SECRET:?Set GITHUB_CLIENT_SECRET}"

: "${COOKIE_SECRET:?Set COOKIE_SECRET to a persistent secret before deploying}"
echo "Using the supplied persistent cookie secret."

# Google sign-in is optional. Provide both values to enable the view-only
# redhat.com Workspace flow; leave both unset to deploy without it.
if [[ -n "${GOOGLE_CLIENT_ID:-}" || -n "${GOOGLE_CLIENT_SECRET:-}" ]]; then
    : "${GOOGLE_CLIENT_ID:?Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET together}"
    : "${GOOGLE_CLIENT_SECRET:?Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET together}"
fi
GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:-}"
GOOGLE_CLIENT_SECRET="${GOOGLE_CLIENT_SECRET:-}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LAMBDA_DIR="$SCRIPT_DIR/lambda-auth"
WORK_DIR=$(mktemp -d)
trap "rm -rf $WORK_DIR" EXIT

echo ""
echo "=== Step 1: Package Lambda ==="
cp "$LAMBDA_DIR/index.js" "$LAMBDA_DIR/package.json" "$LAMBDA_DIR/package-lock.json" "$WORK_DIR/"
cp "$SCRIPT_DIR/token-policy.js" "$WORK_DIR/"
S3_BUCKET=$(python3 -c "import json; print(json.load(open('_generator/s3_config.json'))['bucket'])")
S3_REGION=$(python3 -c "import json; print(json.load(open('_generator/s3_config.json'))['region'])")
CANONICAL_DOMAIN="${CANONICAL_DOMAIN:-$(python3 -c "import json; print(json.load(open('_generator/s3_config.json'))['cloudfront_domain'])")}"
(
    export GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET COOKIE_SECRET S3_BUCKET S3_REGION CANONICAL_DOMAIN
    export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
    python3 "$SCRIPT_DIR/render-auth-config.py" "$WORK_DIR/index.js"
)
if [[ -n "$GOOGLE_CLIENT_ID" ]]; then
    echo "Google view-only sign-in enabled for @redhat.com accounts."
else
    echo "Google view-only sign-in disabled; set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable."
fi
(cd "$WORK_DIR" && npm ci --omit=dev --ignore-scripts && zip -qr function.zip ./*.js node_modules)
echo "Packaged to $WORK_DIR/function.zip"

echo ""
echo "=== Step 2: Create/Update IAM Role ==="
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"

if aws iam get-role --role-name "$ROLE_NAME" &>/dev/null; then
    echo "Role $ROLE_NAME exists"
else
    aws iam create-role \
        --role-name "$ROLE_NAME" \
        --assume-role-policy-document '{
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {
                    "Service": ["lambda.amazonaws.com", "edgelambda.amazonaws.com"]
                },
                "Action": "sts:AssumeRole"
            }]
        }' \
        --query 'Role.Arn' --output text
    aws iam attach-role-policy \
        --role-name "$ROLE_NAME" \
        --policy-arn "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
    echo "Created role $ROLE_NAME"
    echo "Waiting 10s for IAM propagation..."
    sleep 10
fi

echo "Granting the auth function read access to private auth data..."
aws iam put-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-name "psap-reports-auth-data-read" \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":[\"arn:aws:s3:::$S3_BUCKET/tokens.json\",\"arn:aws:s3:::$S3_BUCKET/allowlist.json\",\"arn:aws:s3:::$S3_BUCKET/public-reports.json\"]}]}"

echo ""
echo "=== Step 3: Create/Update Lambda Function ==="
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name psap-reports-legacy-scope-read --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":[\"arn:aws:s3:::$S3_BUCKET/report-meta/authenticated/*\",\"arn:aws:s3:::$S3_BUCKET/report-locators-v2/*\",\"arn:aws:s3:::$S3_BUCKET/report-control-v2/*\"]},{\"Effect\":\"Allow\",\"Action\":\"s3:ListBucket\",\"Resource\":\"arn:aws:s3:::$S3_BUCKET\",\"Condition\":{\"StringLike\":{\"s3:prefix\":[\"report-meta/authenticated/*\",\"report-locators-v2/*\"]}}}]}"
if aws lambda get-function --function-name "$FUNCTION_NAME" --region "$REGION" &>/dev/null; then
    aws lambda update-function-code \
        --function-name "$FUNCTION_NAME" \
        --zip-file "fileb://$WORK_DIR/function.zip" \
        --region "$REGION" \
        --query 'FunctionArn' --output text
    echo "Updated function $FUNCTION_NAME"
    sleep 3
else
    aws lambda create-function \
        --function-name "$FUNCTION_NAME" \
        --runtime "nodejs20.x" \
        --role "$ROLE_ARN" \
        --handler "index.handler" \
        --zip-file "fileb://$WORK_DIR/function.zip" \
        --region "$REGION" \
        --timeout 5 \
        --memory-size 128 \
        --query 'FunctionArn' --output text
    echo "Created function $FUNCTION_NAME"
    sleep 3
fi

echo ""
echo "=== Step 4: Publish Version ==="
VERSION_ARN=$(aws lambda publish-version \
    --function-name "$FUNCTION_NAME" \
    --region "$REGION" \
    --query 'FunctionArn' --output text)
echo "Published version: $VERSION_ARN"

echo ""
echo "=== Step 5: Associate with CloudFront ==="
ETAG=$(aws cloudfront get-distribution-config --id "$DIST_ID" --query 'ETag' --output text)
aws cloudfront get-distribution-config --id "$DIST_ID" --query 'DistributionConfig' > /tmp/cf-dist-config.json

# Associate the viewer-request authorizer with every behavior. The token-login
# endpoint is the only POST form handled at the edge, so it gets a dedicated
# behavior that permits POST and includes its small request body.
python3 -c "
import copy, json
with open('/tmp/cf-dist-config.json') as f:
    config = json.load(f)
association = {
    'Quantity': 1,
    'Items': [{
        'LambdaFunctionARN': '$VERSION_ARN',
        'EventType': 'viewer-request',
        'IncludeBody': False
    }]
}
token_association = copy.deepcopy(association)
token_association['Items'][0]['IncludeBody'] = True
config['DefaultCacheBehavior']['LambdaFunctionAssociations'] = association
cache_behaviors = config.setdefault('CacheBehaviors', {'Quantity': 0, 'Items': []})
behaviors = cache_behaviors.setdefault('Items', [])
token_behavior = next((item for item in behaviors if item.get('PathPattern') == '/_auth/token'), None)
if token_behavior is None:
    token_behavior = copy.deepcopy(config['DefaultCacheBehavior'])
    token_behavior['PathPattern'] = '/_auth/token'
    token_behavior['AllowedMethods'] = {
        'Quantity': 7,
        'Items': ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'PATCH', 'DELETE'],
        'CachedMethods': {'Quantity': 2, 'Items': ['GET', 'HEAD']}
    }
    behaviors.append(token_behavior)
for behavior in behaviors:
    behavior['LambdaFunctionAssociations'] = token_association if behavior.get('PathPattern') == '/_auth/token' else association
cache_behaviors['Quantity'] = len(behaviors)
with open('/tmp/cf-dist-config.json', 'w') as f:
    json.dump(config, f, indent=2)
"

aws cloudfront update-distribution \
    --id "$DIST_ID" \
    --if-match "$ETAG" \
    --distribution-config file:///tmp/cf-dist-config.json \
    --query 'Distribution.Status' --output text

rm /tmp/cf-dist-config.json
echo "Lambda@Edge associated with CloudFront distribution $DIST_ID"

echo ""
echo "========================================"
echo "  Auth Lambda Deployed"
echo "========================================"
echo ""
echo "  Function:     $FUNCTION_NAME"
echo "  Version ARN:  $VERSION_ARN"
echo "  Distribution: $DIST_ID"
echo "  Org gate:     openshift-psap"
echo ""
echo "  CloudFront will take 5-10 min to redeploy."
echo "  Test: https://d3a5l0t7t5dflc.cloudfront.net/test/index.html"
echo "  (should redirect to GitHub login)"
echo ""
