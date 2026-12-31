"""Converts small generated videos with the real ffmpeg. Only AWS is mocked."""

import json
import re
import shutil
import subprocess

import boto3
import pytest

import converter
import job as jobs

if not shutil.which("ffmpeg"):
    pytest.skip("ffmpeg is not installed", allow_module_level=True)

SRT = "1\n00:00:01,000 --> 00:00:03,000\nCaf\u00e9 <i>noir</i>\n"
STREAM_ID = "d1-abc"


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, args)], check=True)


@pytest.fixture
def convert(aws, tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "PROGRESS_INTERVAL", 0)
    s3 = boto3.client("s3")

    def convert(files, path, status="QUEUED"):
        for name, source in files.items():
            s3.upload_file(str(source), "files", f"downloads/d1/{name}")
        aws.put_item(
            Item={"job_id": STREAM_ID, "download_id": "d1", "path": path, "status": status}
        )
        work = tmp_path / "work"
        work.mkdir()
        code = jobs.run(converter.work, jobs.Job(aws, STREAM_ID), s3, "files", work)
        assert not list(work.iterdir()), "the work folder was not removed"
        return code, aws.get_item(Key={"job_id": STREAM_ID})["Item"]

    return convert


def stored():
    s3 = boto3.client("s3")
    prefix = f"streams/{STREAM_ID}/"
    objects = s3.list_objects_v2(Bucket="files", Prefix=prefix).get("Contents", [])
    return {
        o["Key"].removeprefix(prefix): s3.get_object(Bucket="files", Key=o["Key"])["Body"].read()
        for o in objects
    }


def test_film_with_two_languages_and_subtitles(convert, tmp_path):
    (tmp_path / "in.srt").write_text(SRT)
    # An old subtitle file that is not UTF-8.
    (tmp_path / "side.srt").write_bytes(SRT.encode("cp1252"))
    ffmpeg(
        *("-f", "lavfi", "-i", "testsrc2=s=1280x536:r=24:d=9", "-f", "lavfi", "-i", "sine=d=9"),
        *("-i", tmp_path / "in.srt", "-map", "0", "-map", "1", "-map", "1", "-map", "2"),
        *("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt"),
        *("-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fra"),
        *("-metadata:s:a:1", 'title=The "French" dub', "-metadata:s:s:0", "language=eng"),
        *("-disposition:a:0", "0", "-disposition:a:1", "default", tmp_path / "film.mkv"),
    )
    code, job = convert(
        {"Film/film.mkv": tmp_path / "film.mkv", "Film/film.de.srt": tmp_path / "side.srt"},
        "Film/film.mkv",
    )
    assert (code, job["status"]) == (0, "COMPLETED"), job
    files = stored()
    assert set(files) == {
        *("master.m3u8", "video0.m3u8", "video0.mp4", "video1.m3u8", "video1.mp4"),
        *("audio0.m3u8", "audio0.mp4", "audio1.m3u8", "audio1.mp4", "thumbs.m3u8", "thumbs1.jpg"),
        *("subtitles0.m3u8", "subtitles0.vtt", "subtitles1.m3u8", "subtitles1.vtt"),
    }
    master = files["master.m3u8"].decode()
    assert re.findall(r",RESOLUTION=(\d+x\d+),CODECS=\"avc1", master) == ["1280x536", "854x358"]
    assert 'NAME="eng",LANGUAGE="eng",DEFAULT=NO' in master
    assert 'NAME="The  French  dub",LANGUAGE="fra",DEFAULT=YES' in master
    assert 'TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="de",LANGUAGE="de"' in master
    assert "Caf\u00e9 <i>noir</i>" in files["subtitles0.vtt"].decode()
    assert "Caf\u00e9 <i>noir</i>" in files["subtitles1.vtt"].decode()

    # Every level cuts at the same times, and the byte ranges cover the whole file.
    durations = [
        re.findall(r"#EXTINF:([\d.]+)", files[f"video{i}.m3u8"].decode()) for i in range(2)
    ]
    assert durations[0] == durations[1] and durations[0][:2] == ["4.000000", "4.000000"]
    ranges = re.findall(r"(\d+)@(\d+)", files["video0.m3u8"].decode())
    position = 0
    for length, offset in ranges:
        assert int(offset) == position
        position += int(length)
    assert position == len(files["video0.mp4"])


