import json
import time
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

import boto3
import pytest

import app

MAGNET = "magnet:?xt=urn:btih:" + "a" * 40 + "&dn=test"
TASK_ARN = "arn:aws:ecs:eu-west-1:123456789012:task/c/1"


class FakeEcs:
    def __init__(self):
        self.running = {}
        self.stopped, self.started, self.tasks = [], [], []
        self.failure = None

    def list_tasks(self, **kwargs):
        return {"taskArns": self.running.get(kwargs["family"], [])}

    def run_task(self, **kwargs):
        self.started.append(kwargs)
        if self.failure:
            return {"tasks": [], "failures": [{"reason": self.failure}]}
        return {"tasks": [{"taskArn": TASK_ARN}], "failures": []}

    def stop_task(self, **kwargs):
        self.stopped.append(kwargs["task"])

    def describe_tasks(self, **kwargs):
        return {"tasks": self.tasks}


@pytest.fixture
def ecs(aws, monkeypatch):
    fake = FakeEcs()
    monkeypatch.setattr(app, "ecs", fake)
    return fake


def call(method, resource, job_id=None, body=None, query=None, **path):
    response = app.handler(
        {
            "httpMethod": method,
            "resource": resource,
            "pathParameters": {"id": job_id} | path if job_id else None,
            "queryStringParameters": query,
            "body": body if body is None or isinstance(body, str) else json.dumps(body),
        },
        None,
    )
    is_json = response["headers"]["Content-Type"] == "application/json"
    return response["statusCode"], json.loads(response["body"]) if is_json else response["body"]


def create(url=MAGNET):
    return call("POST", "/downloads", body={"url": url})


def get(job_id, **query):
    return call("GET", "/downloads/{id}", job_id, query=query or None)


def put_job(table, job_id="j1", **fields):
    table.put_item(
        Item={"job_id": job_id, "status": "QUEUED", "source": MAGNET, "created_at": 1} | fields
    )
    return job_id


def test_create_starts_a_task_for_the_job(ecs):
    status, body = create()
    assert (status, body["status"]) == (202, "QUEUED")
    task = ecs.started[0]
    assert task["startedBy"] == body["id"]
    assert task["overrides"]["containerOverrides"][0]["environment"] == [
        {"name": "JOB_ID", "value": body["id"]}
    ]
    assert get(body["id"])[1]["source"] == MAGNET


def test_create_accepts_torrent_links_and_v2_magnets(ecs):
    assert create("https://example.com/a.torrent")[0] == 202
    assert create("magnet:?xt=urn:btmh:1220" + "b" * 64)[0] == 202
    assert create("magnet:?dn=x&xt=urn%3Abtih%3A" + "A2" * 16)[0] == 202


@pytest.mark.parametrize(
    "body",
    [
        None,
        "not json",
        "[]",
        {},
        {"url": None},
        {"url": ""},
        {"url": "ftp://example.com/a.torrent"},
        {"url": "file:///etc/passwd"},
        {"url": "https://"},
        {"url": "http://[bad"},
        {"url": "magnet:?dn=no-hash"},
        {"url": "magnet:?xt=urn:btih:short"},
        {"url": "https://example.com/" + "a" * 20000},
    ],
)
def test_create_rejects_bad_input(ecs, body):
    status, response = call("POST", "/downloads", body=body)
    assert status == 400 and response["error"]
    assert not ecs.started


def test_create_enforces_the_concurrency_limit(ecs):
    ecs.running = {"s-worker": ["a", "b"]}
    assert create()[0] == 429
    assert not ecs.started


def test_create_reports_a_task_that_cannot_start(ecs):
    ecs.failure = "RESOURCE:CPU"
    status, body = create()
    assert status == 503 and "RESOURCE:CPU" in body["error"]
    job = call("GET", "/downloads")[1]["downloads"][0]
    assert job["status"] == "FAILED"


def test_get_reports_progress(ecs, aws):
    put_job(aws, status="DOWNLOADING", total_bytes=1000, downloaded_bytes=255, peers=3)
    body = get("j1")[1]
    assert (body["progress_percent"], body["peers"]) == (25.5, 3)
    assert "files" not in body


def test_get_unknown_job(ecs):
    assert get("nope")[0] == 404


