"""API Lambda: torrent downloads, and HLS streams made from the downloaded videos.

Both are jobs in one DynamoDB table. A stream is a job with a `download_id`.

`handler` serves API Gateway. `task_stopped_handler` runs whenever a Fargate task
stops, so a task that crashed or never started does not leave its job stuck.
"""

import base64
import binascii
import hashlib
import json
import os
import re
import time
import uuid
from decimal import Decimal
from urllib.parse import parse_qs, quote, urlsplit

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

ACTIVE = ("QUEUED", "DOWNLOADING", "CONVERTING", "UPLOADING")
MAX_SOURCE_LENGTH = 16 * 1024
LINK_EXPIRY_SECONDS = 3600
# Long enough for most films. Players fetch the playlist again if links expire.
STREAM_EXPIRY_SECONDS = 6 * 3600
FILES_PER_PAGE = 500
VIDEO_SUFFIXES = (
    *(".mkv", ".mp4", ".m4v", ".mov", ".avi", ".webm", ".ts", ".m2ts", ".mts"),
    *(".mpg", ".mpeg", ".wmv", ".flv", ".ogv", ".vob"),
)

REGION = os.environ["AWS_REGION"]
CLUSTER = os.environ["CLUSTER_ARN"]
BUCKET = os.environ["BUCKET_NAME"]

table = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])
ecs = boto3.client("ecs")
# The regional endpoint matters: links to the global one can redirect, which
# breaks their signature, while a new bucket's DNS is still propagating.
s3 = boto3.client(
    "s3",
    endpoint_url=f"https://s3.{REGION}.amazonaws.com",
    config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def handler(event, context):
    routes = {
        "POST /downloads": create_download,
        "GET /downloads": list_downloads,
        "GET /downloads/{id}": get_download,
        "POST /downloads/{id}/cancel": cancel_job,
        "POST /downloads/{id}/streams": create_stream,
        "GET /streams/{id}": get_stream,
        "POST /streams/{id}/cancel": cancel_job,
        "GET /streams/{id}/{playlist}": get_playlist,
    }
    try:
        status, body = routes[f"{event['httpMethod']} {event['resource']}"](event)
    except ApiError as e:
        status, body = e.status, {"error": str(e)}
    if isinstance(body, str):
        headers = {"Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store"}
        return {"statusCode": status, "headers": headers, "body": body}
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body, default=to_json),
    }


