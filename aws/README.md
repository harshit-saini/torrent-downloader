# Torrent downloader on AWS

Send a magnet link or a `.torrent` link to an API. A Fargate task downloads it and puts the files in S3. The API then gives you temporary download links.

For a web page on top of this API, see [`../ui`](../ui).

```mermaid
flowchart LR
    You -->|x-api-key| APIGW[API Gateway] --> API[Lambda: API]
    API -->|create job| DB[(DynamoDB)]
    API -->|RunTask| W[Fargate task]
    W -->|progress| DB
    W -->|files| S3[(S3)]
    W -.->|task stopped| EB[EventBridge] --> C[Lambda: clean-up]
    C -->|mark failed| DB
    You -->|temporary links| S3
```

Each download gets its own Fargate task, which exits when it finishes. A torrent can take hours and Lambda stops after 15 minutes, so Lambda only starts and tracks the work.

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
| `FileRetentionDays` | 0 | Delete files from S3 after this many days. 0 keeps them. |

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
  "files": [{"path": "ubuntu-24.04-desktop-amd64.iso", "size": 6114656256, "url": "https://..."}]
}
```

| Request | Purpose |
|---|---|
| `POST /downloads` | Start a download |
| `GET /downloads` | List the 100 newest downloads |
| `GET /downloads/{id}` | Status, progress and links |
| `POST /downloads/{id}/cancel` | Stop a running download |

`status` is one of `QUEUED`, `DOWNLOADING`, `UPLOADING`, `COMPLETED`, `FAILED` or `CANCELLED`. A failed job has an `error` field.

Links last up to an hour. Request the job again for new ones. A torrent with more than 500 files returns a `next_token`; pass it as `?next_token=...` (URL-encoded) for the next page.

To copy a whole torrent, use `aws s3 sync <s3_uri> .`

## Cost

Approximate `us-east-1` prices. Almost nothing is charged while no download is running.

| Item | Price |
|---|---|
| Fargate task (1 vCPU, 2 GB, public IP) | $0.05 per hour while downloading |
| S3 storage | $0.023 per GB per month |
| **Downloading from S3 to your computer** | **$0.09 per GB after the first 100 GB each month** |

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
| `No peers provided the torrent's metadata` | No seeders were reachable |

## Test

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r tests/requirements.txt
pytest tests
```

The tests need Python 3.13 or a version with a `libtorrent` wheel. They use a local seeder and a mocked AWS, so they never touch your account.

## Remove

```bash
sam delete --stack-name torrent-downloader
```

This keeps the S3 bucket and your files. Delete the bucket yourself when you no longer need them.
