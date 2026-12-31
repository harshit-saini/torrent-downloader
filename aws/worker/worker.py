"""Fargate worker: downloads one torrent, uploads its files to S3, then exits.

The job (source URL, status, progress) lives in DynamoDB. The API Lambda creates
it and passes only JOB_ID to the task.
"""

import ipaddress
import logging
import mimetypes
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

import boto3
import libtorrent as lt
from botocore.exceptions import ClientError

log = logging.getLogger("worker")

METADATA_TIMEOUT = int(os.environ.get("METADATA_TIMEOUT_SECONDS", 10 * 60))
STALL_TIMEOUT = int(os.environ.get("STALL_TIMEOUT_SECONDS", 30 * 60))
MAX_RUNTIME = int(os.environ.get("MAX_RUNTIME_SECONDS", 12 * 60 * 60))
PROGRESS_INTERVAL = float(os.environ.get("PROGRESS_INTERVAL_SECONDS", 10))

DISK_HEADROOM = 500 * 1024 * 1024
MAX_TORRENT_FILE = 10 * 1024 * 1024
# Data sent to peers is billed as internet egress, so keep it low. Zero would be
# treated as "unlimited", and peers favour clients that share a little.
UPLOAD_RATE_LIMIT = 100 * 1024

DHT_NODES = ",".join(
    [
        "dht.libtorrent.org:25401",
        "router.bittorrent.com:6881",
        "dht.transmissionbt.com:6881",
        "router.utorrent.com:6881",
    ]
)


class JobError(Exception):
    """A failure whose message is meant for the API caller."""


class JobCancelled(Exception):
    """The job is no longer active in DynamoDB, so stop working on it."""


class Job:
    """The DynamoDB record. Writes succeed only while the job is active."""

    ACTIVE = ("QUEUED", "DOWNLOADING", "UPLOADING")

    def __init__(self, table, job_id):
        self.table = table
        self.id = job_id

    def source(self):
        item = self.table.get_item(Key={"job_id": self.id}, ConsistentRead=True).get("Item")
        if not item:
            raise JobError("Job record not found")
        return item["source"]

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