def test_completed_job_lists_files_with_links(ecs, aws):
    put_job(aws, status="COMPLETED")
    s3 = boto3.client("s3")
    s3.put_object(Bucket="files", Key="downloads/j1/Dir/ä file.txt", Body=b"hello")
    s3.put_object(Bucket="files", Key="downloads/j10/other.txt", Body=b"x")
    body = get("j1")[1]
    [file] = body["files"]
    assert (file["path"], file["size"]) == ("Dir/ä file.txt", 5)
    url = urlsplit(file["url"])
    assert url.hostname == "files.s3.eu-west-1.amazonaws.com"
    query = parse_qs(url.query)
    assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
    assert query["response-content-disposition"] == [
        "attachment; filename*=UTF-8''%C3%A4%20file.txt"
    ]


def test_file_list_is_paged(ecs, aws, monkeypatch):
    monkeypatch.setattr(app, "FILES_PER_PAGE", 2)
    put_job(aws, status="COMPLETED")
    for i in range(3):
        boto3.client("s3").put_object(Bucket="files", Key=f"downloads/j1/{i}", Body=b"x")
    first = get("j1")[1]
    second = get("j1", next_token=first["next_token"])[1]
    assert [f["path"] for f in first["files"] + second["files"]] == ["0", "1", "2"]
    assert "next_token" not in second


def test_list_is_newest_first(ecs, aws):
    put_job(aws, "old", created_at=1)
    put_job(aws, "new", created_at=2)
    assert [j["id"] for j in call("GET", "/downloads")[1]["downloads"]] == ["new", "old"]


def test_cancel_stops_the_task_once(ecs, aws):
    put_job(aws, status="DOWNLOADING", task_arn=TASK_ARN)
    status, body = call("POST", "/downloads/{id}/cancel", "j1")
    assert (status, body["status"]) == (200, "CANCELLED")
    assert ecs.stopped == [TASK_ARN]
    assert call("POST", "/downloads/{id}/cancel", "j1")[0] == 409


def stop(ecs, **task):
    ecs.tasks = [{"startedBy": "j1", "createdAt": datetime.now(timezone.utc)} | task]
    app.task_stopped_handler({"detail": {"taskArn": TASK_ARN}}, None)


def stored_files():
    return boto3.client("s3").list_objects_v2(Bucket="files")["KeyCount"]


def test_crashed_task_fails_the_job_and_removes_partial_files(ecs, aws):
    put_job(aws, status="UPLOADING")
    boto3.client("s3").put_object(Bucket="files", Key="downloads/j1/part", Body=b"x")
    boto3.client("s3").put_object(Bucket="files", Key="downloads/j10/keep", Body=b"x")
    stop(ecs, containers=[{"exitCode": 137}])
    body = get("j1")[1]
    assert body["status"] == "FAILED" and "memory" in body["error"]
    assert stored_files() == 1


def test_image_pull_error_is_reported(ecs, aws):
    put_job(aws)
    stop(ecs, containers=[{"reason": "CannotPullContainerError: not found"}])
    assert "CannotPull" in get("j1")[1]["error"]


def test_completed_task_keeps_its_status_and_files(ecs, aws):
    put_job(aws, status="COMPLETED")
    boto3.client("s3").put_object(Bucket="files", Key="downloads/j1/file", Body=b"x")
    stop(ecs, containers=[{"exitCode": 0}])
    assert get("j1")[1]["status"] == "COMPLETED"
    assert stored_files() == 1


def test_stopped_task_without_a_job_is_ignored(ecs):
    stop(ecs, startedBy="someone-else")
    ecs.tasks = []
    app.task_stopped_handler({"detail": {"taskArn": TASK_ARN}}, None)


# --- Streams ----------------------------------------------------------------


@pytest.fixture
def download(ecs, aws):
    put_job(aws, status="COMPLETED")
    for path in ("Film/film.mkv", "Film/readme.txt"):
        boto3.client("s3").put_object(Bucket="files", Key=f"downloads/j1/{path}", Body=b"x")


def convert(path="Film/film.mkv", job_id="j1"):
    return call("POST", "/downloads/{id}/streams", job_id, body={"path": path})


def set_status(table, job_id, status):
    table.update_item(
        Key={"job_id": job_id},
        UpdateExpression="SET #s = :s",
        ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={":s": status},
    )


def test_files_say_whether_they_can_be_converted(download):
    files = {f["path"]: f["convertible"] for f in get("j1")[1]["files"]}
    assert files == {"Film/film.mkv": True, "Film/readme.txt": False}


