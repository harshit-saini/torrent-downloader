#!/usr/bin/env bash
# Deploys the stack, then builds and pushes the images of the two Fargate tasks.
#
#   ./deploy.sh
#   ./deploy.sh --parameter-overrides DiskGiB=100 MaxConcurrentDownloads=5
#
# STACK_NAME, AWS_REGION and AWS_PROFILE are read from the environment.
set -euo pipefail
cd "$(dirname "$0")"

STACK_NAME="${STACK_NAME:-torrent-downloader}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region || true)}}"
if [ -z "$AWS_REGION" ]; then
  echo "Set a region first, for example: export AWS_REGION=us-east-1" >&2
  exit 1
fi
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"

docker info >/dev/null 2>&1 || { echo "Docker is not running" >&2; exit 1; }

# An account that has never used ECS lacks this role. It fails harmlessly if the
# role already exists.
aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com >/dev/null 2>&1 || true

sam deploy \
  --template-file template.yaml \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --capabilities CAPABILITY_IAM \
  --resolve-s3 \
  --no-confirm-changeset \
  --no-fail-on-empty-changeset \
  "$@"

output() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

REPOSITORY="$(output WorkerRepositoryUri)"
aws ecr get-login-password | docker login --username AWS --password-stdin "${REPOSITORY%%/*}"
for IMAGE in downloader:latest converter:converter; do
  docker build --platform linux/amd64 --provenance=false \
    --target "${IMAGE%:*}" -t "$REPOSITORY:${IMAGE#*:}" worker
  docker push "$REPOSITORY:${IMAGE#*:}"
done

cat <<EOF

Deployed. To use it:

  export API_URL=$(output ApiUrl)
  export API_KEY=\$(aws apigateway get-api-key --region $AWS_REGION --include-value --api-key $(output ApiKeyId) --query value --output text)

  curl -X POST "\$API_URL/downloads" -H "x-api-key: \$API_KEY" -H "Content-Type: application/json" -d '{"url": "magnet:?xt=urn:btih:..."}'
EOF
