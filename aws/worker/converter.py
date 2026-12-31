"""Fargate task: converts one downloaded video to HLS and stores it under streams/.

Every quality level and audio track is a single fragmented MP4 that players read
by byte range, so a stream is a handful of S3 objects instead of thousands.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
from math import ceil
from pathlib import PurePosixPath

import job as jobs
from job import JobError, log

MAX_RUNTIME = int(os.environ.get("MAX_RUNTIME_SECONDS", 12 * 60 * 60))
SEGMENT_SECONDS = 4
AUDIO_KBPS = 160

# The largest frame of each quality level, and its peak video bitrate in kbit/s.
LEVELS = [(1920, 1080, 6000), (1280, 720, 3000), (854, 480, 1200)]

THUMB_WIDTH = 240
THUMB_GRID = 10
MAX_THUMBS = 400

# Bitmap subtitles such as PGS and VobSub would need OCR.
TEXT_SUBTITLES = {"subrip", "ass", "ssa", "mov_text", "webvtt", "text"}
SUBTITLE_FILES = {".srt", ".ass", ".ssa", ".vtt"}

# HDR video looks washed out unless its brightness is mapped down to SDR.
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
TONE_MAP = (
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,"
    "zscale=t=bt709:m=bt709:r=tv,"
)

# A crafted "video" can be a playlist that makes ffmpeg fetch URLs, including the
# task's credentials. Reading only local files prevents that.
SAFE_INPUT = ["-protocol_whitelist", "file"]


def probe(path):
    result = subprocess.run(
        ["ffprobe", "-v", "error", *SAFE_INPUT, "-of", "json", "-show_streams", "-show_format", path],
        capture_output=True,
        text=True,
    )
    if result.returncode:
        raise JobError("This file could not be read as a video. It may be damaged.")
    info = json.loads(result.stdout)
    streams = info.get("streams", [])
    videos = [
        s
        for s in streams
        if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")
    ]
    if not videos:
        raise JobError("This file has no video")
    duration = float(info["format"].get("duration", 0))
    if duration <= 0:
        raise JobError("The length of this video could not be read. It may be damaged.")
    return {
        "duration": duration,
        "video": videos[0],
        "audio": [s for s in streams if s["codec_type"] == "audio"],
        "subtitles": [s for s in streams if s.get("codec_name") in TEXT_SUBTITLES],
    }


def choose_levels(width, height):
    """Sizes to encode, largest first, never larger than the source."""
    fits = [i for i, (w, h, _) in enumerate(LEVELS) if width <= w and height <= h]
    levels = []
    for max_width, max_height, kbps in LEVELS[fits[-1] if fits else 0 :]:
        scale = min(max_width / width, max_height / height, 1)
        size = [max(2, round(side * scale / 2) * 2) for side in (width, height)]
        levels.append((*size, kbps))
    return levels


def track_names(tracks, kind):
    """A readable, unique name for each audio or subtitle track."""
    names = []
    for number, (title, language) in enumerate(tracks, 1):
        name = re.sub(r'["\r\n]', " ", title or language or f"{kind} {number}").strip()
        names.append(f"{name} ({number})" if name in names else name)
    return names


def tags(stream):
    found = {k.lower(): v for k, v in stream.get("tags", {}).items()}
    language = found.get("language", "")
    valid = re.fullmatch(r"[A-Za-z]{2,3}(-[A-Za-z0-9]+)*", language) and language != "und"
    return found.get("title"), language if valid else None


def encode_command(source, info, levels, thumb_seconds):
    video, audio = info["video"], info["audio"]
    prepare = "yadif=deint=interlaced,"
    if video.get("color_transfer") in HDR_TRANSFERS:
        prepare += TONE_MAP
    outputs = [f"[in{i}]" for i in range(len(levels) + 1)]
    filters = [f"[0:{video['index']}]{prepare}split={len(outputs)}{''.join(outputs)}"]
    maps, rates, variants = [], [], []
    group = ",agroup:audio" if audio else ""
    for i, (width, height, kbps) in enumerate(levels):
        filters.append(f"[in{i}]scale={width}:{height},format=yuv420p[v{i}]")
        maps += ["-map", f"[v{i}]"]
        rates += [f"-maxrate:v:{i}", f"{kbps}k", f"-bufsize:v:{i}", f"{kbps * 2}k"]
        variants.append(f"v:{i}{group},name:video{i}")
    for i, stream in enumerate(audio):
        maps += ["-map", f"0:{stream['index']}"]
        variants.append(f"a:{i}{group},name:audio{i}")
    filters.append(
        f"[in{len(levels)}]fps=1/{thumb_seconds},scale={THUMB_WIDTH}:-2,"
        f"tile={THUMB_GRID}x{THUMB_GRID}[thumbs]"
    )
    return [
        *("ffmpeg", "-v", "error", "-nostdin", "-nostats", "-progress", "pipe:1", "-y"),
        *SAFE_INPUT,
        *("-i", source, "-filter_complex", ";".join(filters)),
        *maps,
        *("-c:v", "libx264", "-preset", "veryfast", "-crf", "21"),
        *rates,
        # Keyframes at the same times in every level let players switch cleanly.
        *("-force_key_frames", f"expr:gte(t,n_forced*{SEGMENT_SECONDS})", "-sc_threshold", "0"),
        *("-c:a", "aac", "-ac", "2", "-b:a", f"{AUDIO_KBPS}k", "-map_metadata", "-1"),
        *("-f", "hls", "-hls_time", str(SEGMENT_SECONDS), "-hls_playlist_type", "vod"),
        *("-hls_segment_type", "fmp4", "-hls_flags", "single_file+independent_segments"),
        *("-master_pl_name", "ffmpeg.m3u8", "-var_stream_map", " ".join(variants)),
        *("-hls_segment_filename", "%v.mp4", "%v.m3u8"),
        *("-map", "[thumbs]", "-q:v", "5", "thumbs%d.jpg"),
    ]


def encode(job, command, duration, folder):
    errors = folder.parent / "ffmpeg.log"
    started = time.monotonic()
    last_report = float("-inf")
    with (
        open(errors, "w") as stderr,
        subprocess.Popen(
            command, cwd=folder, stdout=subprocess.PIPE, stderr=stderr, text=True
        ) as process,
    ):
        try:
            for line in process.stdout:
                key, _, value = line.strip().partition("=")
                now = time.monotonic()
                if now - started > MAX_RUNTIME:
                    raise JobError("The conversion exceeded the time limit")
                if key != "out_time_us" or not value.isdigit():
                    continue
                if now - last_report < jobs.PROGRESS_INTERVAL:
                    continue
                last_report = now
                percent = min(99, int(int(value) / 1e6 / duration * 100))
                job.update(status="CONVERTING", progress_percent=percent)
                log.info("Converted %d%%", percent)
        except BaseException:
            process.kill()
            raise
    if process.returncode:
        lines = errors.read_text(errors="replace").strip().splitlines()
        log.error("ffmpeg failed:\n%s", "\n".join(lines[-20:]))
        raise JobError(f"The conversion failed: {lines[-1] if lines else 'unknown ffmpeg error'}")


def extract_subtitles(source, info, sidecars, folder):
    """Write each readable subtitle track as WebVTT. Returns (title, language, file)."""
    inputs = [(source, s["index"], *tags(s)) for s in info["subtitles"]]
    for path, label in sidecars:
        language = label if re.fullmatch(r"[A-Za-z]{2,3}", label) else None
        inputs.append((path, 0, label or None, language))
    found = []
    for path, index, title, language in inputs:
        output = f"subtitles{len(found)}.vtt"
        # Older subtitle files are often not UTF-8.
        for charset in ([], ["-sub_charenc", "cp1252"]):
            result = subprocess.run(
                [
                    *("ffmpeg", "-v", "error", "-nostdin", "-y", *SAFE_INPUT, *charset),
                    *("-i", path, "-map", f"0:{index}", "-c:s", "webvtt", output),
                ],
                cwd=folder,
                capture_output=True,
            )
            if result.returncode == 0 and (folder / output).stat().st_size > 10:
                found.append((title, language, output))
                break
        else:
            log.warning("Skipped a subtitle track that could not be read")
            (folder / output).unlink(missing_ok=True)
    return found


def bitrates(playlist):
    """Peak and average bits per second of a byte-range playlist."""
    durations = [float(d) for d in re.findall(r"#EXTINF:([\d.]+)", playlist)]
    sizes = [int(n) for n in re.findall(r"#EXT-X-BYTERANGE:(\d+)@", playlist)]
    # A very short last segment would exaggerate the peak.
    peak = max((s * 8 / d for s, d in zip(sizes, durations) if d >= 1), default=0)
    average = sum(sizes) * 8 / sum(durations)
    return round(max(peak, average)), round(average)


def media_line(kind, group, name, language, uri, default):
    parts = [f"TYPE={kind}", f'GROUP-ID="{group}"', f'NAME="{name}"']
    if language:
        parts.append(f'LANGUAGE="{language}"')
    parts += [f"DEFAULT={'YES' if default else 'NO'}"]
    parts += [f"AUTOSELECT={'YES' if default or language else 'NO'}"]
    return f"#EXT-X-MEDIA:{','.join(parts)},URI=\"{uri}\""


def write_playlists(folder, info, levels, subtitles, thumb_seconds):
    duration = info["duration"]
    read = lambda name: (folder / name).read_text()
    lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"]

    audio_peak = audio_average = 0
    names = track_names([tags(s) for s in info["audio"]], "Audio")
    defaults = [bool(s.get("disposition", {}).get("default")) for s in info["audio"]]
    default = defaults.index(True) if True in defaults else 0
    for i, stream in enumerate(info["audio"]):
        peak, average = bitrates(read(f"audio{i}.m3u8"))
        audio_peak, audio_average = max(audio_peak, peak), max(audio_average, average)
        lines.append(
            media_line("AUDIO", "audio", names[i], tags(stream)[1], f"audio{i}.m3u8", i == default)
        )

    names = track_names([(title, language) for title, language, _ in subtitles], "Subtitles")
    for i, (_, language, file) in enumerate(subtitles):
        lines.append(
            media_line("SUBTITLES", "subtitles", names[i], language, f"subtitles{i}.m3u8", False)
        )
        (folder / f"subtitles{i}.m3u8").write_text(
            f"#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{ceil(duration)}\n"
            f"#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:{duration:.3f},\n{file}\n#EXT-X-ENDLIST\n"
        )

    # ffmpeg knows the exact codec strings, so take them from its own playlist.
    codecs = re.findall(r'CODECS="([^"]+)"', read("ffmpeg.m3u8"))
    (folder / "ffmpeg.m3u8").unlink()
    for i, (width, height, _) in enumerate(levels):
        peak, average = bitrates(read(f"video{i}.m3u8"))
        attributes = [
            f"BANDWIDTH={peak + audio_peak}",
            f"AVERAGE-BANDWIDTH={average + audio_average}",
            f"RESOLUTION={width}x{height}",
            f'CODECS="{codecs[i]}"',
        ]
        attributes += ['AUDIO="audio"'] if info["audio"] else []
        attributes += ['SUBTITLES="subtitles"'] if subtitles else []
        lines += [f"#EXT-X-STREAM-INF:{','.join(attributes)}", f"video{i}.m3u8"]

    sheets = len(list(folder.glob("thumbs*.jpg")))
    if sheets:
        width, height, _ = levels[0]
        size = f"{THUMB_WIDTH}x{round(THUMB_WIDTH * height / width / 2) * 2}"
        lines.append(
            f"#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=10000,RESOLUTION={size},"
            'CODECS="jpeg",URI="thumbs.m3u8"'
        )
        sheet_seconds = thumb_seconds * THUMB_GRID**2
        thumbs = [
            "#EXTM3U",
            "#EXT-X-VERSION:7",
            f"#EXT-X-TARGETDURATION:{sheet_seconds}",
            "#EXT-X-PLAYLIST-TYPE:VOD",
            "#EXT-X-IMAGES-ONLY",
        ]
        for i in range(sheets):
            thumbs += [
                f"#EXTINF:{min(sheet_seconds, max(1, duration - i * sheet_seconds)):.3f},",
                f"#EXT-X-TILES:RESOLUTION={size},LAYOUT={THUMB_GRID}x{THUMB_GRID},"
                f"DURATION={thumb_seconds}",
                f"thumbs{i + 1}.jpg",
            ]
        (folder / "thumbs.m3u8").write_text("\n".join([*thumbs, "#EXT-X-ENDLIST", ""]))

    (folder / "master.m3u8").write_text("\n".join([*lines, ""]))


def check_disk_space(duration, levels, path):
    output = sum(kbps + AUDIO_KBPS for *_, kbps in levels) * 1000 / 8 * duration
    free = shutil.disk_usage(path).free
    if output > free:
        raise JobError(
            f"The converted video could need {output / 1e9:.1f} GB but the task has "
            f"{free / 1e9:.1f} GB free. Redeploy with a larger ConverterDiskGiB."
        )


def fetch(job, s3, bucket, item, folder):
    """Download the video, and any subtitle files next to it that share its name."""
    key = PurePosixPath(f"downloads/{item['download_id']}/{item['path']}")
    size = s3.head_object(Bucket=bucket, Key=str(key))["ContentLength"]
    free = shutil.disk_usage(folder).free
    if size > free:
        raise JobError(
            f"The video is {size / 1e9:.1f} GB but the task has {free / 1e9:.1f} GB free. "
            "Redeploy with a larger ConverterDiskGiB."
        )
    job.update(status="CONVERTING", progress_percent=0)
    source = folder / f"source{key.suffix}"
    s3.download_file(bucket, str(key), str(source))

    sidecars = []
    prefix = str(key.with_suffix(""))
    for found in s3.list_objects_v2(Bucket=bucket, Prefix=prefix).get("Contents", []):
        name = PurePosixPath(found["Key"])
        if name.suffix.lower() in SUBTITLE_FILES and name.parent == key.parent:
            path = folder / f"sidecar{len(sidecars)}{name.suffix.lower()}"
            s3.download_file(bucket, str(name), str(path))
            # "Film.en.srt" next to "Film.mp4" is labelled "en".
            sidecars.append((str(path), str(name.with_suffix(""))[len(prefix) :].strip(" ._-")))
    return str(source), sidecars


def work(job, s3, bucket, folder):
    source, sidecars = fetch(job, s3, bucket, job.load(), folder)
    info = probe(source)
    levels = choose_levels(info["video"]["width"], info["video"]["height"])
    check_disk_space(info["duration"], levels, folder)
    log.info("Converting %.0f s of video to %s", info["duration"], levels)

    output = folder / "output"
    output.mkdir()
    thumb_seconds = max(2, ceil(info["duration"] / MAX_THUMBS))
    subtitles = extract_subtitles(source, info, sidecars, output)
    encode(job, encode_command(source, info, levels, thumb_seconds), info["duration"], output)
    write_playlists(output, info, levels, subtitles, thumb_seconds)
    jobs.upload(job, s3, bucket, output, f"streams/{job.id}/")


if __name__ == "__main__":
    sys.exit(jobs.main(work))