def test_silent_small_video_is_not_enlarged(convert, tmp_path):
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x240:r=10:d=3", tmp_path / "a.mp4")
    code, job = convert({"a.mp4": tmp_path / "a.mp4"}, "a.mp4")
    assert (code, job["status"]) == (0, "COMPLETED"), job
    master = stored()["master.m3u8"].decode()
    assert re.findall(r"RESOLUTION=(\d+x\d+),CODECS=\"avc1", master) == ["320x240"]
    assert "AUDIO" not in master and "SUBTITLES" not in master


def test_hdr_video_is_tone_mapped(convert, tmp_path):
    ffmpeg(
        *("-f", "lavfi", "-i", "testsrc2=s=640x360:r=10:d=2", "-pix_fmt", "yuv420p10le"),
        *("-c:v", "libx265", "-x265-params", "log-level=none", "-color_primaries", "bt2020"),
        *("-color_trc", "smpte2084", "-colorspace", "bt2020nc", tmp_path / "hdr.mkv"),
    )
    code, job = convert({"hdr.mkv": tmp_path / "hdr.mkv"}, "hdr.mkv")
    assert (code, job["status"]) == (0, "COMPLETED"), job
    (tmp_path / "out.mp4").write_bytes(stored()["video0.mp4"])
    video = converter.probe(tmp_path / "out.mp4")["video"]
    assert (video["pix_fmt"], video["color_transfer"]) == ("yuv420p", "bt709")


def test_damaged_and_missing_files_fail_with_a_reason(convert, aws, tmp_path):
    (tmp_path / "bad.mkv").write_bytes(b"not a video" * 100)
    code, job = convert({"bad.mkv": tmp_path / "bad.mkv"}, "bad.mkv")
    assert (code, job["status"]) == (1, "FAILED") and "damaged" in job["error"]
    assert not stored()


def test_a_playlist_posing_as_a_video_cannot_make_requests(convert, tmp_path):
    (tmp_path / "evil.ts").write_text(
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n"
        "http://169.254.170.2/v2/credentials.ts\n#EXT-X-ENDLIST\n"
    )
    code, job = convert({"evil.ts": tmp_path / "evil.ts"}, "evil.ts")
    assert (code, job["status"]) == (1, "FAILED")


def test_cancelled_job_is_not_converted(convert, tmp_path):
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x240:r=10:d=3", tmp_path / "a.mp4")
    code, job = convert({"a.mp4": tmp_path / "a.mp4"}, "a.mp4", status="CANCELLED")
    assert (code, job["status"]) == (0, "CANCELLED")
    assert not stored()


@pytest.mark.parametrize(
    "source, sizes",
    [
        ((3840, 2160), ["1920x1080", "1280x720", "854x480"]),
        ((1920, 800), ["1920x800", "1280x534", "854x356"]),
        ((1366, 768), ["1366x768", "1280x720", "854x480"]),
        ((1280, 720), ["1280x720", "854x480"]),
        ((1080, 1920), ["608x1080", "404x720", "270x480"]),
        ((321, 241), ["320x240"]),
    ],
)
def test_levels(source, sizes):
    assert [f"{w}x{h}" for w, h, _ in converter.choose_levels(*source)] == sizes


def test_track_names_are_unique_and_safe():
    tracks = [("Main", "eng"), ("Main", "eng"), (None, "fra"), (None, None), ('a"\nb', None)]
    names = converter.track_names(tracks, "Audio")
    assert names == ["Main", "Main (2)", "fra", "Audio 4", "a  b"]
