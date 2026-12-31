import type { Download, Stream } from "./types";

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number) {
  let unit = 0;
  while (bytes >= 999.5 && unit < UNITS.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return `${unit > 1 && bytes < 99.95 ? bytes.toFixed(1) : Math.round(bytes)} ${UNITS[unit]}`;
}

export function formatDuration(seconds: number) {
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

export function formatAgo(timestamp: number, now = Date.now() / 1000) {
  const minutes = Math.floor((now - timestamp) / 60);
  if (minutes < 1) return "just now";
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (minutes < 60) return relative.format(-minutes, "minute");
  if (minutes < 24 * 60) return relative.format(-Math.floor(minutes / 60), "hour");
  return relative.format(-Math.floor(minutes / (24 * 60)), "day");
}

/** The torrent's name, or the best guess from its link before the name is known. */
export function displayName({ name, source }: Download) {
  if (name) return name;
  try {
    const url = new URL(source);
    if (url.protocol === "magnet:") {
      const hash = url.searchParams.get("xt")?.split(":").pop();
      return url.searchParams.get("dn") || (hash ? `Torrent ${hash.slice(0, 8)}` : "Torrent");
    }
    const file = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    return file.replace(/\.torrent$/i, "") || url.hostname;
  } catch {
    return "Torrent";
  }
}

/** One line on what a running download is doing now. */
export function describeProgress(download: Download) {
  const { status, total_bytes: total, download_rate: rate = 0, peers = 0 } = download;
  if (status === "QUEUED") return "Starting. This usually takes about a minute.";
  if (!total) return "Looking for peers that have this torrent.";
  if (status === "UPLOADING") {
    return `Saving to S3, ${formatBytes(download.uploaded_bytes ?? 0)} of ${formatBytes(total)}`;
  }
  const done = download.downloaded_bytes ?? 0;
  const amount = `${formatBytes(done)} of ${formatBytes(total)}`;
  const from = `${peers} ${peers === 1 ? "peer" : "peers"}`;
  if (rate < 1000) return `${amount}, waiting for data from ${from}`;
  return `${amount} at ${formatBytes(rate)}/s from ${from}, ${formatDuration((total - done) / rate)} left`;
}

/** What a running conversion is doing now. */
export function describeConversion({ status, progress_percent: percent }: Stream) {
  if (status === "CONVERTING") return `Converting, ${Math.floor(percent ?? 0)}%`;
  if (status === "UPLOADING") return `Saving, ${Math.floor(percent ?? 0)}%`;
  return "Starting conversion";
}

/** "Film/My.Film.mkv" becomes "My.Film". */
export function fileTitle(path: string) {
  return path.split("/").pop()!.replace(/\.[^.]+$/, "");
}
