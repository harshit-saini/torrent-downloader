# Torrent downloader UI

A web page for the API in [`../aws`](../aws): start a download, follow its progress, save the finished files, and convert videos to watch them in the browser. The videos play in [`../hls-player`](../hls-player).

It is a Next.js app. Your AWS API key stays on the server, and a password protects the page, because anyone who can open it can start downloads on your AWS account.

## Deploy to Vercel

Deploy [`../aws`](../aws) first. Its script prints the API's URL and the command that shows the key.

1. In Vercel, choose **Add New > Project** and import this repository.
2. Set **Root Directory** to `ui`. Vercel detects Next.js by itself. Keep **Include source files outside of the Root Directory in the Build Step** on, because the player is in the folder next to this one.
3. Add these environment variables, then deploy.

| Variable | Value |
|---|---|
| `API_URL` | The API's URL, ending in `/v1` |
| `API_KEY` | The API's key |
| `APP_PASSWORD` | The password you will sign in with, at least 12 characters. Make one with `openssl rand -base64 24` |

If a variable is missing, the sign-in page says which one. Redeploy after changing a variable. Changing `APP_PASSWORD` signs everyone out.

## Run locally

```bash
cp .env.example .env.local   # then fill it in
npm install
npm run dev
```

`npm test` runs the tests.

## Watch a video

Open the files of a finished download and choose **Convert to watch**. When the conversion is done, the button becomes **Watch**. You can close the page in the meantime.

The conversion runs on AWS and costs about $0.20 per hour. See [`../aws`](../aws#convert-a-video-to-hls) for what it makes.

## Good to know

- Progress updates every 5 seconds while the tab is visible. The download itself reports about every 10 seconds.
- Downloads keep running on AWS when you close the page.
- Files and videos go straight from S3 to your browser, so they do not use Vercel bandwidth. AWS charges about $0.09 per GB after the first 100 GB each month.
- The squares show how much has arrived. The API reports only a percentage, so which squares fill in first is illustrative.
