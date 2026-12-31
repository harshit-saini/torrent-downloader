import json
from urllib.parse import parse_qs, urlsplit

import boto3
import pytest

import app

MAGNET = "magnet:?xt=urn:btih:" + "a" * 40 + "&dn=test"
TASK_ARN = "arn:aws:ecs:eu-west-1:123456789012:task/c/1"


class FakeEcs:
    def __init__(self):
        self.running, self.stopped, self.started, self.tasks = [], [], [], []
        self.failure = None

    def list_tasks(self, **kwargs):
        return {"taskArns": self.running}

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


def call(method, resource, job_id=None, body=None, query=None):
    response = app.handler(
        {
            "httpMethod": method,
            "resource": resource,
            "pathParameters": {"id": job_id} if job_id else None,
            "queryStringParameters": query,
            "body": body if body is None or isinstance(body, str) else json.dumps(body),
        },
        None,
    )
    return response["statusCode"], json.loads(response["body"])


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
    ecs.running = ["a", "b"]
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
    ecs.tasks = [{"startedBy": "j1"} | task]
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
