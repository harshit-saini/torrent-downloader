import os
import sys
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

ROOT = Path(__file__).parent.parent
sys.path[:0] = [str(ROOT / "api"), str(ROOT / "worker")]

# Fake credentials, so a mistake in a test can never reach a real account.
os.environ.update(
    AWS_ACCESS_KEY_ID="test",
    AWS_SECRET_ACCESS_KEY="test",
    AWS_SESSION_TOKEN="test",
    AWS_REGION="eu-west-1",
    AWS_DEFAULT_REGION="eu-west-1",
    TABLE_NAME="jobs",
    BUCKET_NAME="files",
    CLUSTER_ARN="arn:aws:ecs:eu-west-1:123456789012:cluster/c",
    WORKER_TASK_ARN="arn:aws:ecs:eu-west-1:123456789012:task-definition/s-worker:1",
    CONVERTER_TASK_ARN="arn:aws:ecs:eu-west-1:123456789012:task-definition/s-converter:1",
    SUBNET_IDS="subnet-a,subnet-b",
    SECURITY_GROUP_ID="sg-1",
    MAX_CONCURRENT_DOWNLOADS="2",
    MAX_CONCURRENT_CONVERSIONS="1",
)
os.environ.pop("AWS_PROFILE", None)


@pytest.fixture
def aws():
    with mock_aws():
        boto3.client("s3").create_bucket(
            Bucket="files", CreateBucketConfiguration={"LocationConstraint": "eu-west-1"}
        )
        table = boto3.resource("dynamodb").create_table(
            TableName="jobs",
            BillingMode="PAY_PER_REQUEST",
            AttributeDefinitions=[{"AttributeName": "job_id", "AttributeType": "S"}],
            KeySchema=[{"AttributeName": "job_id", "KeyType": "HASH"}],
        )
        yield table
