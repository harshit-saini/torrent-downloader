# Torrent downloader on AWS

Send a magnet link or a `.torrent` link to an API. A Fargate task downloads it and puts the files in S3. The API then gives you temporary download links. It can also convert the videos to HLS, so that they play in a browser.

For a web page on top of this API, see [`../ui`](../ui). For the video player alone, see [`../hls-player`](../hls-player).

```mermaid
flowchart LR
    You -->|x-api-key| APIGW[API Gateway] --> API[Lambda: API]
    API -->|create job| DB[(DynamoDB)]
    API -->|RunTask| W[Fargate task: download or convert]
    W -->|progress| DB
    W -->|files| S3[(S3)]
    W -.->|task stopped| EB[EventBridge] --> C[Lambda: clean-up]
    C -->|mark failed| DB
    You -->|temporary links| S3
```

Each download and each conversion gets its own Fargate task, which exits when it finishes. A torrent can take hours and Lambda stops after 15 minutes, so Lambda only starts and tracks the work.

## Deploy

You need the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) with credentials, the [SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) and Docker. AWS CloudShell has all three installed.

```bash
export AWS_REGION=us-east-1
./deploy.sh
```

The script ends by printing the commands that set `API_URL` and `API_KEY`. Run it again after any change.

To change a setting, pass it to the script. Settings you leave out keep their current value.

```bash
./deploy.sh --parameter-overrides DiskGiB=100 MaxConcurrentDownloads=5
```

| Setting | Default | Meaning |
|---|---|---|
| `DiskGiB` | 20 | Disk per download, up to 200. The default fits torrents up to about 18 GB. |
| `MaxConcurrentDownloads` | 3 | The API returns 429 while this many are running. |
| `ConverterDiskGiB` | 50 | Disk per conversion, up to 200. It holds the video and all converted versions. |
| `MaxConcurrentConversions` | 1 | The API returns 429 while this many are running. Each one uses 4 vCPUs. |
| `FileRetentionDays` | 0 | Delete files and converted videos from S3 after this many days. 0 keeps them. |

## Use

Start a download:

```bash
curl -X POST "$API_URL/downloads" \
  -H "x-api-key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"url": "magnet:?xt=urn:btih:..."}'
```

```json
{"id": "6f1c...", "status": "QUEUED", "source": "magnet:?xt=urn:btih:...", "created_at": 1767182400, "updated_at": 1767182400}
```

Check on it, and get the links once `status` is `COMPLETED`:

```bash
curl -H "x-api-key: $API_KEY" "$API_URL/downloads/6f1c..."
```

```json
{
  "id": "6f1c...",
  "status": "COMPLETED",
  "name": "ubuntu-24.04-desktop-amd64.iso",
  "progress_percent": 100,
  "s3_uri": "s3://.../downloads/6f1c.../",
  "links_expire_in_seconds": 3600,
  "files": [{"path": "ubuntu-24.04-desktop-amd64.iso", "size": 6114656256, "url": "https://...", "convertible": false}]
}
```

| Request | Purpose |
|---|---|
| `POST /downloads` | Start a download |
| `GET /downloads` | List the 100 newest downloads |
| `GET /downloads/{id}` | Status, progress and links |
| `POST /downloads/{id}/cancel` | Stop a running download |
| `POST /downloads/{id}/streams` | Convert one video to HLS |
| `GET /streams/{id}` | Status and progress of a conversion |
| `POST /streams/{id}/cancel` | Stop a running conversion |
| `GET /streams/{id}/master.m3u8` | The stream, for a video player |

`status` is one of `QUEUED`, `DOWNLOADING`, `CONVERTING`, `UPLOADING`, `COMPLETED`, `FAILED` or `CANCELLED`. A failed job has an `error` field.

Links last up to an hour. Request the job again for new ones. A torrent with more than 500 files returns a `next_token`; pass it as `?next_token=...` (URL-encoded) for the next page.

To copy a whole torrent, use `aws s3 sync <s3_uri> .`

## Convert a video to HLS

Files with `"convertible": true` can be converted once the download has completed. Pass the file's `path`:

```bash
curl -X POST "$API_URL/downloads/6f1c.../streams" \
  -H "x-api-key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"path": "Film/film.mkv"}'
```

The answer has the stream's `id`. `GET /downloads` lists the `streams` of each download too. Converting the same file again replaces its stream.

The original file stays as it is. The stream goes to `streams/{id}/` in the same bucket, with:

- H.264 video at 1080p, 720p and 480p, but never larger than the original. HDR becomes standard colours.
- Every audio track, as stereo AAC
- Text subtitles from the video, and `.srt`, `.ass` or `.vtt` files next to it that start with the video's name. Picture subtitles, as on Blu-ray discs, are left out.
- Preview pictures for the timeline

The bucket stays private. The API adds signed links to the playlists on each request, and they last up to 6 hours. A player must send the `x-api-key` header for the playlists, so a web page should fetch them through its own server, as `../ui` does.

## Cost

Approximate `us-east-1` prices. Almost nothing is charged while no task is running.

| Item | Price |
|---|---|
| Download task (1 vCPU, 2 GB, public IP) | $0.05 per hour while downloading |
| Conversion task (4 vCPUs, 8 GB, public IP) | $0.20 per hour while converting |
| S3 storage | $0.023 per GB per month |
| **Downloading or watching from S3** | **$0.09 per GB after the first 100 GB each month** |

Expect a 1080p conversion to take about as long as the video lasts, and a 4K one longer. A stream takes at most about 5 GB per hour of video.

Three limits stop a dead torrent from running up a bill. A job fails after 10 minutes without metadata, 30 minutes without progress, or 12 hours in total. Set `METADATA_TIMEOUT_SECONDS`, `STALL_TIMEOUT_SECONDS` or `MAX_RUNTIME_SECONDS` on the container in `template.yaml` to change them.

## Good to know

- Peers can see the task's public IP address, and AWS forwards copyright complaints to the account owner. Download only what you have the right to.
- The task uploads to peers at 100 kB/s at most while downloading, and never seeds afterwards.
- The task accepts no inbound connections. Most torrents work, but one whose only seeders are also behind a firewall will stall.
- The API key is a shared secret. Anyone who has it can start downloads on your account.

## Troubleshooting

Follow the download logs with:

```bash
aws logs tail --follow "$(aws cloudformation describe-stacks --stack-name torrent-downloader \
  --query "Stacks[0].Outputs[?OutputKey=='WorkerLogGroup'].OutputValue" --output text)"
```

| Symptom | Cause |
|---|---|
| `{"message": "Forbidden"}` | The `x-api-key` header is missing or wrong |
| `CannotPullContainerError` | The image was not pushed. Run `./deploy.sh` again |
| `Could not start the Fargate task`, with a message about vCPUs | New accounts have a low limit. Ask for more under **Service Quotas > AWS Fargate > Fargate On-Demand vCPU resource count** |
| `No peers provided the torrent's metadata` | No seeders were reachable |

## Test

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r tests/requirements.txt
pytest tests
```

The tests need `ffmpeg`, and Python 3.13 or a version with a `libtorrent` wheel. They use a local seeder and a mocked AWS, so they never touch your account.

## Remove

```bash
sam delete --stack-name torrent-downloader
```

This keeps the S3 bucket and your files. Delete the bucket yourself when you no longer need them.
