"""Runs the real worker against a local seeder. Only AWS is mocked."""

import os
import threading
import time
from pathlib import Path

import boto3
import libtorrent as lt
import pytest

import job as jobs
import worker

FILES = {
    "movie/video.bin": os.urandom(3_000_000),
    "movie/subs/english.txt": b"hello",
    "movie/empty.txt": b"",
}


@pytest.fixture
def seeder(tmp_path):
    root = tmp_path / "seed"
    for name, data in FILES.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    torrent = lt.create_torrent(lt.list_files(str(root / "movie")))
    lt.set_piece_hashes(torrent, str(root))
    data = lt.bencode(torrent.generate())
    params = lt.load_torrent_buffer(data)
    params.save_path = str(root)
    session = lt.session({"listen_interfaces": "127.0.0.1:0", "enable_dht": False})
    handle = session.add_torrent(params)
    while not handle.status().is_seeding:
        time.sleep(0.05)
    magnet = f"{lt.make_magnet_uri(params)}&x.pe=127.0.0.1:{session.listen_port()}"
    yield handle, magnet, data
    session.pause()


@pytest.fixture
def run(aws, tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "PROGRESS_INTERVAL", 0)

    def run(source, **fields):
        aws.put_item(Item={"job_id": "j1", "status": "QUEUED", "source": source} | fields)
        work = tmp_path / "work"
        work.mkdir()
        code = jobs.run(worker.work, jobs.Job(aws, "j1"), boto3.client("s3"), "files", work)
        assert not list(work.iterdir()), "the download folder was not removed"
        return code, aws.get_item(Key={"job_id": "j1"})["Item"]

    return run


def uploaded():
    s3 = boto3.client("s3")
    objects = s3.list_objects_v2(Bucket="files").get("Contents", [])
    return {
        o["Key"].removeprefix("downloads/j1/"): s3.get_object(Bucket="files", Key=o["Key"])[
            "Body"
        ].read()
        for o in objects
    }


def test_magnet_is_downloaded_and_uploaded(seeder, run):
    code, job = run(seeder[1])
    assert (code, job["status"]) == (0, "COMPLETED"), job
    assert uploaded() == FILES
    size = sum(map(len, FILES.values()))
    assert (job["name"], job["total_bytes"], job["uploaded_bytes"]) == ("movie", size, size)


def test_torrent_link_is_downloaded(seeder, run, monkeypatch):
    _, magnet, data = seeder
    monkeypatch.setattr(worker, "fetch_torrent_file", lambda url: data)
    load = worker.torrent_params
    peers = lt.parse_magnet_uri(magnet).peers

    def with_peer(source):
        params = load(source)
        params.peers = peers
        return params

    monkeypatch.setattr(worker, "torrent_params", with_peer)
    code, job = run("https://example.com/movie.torrent")
    assert (code, job["status"]) == (0, "COMPLETED"), job
    assert uploaded() == FILES


def test_torrent_larger_than_the_disk_fails(seeder, run, monkeypatch):
    monkeypatch.setattr(worker, "DISK_HEADROOM", 10**18)
    code, job = run(seeder[1])
    assert (code, job["status"]) == (1, "FAILED")
    assert "DiskGiB" in job["error"]
    assert not uploaded()


def test_no_seeders_times_out(run, monkeypatch):
    monkeypatch.setattr(worker, "METADATA_TIMEOUT", 1)
    code, job = run("magnet:?xt=urn:btih:" + "a" * 40)
    assert (code, job["status"]) == (1, "FAILED")
    assert "seeders" in job["error"]


def test_stalled_download_fails(seeder, run, monkeypatch):
    handle, magnet, _ = seeder
    handle.set_upload_limit(20_000)
    monkeypatch.setattr(worker, "STALL_TIMEOUT", 2)
    timer = threading.Timer(3, handle.pause)
    handle.unset_flags(lt.torrent_flags.auto_managed)
    timer.start()
    code, job = run(magnet)
    timer.cancel()
    assert (code, job["status"]) == (1, "FAILED")
    assert "stalled" in job["error"]


def test_cancelled_job_stops_without_changing_status(seeder, run):
    code, job = run(seeder[1], status="CANCELLED")
    assert (code, job["status"]) == (0, "CANCELLED")
    assert not uploaded()


def test_cancel_during_upload_stops_the_upload(seeder, run, aws, monkeypatch):
    class CancelFirst(jobs.UploadProgress):
        def __call__(self, sent):
            aws.update_item(
                Key={"job_id": "j1"},
                UpdateExpression="SET #s = :s",
                ExpressionAttributeNames={"#s": "status"},
                ExpressionAttributeValues={":s": "CANCELLED"},
            )
            super().__call__(sent)

    monkeypatch.setattr(jobs, "UploadProgress", CancelFirst)
    code, job = run(seeder[1])
    assert (code, job["status"]) == (0, "CANCELLED")


def test_symlinks_are_not_uploaded(aws, tmp_path):
    aws.put_item(Item={"job_id": "j1", "status": "DOWNLOADING"})
    secret = tmp_path / "secret"
    secret.write_text("secret")
    folder = tmp_path / "download"
    folder.mkdir()
    (folder / "real.txt").write_text("ok")
    (folder / "link.txt").symlink_to(secret)
    jobs.upload(jobs.Job(aws, "j1"), boto3.client("s3"), "files", Path(folder), "downloads/j1/")
    assert uploaded() == {"real.txt": b"ok"}


@pytest.mark.parametrize(
    "url",
    [
        "http://169.254.170.2/v2/credentials",
        "http://127.0.0.1/a.torrent",
        "http://10.20.0.5/a.torrent",
        "http://[::1]/a.torrent",
        "http://localhost/a.torrent",
        "file:///etc/passwd",
    ],
)
def test_private_addresses_are_refused(url):
    with pytest.raises(jobs.JobError):
        worker.fetch_torrent_file(url)


def redirect(target):
    return worker.PublicRedirectHandler().redirect_request(
        worker.urllib.request.Request("http://example.com/"), None, 302, "Found", {}, target
    )


def test_redirects_are_checked():
    with pytest.raises(jobs.JobError):
        redirect("http://169.254.170.2/v2/credentials")
    with pytest.raises(worker.MagnetRedirect):
        redirect("magnet:?xt=urn:btih:" + "a" * 40)
