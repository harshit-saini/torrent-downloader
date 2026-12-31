import { expect, test } from "vitest";
import {
  describeConversion,
  describeProgress,
  displayName,
  fileTitle,
  formatAgo,
  formatBytes,
  formatDuration,
} from "@/lib/format";
import { PIECES, pieceOrder } from "@/lib/pieces";
import type { Download } from "@/lib/types";

const download = (fields: Partial<Download>): Download => ({
  id: "a",
  status: "DOWNLOADING",
  source: "magnet:?xt=urn:btih:ABCDEF0123456789",
  created_at: 0,
  updated_at: 0,
  ...fields,
});

test("formats sizes, durations and times", () => {
  expect([0, 999, 1000, 999_999, 1_500_000, 123_400_000, 6_114_656_256].map(formatBytes)).toEqual([
    "0 B", "999 B", "1 KB", "1.0 MB", "1.5 MB", "123 MB", "6.1 GB",
  ]);
  expect([5, 600, 3600, 5000, 400_000].map(formatDuration)).toEqual([
    "1 min", "10 min", "1 h", "1 h 24 min", "5 days",
  ]);
  expect([990, 700, -10_000, -100_000].map((t) => formatAgo(t, 1000))).toEqual([
    "just now", "5 minutes ago", "3 hours ago", "yesterday",
  ]);
});

test("names a download before its real name is known", () => {
  expect(displayName(download({ name: "Real" }))).toBe("Real");
  expect(displayName(download({ source: "magnet:?xt=urn:btih:AB&dn=My+File" }))).toBe("My File");
  expect(displayName(download({}))).toBe("Torrent ABCDEF01");
  expect(displayName(download({ source: "https://x.org/a/My%20File.torrent" }))).toBe("My File");
  expect(displayName(download({ source: "https://x.org/%E0%A4%A" }))).toBe("Torrent");
});

test("describes each stage", () => {
  expect(describeProgress(download({ status: "QUEUED" }))).toContain("Starting");
  expect(describeProgress(download({}))).toContain("Looking for peers");
  const running = { total_bytes: 2e9, downloaded_bytes: 5e8, peers: 1 };
  expect(describeProgress(download({ ...running, download_rate: 5e6 }))).toBe(
    "500 MB of 2.0 GB at 5.0 MB/s from 1 peer, 5 min left",
  );
  expect(describeProgress(download({ ...running, download_rate: 0 }))).toContain("waiting for data");
  expect(describeProgress(download({ ...running, status: "UPLOADING", uploaded_bytes: 1e9 }))).toBe(
    "Saving to S3, 1.0 GB of 2.0 GB",
  );
});

test("describes a conversion and names a video", () => {
  const stream = { id: "s", download_id: "a", path: "F/a.mkv" };
  expect(describeConversion({ ...stream, status: "QUEUED" })).toBe("Starting conversion");
  expect(describeConversion({ ...stream, status: "CONVERTING", progress_percent: 41.7 })).toBe("Converting, 41%");
  expect(describeConversion({ ...stream, status: "UPLOADING" })).toBe("Saving, 0%");
  expect(fileTitle("Film/My.Film.2024.mkv")).toBe("My.Film.2024");
});

test("pieces fill in a shuffled order that is stable for each download", () => {
  const order = pieceOrder("some-id");
  expect([...order].sort((a, b) => a - b)).toEqual(Array.from({ length: PIECES }, (_, i) => i));
  expect(order).toEqual(pieceOrder("some-id"));
  expect(order).not.toEqual(pieceOrder("other-id"));
  expect(order).not.toEqual([...order].sort((a, b) => a - b));
});