def test_convert_starts_the_converter_and_is_listed_with_its_download(ecs, download):
    status, stream = convert()
    assert (status, stream["status"], stream["path"]) == (202, "QUEUED", "Film/film.mkv")
    assert ecs.started[0]["taskDefinition"].endswith("s-converter:1")
    assert ecs.started[0]["startedBy"] == stream["id"]
    [listed] = call("GET", "/downloads")[1]["downloads"]
    assert (listed["id"], [s["id"] for s in listed["streams"]]) == ("j1", [stream["id"]])
    assert call("GET", "/streams/{id}", stream["id"])[1]["status"] == "QUEUED"


def test_convert_refuses_what_it_cannot_convert(ecs, aws, download):
    assert convert("Film/readme.txt")[0] == 400
    assert convert("Film/missing.mkv")[0] == 404
    assert convert("../j2/film.mkv")[0] == 404
    assert convert(job_id="nope")[0] == 404
    assert call("POST", "/downloads/{id}/streams", "j1", body={"path": 5})[0] == 400
    put_job(aws, "running", status="DOWNLOADING")
    assert convert(job_id="running")[0] == 409
    ecs.running = {"s-converter": ["a"]}
    assert convert()[0] == 429
    assert not ecs.started


def test_a_video_is_converted_once_at_a_time_but_can_be_retried(ecs, aws, download):
    stream = convert()[1]
    assert convert()[0] == 409
    assert call("POST", "/streams/{id}/cancel", stream["id"])[1]["status"] == "CANCELLED"
    status, again = convert()
    assert (status, again["id"], again["status"]) == (202, stream["id"], "QUEUED")
    assert len(ecs.started) == 2


def test_failed_conversion_keeps_the_download(ecs, aws, download):
    stream = convert()[1]
    boto3.client("s3").put_object(Bucket="files", Key=f"streams/{stream['id']}/a.mp4", Body=b"x")
    stop(ecs, startedBy=stream["id"], containers=[{"exitCode": 1}])
    assert call("GET", "/streams/{id}", stream["id"])[1]["status"] == "FAILED"
    keys = [o["Key"] for o in boto3.client("s3").list_objects_v2(Bucket="files")["Contents"]]
    assert keys == ["downloads/j1/Film/film.mkv", "downloads/j1/Film/readme.txt"]


def test_late_event_of_an_earlier_attempt_is_ignored(ecs, aws, download):
    stream = convert()[1]
    earlier = datetime.fromtimestamp(time.time() - 60, timezone.utc)
    stop(ecs, startedBy=stream["id"], createdAt=earlier)
    assert call("GET", "/streams/{id}", stream["id"])[1]["status"] == "QUEUED"


def test_playlists_are_signed_only_when_complete(ecs, aws, download):
    stream = convert()[1]
    s3 = boto3.client("s3")
    master = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio0.m3u8"\nvideo0.m3u8\n'
    media = (
        '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="video0.mp4",BYTERANGE="8@0"\n'
        "#EXTINF:4,\n#EXT-X-BYTERANGE:9@8\nvideo0.mp4\n#EXTINF:4,\nvideo0.mp4\n#EXT-X-ENDLIST\n"
    )
    for name, text in (("master", master), ("video0", media)):
        s3.put_object(Bucket="files", Key=f"streams/{stream['id']}/{name}.m3u8", Body=text.encode())

    def playlist(name):
        return call("GET", "/streams/{id}/{playlist}", stream["id"], playlist=name)

    assert playlist("master.m3u8")[0] == 404
    set_status(aws, stream["id"], "COMPLETED")
    assert playlist("master.m3u8")[1] == master.replace("VERSION:7", "VERSION:8")
    status, text = playlist("video0.m3u8")
    lines = text.splitlines()
    assert status == 200
    assert lines[1].startswith('#EXT-X-DEFINE:NAME="file0",VALUE="https://files.s3.eu-west-1.')
    assert lines[3] == '#EXT-X-MAP:URI="{$file0}",BYTERANGE="8@0"'
    assert lines.count("{$file0}") == 2 and text.count("https://") == 1
    assert playlist("../j1/x.m3u8")[0] == playlist("video9.m3u8")[0] == 404
    assert call("GET", "/streams/{id}", "j1")[0] == 404