def check_public_host(url):
    """Reject URLs that point inside the VPC or at the task credentials endpoint."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise JobError("Torrent link must be an http(s) URL")
    try:
        infos = socket.getaddrinfo(parts.hostname, parts.port, type=socket.SOCK_STREAM)
    except (OSError, ValueError) as e:
        raise JobError(f"Cannot resolve {parts.hostname}: {e}") from e
    if not all(ipaddress.ip_address(info[4][0]).is_global for info in infos):
        raise JobError("Torrent link must point to a public address")


class PublicRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if newurl.startswith("magnet:"):
            raise MagnetRedirect(newurl)
        check_public_host(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class MagnetRedirect(Exception):
    """Some indexers answer a .torrent link with a redirect to a magnet link."""


def fetch_torrent_file(url):
    check_public_host(url)
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    opener = urllib.request.build_opener(PublicRedirectHandler)
    try:
        with opener.open(request, timeout=30) as response:
            data = response.read(MAX_TORRENT_FILE + 1)
    except OSError as e:
        raise JobError(f"Could not fetch the torrent file: {e}") from e
    if len(data) > MAX_TORRENT_FILE:
        raise JobError("The link returned more than 10 MB, so it is not a .torrent file")
    return data


def torrent_params(source):
    """Turn a magnet link or .torrent URL into libtorrent add_torrent_params."""
    if not source.startswith("magnet:"):
        try:
            data = fetch_torrent_file(source)
        except MagnetRedirect as redirect:
            source = str(redirect)
        else:
            try:
                return lt.load_torrent_buffer(data)
            except RuntimeError as e:
                raise JobError(f"The link did not return a valid .torrent file: {e}") from e
    try:
        return lt.parse_magnet_uri(source)
    except RuntimeError as e:
        raise JobError(f"Invalid magnet link: {e}") from e


def create_session():
    return lt.session(
        {
            "listen_interfaces": "0.0.0.0:6881",
            "dht_bootstrap_nodes": DHT_NODES,
            "upload_rate_limit": UPLOAD_RATE_LIMIT,
            "alert_mask": lt.alert.category_t.error_notification
            | lt.alert.category_t.storage_notification,
        }
    )


def check_disk_space(size, path):
    free = shutil.disk_usage(path).free - DISK_HEADROOM
    if size > free:
        raise JobError(
            f"Torrent is {size / 1e9:.1f} GB but the task has {max(free, 0) / 1e9:.1f} GB free. "
            "Redeploy with a larger DiskGiB."
        )


def flush_to_disk(session, handle, timeout=600):
    """Stop the torrent and wait until every block has been written out."""
    handle.unset_flags(lt.torrent_flags.auto_managed)
    handle.pause()
    handle.flush_cache()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        session.wait_for_alert(1000)
        for alert in session.pop_alerts():
            if isinstance(alert, lt.cache_flushed_alert):
                return
            if isinstance(alert, lt.file_error_alert):
                raise JobError(f"Disk error: {alert.message()}")
    raise JobError("Timed out writing the download to disk")


def download(job, source, save_path):
    params = torrent_params(source)
    params.save_path = str(save_path)
    session = create_session()
    handle = session.add_torrent(params)

    started = last_activity = time.monotonic()
    last_report = float("-inf")
    last_done = 0
    checked_size = False

    while True:
        status = handle.status()
        now = time.monotonic()

        if status.errc.value():
            raise JobError(f"Torrent error: {status.errc.message()}")
        if status.has_metadata and not checked_size:
            check_disk_space(status.total_wanted, save_path)
            checked_size = True
            last_activity = now
            last_report = float("-inf")
            log.info("Downloading %s (%d bytes)", status.name, status.total_wanted)
        if status.total_wanted_done > last_done:
            last_done = status.total_wanted_done
            last_activity = now

        if checked_size and status.is_finished:
            job.update(
                name=status.name,
                total_bytes=status.total_wanted,
                downloaded_bytes=status.total_wanted_done,
            )
            break

        if not checked_size and now - last_activity > METADATA_TIMEOUT:
            raise JobError("No peers provided the torrent's metadata. It may have no seeders.")
        if checked_size and now - last_activity > STALL_TIMEOUT:
            raise JobError(f"Download stalled at {status.progress:.1%} with no active seeders.")
        if now - started > MAX_RUNTIME:
            raise JobError(f"Download exceeded the time limit at {status.progress:.1%}.")

        if now - last_report >= PROGRESS_INTERVAL:
            fields = {
                "status": "DOWNLOADING",
                "download_rate": status.download_payload_rate,
                "peers": status.num_peers,
            }
            if checked_size:
                fields |= {
                    "name": status.name,
                    "total_bytes": status.total_wanted,
                    "downloaded_bytes": status.total_wanted_done,
                }
            job.update(**fields)
            last_report = now
            log.info(
                "%.1f%% %d kB/s from %d peers",
                status.progress * 100,
                status.download_payload_rate // 1000,
                status.num_peers,
            )
        time.sleep(1)

    flush_to_disk(session, handle)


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


def upload(job, s3, bucket, save_path):
    job.update(status="UPLOADING", uploaded_bytes=0)
    progress = UploadProgress(job)
    # A torrent can contain symlinks. Never follow them out of the download folder.
    files = [p for p in sorted(save_path.rglob("*")) if p.is_file() and not p.is_symlink()]
    if not files:
        raise JobError("The torrent contained no files")
    for path in files:
        key = f"downloads/{job.id}/{path.relative_to(save_path).as_posix()}"
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        log.info("Uploading s3://%s/%s", bucket, key)
        s3.upload_file(
            str(path), bucket, key, ExtraArgs={"ContentType": content_type}, Callback=progress
        )
    job.update(status="COMPLETED", uploaded_bytes=progress.sent, completed_at=int(time.time()))
    log.info("Uploaded %d files", len(files))


def run(job, s3, bucket, work_dir):
    try:
        with tempfile.TemporaryDirectory(dir=work_dir) as save_path:
            download(job, job.source(), Path(save_path))
            upload(job, s3, bucket, Path(save_path))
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


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    job = Job(boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"]), os.environ["JOB_ID"])
    return run(job, boto3.client("s3"), os.environ["BUCKET_NAME"], os.environ.get("WORK_DIR"))


if __name__ == "__main__":
    sys.exit(main())
