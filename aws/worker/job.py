"""What the download and conversion tasks share: the job record, errors and uploads."""

import logging
import mimetypes
import os
import tempfile
import threading
import time
from pathlib import Path

import boto3
from botocore.exceptions import ClientError

log = logging.getLogger("worker")

PROGRESS_INTERVAL = float(os.environ.get("PROGRESS_INTERVAL_SECONDS", 10))

CONTENT_TYPES = {".m3u8": "application/vnd.apple.mpegurl", ".vtt": "text/vtt"}


class JobError(Exception):
    """A failure whose message is meant for the API caller."""


class JobCancelled(Exception):
    """The job is no longer active in DynamoDB, so stop working on it."""


class Job:
    """The DynamoDB record. Writes succeed only while the job is active."""

    ACTIVE = ("QUEUED", "DOWNLOADING", "CONVERTING", "UPLOADING")

    def __init__(self, table, job_id):
        self.table = table
        self.id = job_id

    def load(self):
        item = self.table.get_item(Key={"job_id": self.id}, ConsistentRead=True).get("Item")
        if not item:
            raise JobError("Job record not found")
        return item

    def update(self, **fields):
        fields["updated_at"] = int(time.time())
        names = {f"#{k}": k for k in fields} | {"#status": "status"}
        values = {f":{k}": v for k, v in fields.items()}
        active = {f":active{i}": s for i, s in enumerate(self.ACTIVE)}
        try:
            self.table.update_item(
                Key={"job_id": self.id},
                UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                ConditionExpression=f"#status IN ({', '.join(active)})",
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values | active,
            )
        except ClientError as e:
            if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
                raise JobCancelled from None
            raise


class UploadProgress:
    """boto3 transfer callback. Called from several threads at once."""

    def __init__(self, job):
        self.job = job
        self.sent = 0
        self.last_report = time.monotonic()
        self.lock = threading.Lock()

    def __call__(self, sent):
        with self.lock:
            self.sent += sent
            if time.monotonic() - self.last_report < PROGRESS_INTERVAL:
                return
            self.last_report = time.monotonic()
            total = self.sent
        self.job.update(uploaded_bytes=total)


def upload(job, s3, bucket, folder, prefix):
    """Upload everything in a folder, then mark the job as completed."""
    # A torrent can contain symlinks. Never follow them out of the folder.
    files = [p for p in sorted(folder.rglob("*")) if p.is_file() and not p.is_symlink()]
    if not files:
        raise JobError("There were no files to save")
    total = sum(p.stat().st_size for p in files)
    job.update(status="UPLOADING", uploaded_bytes=0, total_bytes=total)
    progress = UploadProgress(job)
    for path in files:
        key = f"{prefix}{path.relative_to(folder).as_posix()}"
        content_type = (
            CONTENT_TYPES.get(path.suffix)
            or mimetypes.guess_type(path.name)[0]
            or "application/octet-stream"
        )
        log.info("Uploading s3://%s/%s", bucket, key)
        s3.upload_file(
            str(path), bucket, key, ExtraArgs={"ContentType": content_type}, Callback=progress
        )
    job.update(status="COMPLETED", uploaded_bytes=progress.sent, completed_at=int(time.time()))
    log.info("Uploaded %d files", len(files))


def run(work, job, s3, bucket, work_dir):
    """Call work(job, s3, bucket, folder) in a temporary folder and record any failure."""
    try:
        with tempfile.TemporaryDirectory(dir=work_dir) as folder:
            work(job, s3, bucket, Path(folder))
        return 0
    except JobCancelled:
        log.info("Job is no longer active, stopping")
        return 0
    except Exception as e:
        log.exception("Job failed")
        message = str(e) if isinstance(e, JobError) else f"{type(e).__name__}: {e}"
        try:
            job.update(status="FAILED", error=message)
        except JobCancelled:
            pass
        return 1


def main(work):
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    job = Job(boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"]), os.environ["JOB_ID"])
    return run(work, job, boto3.client("s3"), os.environ["BUCKET_NAME"], os.environ.get("WORK_DIR"))