def to_json(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(f"Cannot serialise {type(value).__name__}")


# --- Routes -----------------------------------------------------------------


def create_download(event):
    source = parse_source(event)
    check_limit("WORKER", int(os.environ["MAX_CONCURRENT_DOWNLOADS"]), "downloads")
    return 202, present(start_job("WORKER", {"job_id": str(uuid.uuid4()), "source": source}))


def list_downloads(event):
    jobs, page = [], {}
    while True:
        result = table.scan(**page)
        jobs += result["Items"]
        if "LastEvaluatedKey" not in result:
            break
        page = {"ExclusiveStartKey": result["LastEvaluatedKey"]}
    jobs.sort(key=lambda job: job["created_at"], reverse=True)
    streams = {}
    for job in jobs:
        if "download_id" in job:
            streams.setdefault(job["download_id"], []).append(present(job))
    downloads = [job for job in jobs if "download_id" not in job][:100]
    return 200, {
        "downloads": [present(job) | {"streams": streams.get(job["job_id"], [])} for job in downloads]
    }


def get_download(event):
    job = load_job(event["pathParameters"]["id"])
    body = present(job)
    if job["status"] == "COMPLETED":
        token = (event.get("queryStringParameters") or {}).get("next_token")
        body |= list_files(job["job_id"], token)
    return 200, body


def cancel_job(event):
    job = load_job(event["pathParameters"]["id"])
    if not finish(job["job_id"], "CANCELLED"):
        raise ApiError(409, "This has already finished")
    # Without a task_arn the task is still being launched. The worker checks the
    # job's status when it starts, so it will exit by itself.
    if "task_arn" in job:
        ecs.stop_task(cluster=CLUSTER, task=job["task_arn"], reason="Cancelled through the API")
    return 200, present(load_job(job["job_id"]))


def create_stream(event):
    """Convert one video of a finished download to HLS."""
    path = parse_field(event, "path", '{"path": "Film/film.mkv"}')
    download = load_job(event["pathParameters"]["id"])
    if "download_id" in download or download["status"] != "COMPLETED":
        raise ApiError(409, "Wait for the download to finish first")
    if not path.lower().endswith(VIDEO_SUFFIXES):
        raise ApiError(400, "This file is not a video")
    try:
        s3.head_object(Bucket=BUCKET, Key=f"downloads/{download['job_id']}/{path}")
    except ClientError as e:
        # S3 answers 403 for a missing file, because this role may list only some folders.
        if e.response["Error"]["Code"] in ("403", "404", "NoSuchKey"):
            raise ApiError(404, "No such file in this download") from e
        raise
    check_limit("CONVERTER", int(os.environ["MAX_CONCURRENT_CONVERSIONS"]), "conversions")
    # One stream per file: converting it again replaces the earlier stream.
    file_id = hashlib.sha256(path.encode()).hexdigest()[:12]
    job = {
        "job_id": f"{download['job_id']}-{file_id}",
        "download_id": download["job_id"],
        "path": path,
    }
    return 202, present(start_job("CONVERTER", job))


def get_stream(event):
    return 200, present(load_stream(event))


def get_playlist(event):
    """An HLS playlist whose media files are signed S3 links."""
    stream = load_stream(event)
    name = event["pathParameters"]["playlist"]
    if stream["status"] != "COMPLETED" or not re.fullmatch(r"[a-z0-9]+\.m3u8", name):
        raise ApiError(404, "No such playlist")
    try:
        file = s3.get_object(Bucket=BUCKET, Key=f"streams/{stream['job_id']}/{name}")
    except ClientError as e:
        if e.response["Error"]["Code"] in ("NoSuchKey", "AccessDenied"):
            raise ApiError(404, "This stream is no longer in S3") from e
        raise
    return 200, sign_playlist(file["Body"].read().decode(), f"streams/{stream['job_id']}/")


def sign_playlist(text, prefix):
    """Replace media file names with signed links.

    A long film names the same file over a thousand times, so each link is defined
    once as an HLS variable. Playlist names stay relative and lead back to this API.
    """
    names = {}

    def variable(name):
        return "{$%s}" % names.setdefault(name, f"file{len(names)}")

    lines = []
    for line in text.splitlines():
        if line and not line.startswith("#") and not line.endswith(".m3u8"):
            line = variable(line)
        elif line.startswith("#EXT-X-MAP:"):
            line = re.sub(r'URI="([^"]+)"', lambda m: f'URI="{variable(m[1])}"', line)
        elif line.startswith("#EXT-X-VERSION:"):
            line = "#EXT-X-VERSION:8"
        lines.append(line)
    definitions = [
        f'#EXT-X-DEFINE:NAME="{variable}",VALUE="{sign(prefix + name, STREAM_EXPIRY_SECONDS)}"'
        for name, variable in names.items()
    ]
    return "\n".join([lines[0], *definitions, *lines[1:], ""])


# --- Task state -------------------------------------------------------------


def task_stopped_handler(event, context):
    """EventBridge target for ECS tasks that reached STOPPED."""
    arn = event["detail"]["taskArn"]
    tasks = ecs.describe_tasks(cluster=CLUSTER, tasks=[arn])["tasks"]
    job_id = tasks[0].get("startedBy") if tasks else None
    job = table.get_item(Key={"job_id": job_id}).get("Item") if job_id else None
    if not job:
        print(f"Ignoring {arn}: it does not belong to a job")
        return
    if tasks[0]["createdAt"].timestamp() < job["created_at"]:
        print(f"Ignoring {arn}: the job has been started again since")
        return
    finish(job_id, "FAILED", stop_reason(tasks[0]))
    if load_job(job_id)["status"] != "COMPLETED":
        delete_files(job)


def check_limit(kind, limit, name):
    family = os.environ[f"{kind}_TASK_ARN"].rsplit("/", 1)[-1].split(":")[0]
    tasks = ecs.list_tasks(cluster=CLUSTER, family=family, desiredStatus="RUNNING")["taskArns"]
    if len(tasks) >= limit:
        raise ApiError(429, f"Already running {limit} {name}. Try again when one finishes.")


def start_job(kind, fields):
    now = int(time.time())
    job = fields | {"status": "QUEUED", "created_at": now, "updated_at": now}
    try:
        table.put_item(
            Item=job,
            ConditionExpression="attribute_not_exists(job_id) OR NOT #status IN "
            f"({', '.join(f':active{i}' for i in range(len(ACTIVE)))})",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={f":active{i}": s for i, s in enumerate(ACTIVE)},
        )
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise ApiError(409, "This video is already being converted") from e
        raise
    try:
        task_arn = start_task(job["job_id"], os.environ[f"{kind}_TASK_ARN"])
    except Exception as e:
        print(f"RunTask failed for {job['job_id']}: {e}")
        finish(job["job_id"], "FAILED", f"Could not start the Fargate task: {e}")
        raise ApiError(503, f"Could not start the Fargate task: {e}") from e
    table.update_item(
        Key={"job_id": job["job_id"]},
        UpdateExpression="SET task_arn = :arn",
        ExpressionAttributeValues={":arn": task_arn},
    )
    return job


def stop_reason(task):
    container = (task.get("containers") or [{}])[0]
    if container.get("exitCode") == 137:
        return "The task ran out of memory or was killed"
    return container.get("reason") or task.get("stoppedReason") or "The task stopped"


def start_task(job_id, task_definition):
    result = ecs.run_task(
        cluster=CLUSTER,
        taskDefinition=task_definition,
        launchType="FARGATE",
        count=1,
        startedBy=job_id,
        networkConfiguration={
            "awsvpcConfiguration": {
                "subnets": os.environ["SUBNET_IDS"].split(","),
                "securityGroups": [os.environ["SECURITY_GROUP_ID"]],
                "assignPublicIp": "ENABLED",
            }
        },
        overrides={
            "containerOverrides": [
                {"name": "worker", "environment": [{"name": "JOB_ID", "value": job_id}]}
            ]
        },
    )
    if not result["tasks"]:
        raise RuntimeError(result["failures"][0].get("reason", "unknown ECS failure"))
    return result["tasks"][0]["taskArn"]


# --- Jobs -------------------------------------------------------------------


def load_job(job_id):
    job = table.get_item(Key={"job_id": job_id}, ConsistentRead=True).get("Item")
    if not job:
        raise ApiError(404, "No such download")
    return job


def load_stream(event):
    job = load_job(event["pathParameters"]["id"])
    if "download_id" not in job:
        raise ApiError(404, "No such stream")
    return job


def finish(job_id, status, error=None):
    """Move an active job to a final status. Returns False if it was already final."""
    names = {"#status": "status"}
    values = {":status": status, ":now": int(time.time())}
    values |= {f":active{i}": s for i, s in enumerate(ACTIVE)}
    update = "SET #status = :status, updated_at = :now"
    if error:
        names["#error"] = "error"
        values[":error"] = error
        update += ", #error = :error"
    try:
        table.update_item(
            Key={"job_id": job_id},
            UpdateExpression=update,
            ConditionExpression="#status IN (:active0, :active1, :active2, :active3)",
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise
    return True


def present(job):
    """The public view of a job, with progress worked out for its current stage."""
    body = {k: v for k, v in job.items() if k not in ("job_id", "task_arn")}
    body = {"id": job["job_id"], **body}
    done = job.get("uploaded_bytes" if job["status"] == "UPLOADING" else "downloaded_bytes")
    if job["status"] == "COMPLETED":
        body["progress_percent"] = 100
    elif done is not None and job.get("total_bytes"):
        body["progress_percent"] = round(float(done / job["total_bytes"]) * 100, 1)
    if job["status"] != "DOWNLOADING":
        body.pop("download_rate", None)
        body.pop("peers", None)
    return body


# --- Files ------------------------------------------------------------------


def list_files(job_id, token=None):
    prefix = f"downloads/{job_id}/"
    page = {"ContinuationToken": token} if token else {}
    try:
        result = s3.list_objects_v2(Bucket=BUCKET, Prefix=prefix, MaxKeys=FILES_PER_PAGE, **page)
    except ClientError as e:
        if token and e.response["Error"]["Code"] == "InvalidArgument":
            raise ApiError(400, "Invalid next_token") from e
        raise
    body = {
        "s3_uri": f"s3://{BUCKET}/{prefix}",
        "links_expire_in_seconds": LINK_EXPIRY_SECONDS,
        "files": [
            {
                "path": item["Key"].removeprefix(prefix),
                "size": item["Size"],
                "url": sign(
                    item["Key"],
                    LINK_EXPIRY_SECONDS,
                    ResponseContentDisposition=attachment(item["Key"]),
                ),
                "convertible": item["Key"].lower().endswith(VIDEO_SUFFIXES),
            }
            for item in result.get("Contents", [])
        ],
    }
    if result["IsTruncated"]:
        body["next_token"] = result["NextContinuationToken"]
    return body


def sign(key, seconds, **params):
    return s3.generate_presigned_url(
        "get_object", Params={"Bucket": BUCKET, "Key": key} | params, ExpiresIn=seconds
    )


def attachment(key):
    """Make browsers save the file instead of opening it."""
    return f"attachment; filename*=UTF-8''{quote(key.rsplit('/', 1)[-1], safe='')}"


def delete_files(job):
    """Remove the partial upload of a job that did not complete."""
    folder = "streams" if "download_id" in job else "downloads"
    pages = s3.get_paginator("list_objects_v2").paginate(
        Bucket=BUCKET, Prefix=f"{folder}/{job['job_id']}/"
    )
    for page in pages:
        if keys := [{"Key": item["Key"]} for item in page.get("Contents", [])]:
            s3.delete_objects(Bucket=BUCKET, Delete={"Objects": keys, "Quiet": True})


# --- Input ------------------------------------------------------------------


def parse_field(event, field, example):
    body = event.get("body") or ""
    try:
        if event.get("isBase64Encoded"):
            body = base64.b64decode(body).decode()
        value = json.loads(body)[field]
    except (ValueError, KeyError, TypeError, binascii.Error):
        value = None
    if not isinstance(value, str):
        raise ApiError(400, f"Send a JSON body like {example}")
    return value


def parse_source(event):
    source = parse_field(event, "url", '{"url": "magnet:?xt=urn:btih:..."}').strip()
    if len(source) > MAX_SOURCE_LENGTH:
        raise ApiError(400, "The link is too long")

    try:
        parts = urlsplit(source)
        valid_http = parts.scheme in ("http", "https") and bool(parts.hostname)
    except ValueError:
        raise ApiError(400, "The link is not a valid URL") from None
    if parts.scheme == "magnet":
        hashes = parse_qs(parts.query).get("xt", [])
        pattern = r"urn:(btih:([0-9a-f]{40}|[a-z2-7]{32})|btmh:1220[0-9a-f]{64})"
        if not any(re.fullmatch(pattern, h, re.IGNORECASE) for h in hashes):
            raise ApiError(400, "The magnet link has no valid BitTorrent info hash")
    elif not valid_http:
        raise ApiError(400, "url must be a magnet: link or an http(s) link to a .torrent file")
    return source
