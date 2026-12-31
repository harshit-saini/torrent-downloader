import { afterEach, expect, test, vi } from "vitest";
import { Bandwidth, chooseLevel } from "../src/bandwidth.js";
import { rangeAt } from "../src/buffer.js";
import { formatTime, levelName, trackName } from "../src/format.js";
import { fetchBytes, HttpError } from "../src/network.js";
import { loadPosition, savePosition } from "../src/storage.js";
import { parseVtt } from "../src/vtt.js";

afterEach(() => vi.unstubAllGlobals());

const level = (bitrate: number, height: number) => ({ url: "", bitrate, height, codecs: [] });
const LEVELS = [level(1e6, 480), level(3e6, 720), level(6e6, 1080)];

test("chooses the level that bandwidth and display size allow", () => {
  expect([0, 2e6, 4.1e6, 9e6].map((bps) => chooseLevel(LEVELS, bps))).toEqual([0, 0, 1, 2]);
  expect(chooseLevel(LEVELS, 9e6, 400)).toBe(0);
  expect(chooseLevel(LEVELS, 9e6, 500)).toBe(1);
});

test("bandwidth falls fast and rises slowly", () => {
  const bandwidth = new Bandwidth(5e6);
  expect(bandwidth.bps).toBe(5e6);
  bandwidth.add(1000, 1);
  expect(bandwidth.bps).toBe(5e6);
  for (let i = 0; i < 10; i++) bandwidth.add(1e6, 1);
  expect(bandwidth.bps).toBeCloseTo(8e6);
  bandwidth.add(1e6, 10);
  expect(bandwidth.bps).toBeLessThan(5e6);
  bandwidth.add(4e6, 1);
  expect(bandwidth.bps).toBeGreaterThan(8e6);
  expect(bandwidth.bps).toBeLessThan(16e6);
  // Fast downloads take little time, and must still count.
  for (let i = 0; i < 5; i++) bandwidth.add(4e5, 0.03);
  expect(bandwidth.bps).toBeGreaterThan(30e6);
});

test("joins buffered ranges across tiny gaps", () => {
  const list = [[0.08, 4], [4.05, 8], [20, 24]];
  const ranges = { length: 3, start: (i: number) => list[i][0], end: (i: number) => list[i][1] };
  expect(rangeAt(ranges, 0)).toEqual([0.08, 8]);
  expect(rangeAt(ranges, 6)).toEqual([4.05, 8]);
  expect(rangeAt(ranges, 12)).toBeNull();
  expect(rangeAt(ranges, 22)).toEqual([20, 24]);
});

test("reads subtitles", () => {
  const text =
    "\uFEFFWEBVTT\r\n\r\nNOTE hello\r\n\r\n1\r\n00:01.000 --> 00:03.500 line:80%\r\nOne <i>two</i>\r\nthree\r\n\r\n" +
    "01:00:00.000 --> 01:00:01.000\r\nLater\r\n\r\n00:05.000 --> 00:04.000\r\nBackwards\r\n";
  expect(parseVtt(text)).toEqual([
    { start: 1, end: 3.5, text: "One <i>two</i>\nthree" },
    { start: 3600, end: 3601, text: "Later" },
  ]);
  const shifted = "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:01.000 --> 00:02.000\nHi";
  expect(parseVtt(shifted)[0]).toMatchObject({ start: 11, end: 12 });
});

test("formats times and names", () => {
  expect([0, 59.9, 61, 3725, NaN].map(formatTime)).toEqual(["0:00", "0:59", "1:01", "1:02:05", "0:00"]);
  const name = (width: number, height: number) => levelName({ ...level(1.5e6, height), width });
  expect([name(1920, 800), name(854, 358), name(608, 1080), name(320, 240)]).toEqual([
    "1080p", "480p", "1080p", "240p",
  ]);
  expect(levelName({ url: "", bitrate: 1.5e6, codecs: [] })).toBe("1.5 Mbps");
  expect([trackName("eng", "eng"), trackName("de"), trackName("Director"), trackName("fr", "eng")]).toEqual([
    "English", "German", "Director", "fr",
  ]);
});

test("remembers a position only in the middle of a video", () => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  savePosition("a", 500.7, 1000);
  expect(loadPosition("a")).toBe(500);
  savePosition("a", 990, 1000);
  expect(loadPosition("a")).toBe(0);
  vi.stubGlobal("localStorage", undefined);
  expect(loadPosition("a")).toBe(0);
});

test("requests a byte range and does not repeat a refused request", async () => {
  const fetch = vi.fn(async () => new Response(new Uint8Array(10), { status: 206 }));
  vi.stubGlobal("fetch", fetch);
  const { signal } = new AbortController();
  const resource = { url: "https://x/v.mp4", range: { offset: 5, length: 10 } };
  expect((await fetchBytes(resource, signal)).length).toBe(10);
  expect(fetch).toHaveBeenCalledWith("https://x/v.mp4", expect.objectContaining({ headers: { Range: "bytes=5-14" } }));

  const refused = vi.fn(async () => new Response("", { status: 403 }));
  vi.stubGlobal("fetch", refused);
  await expect(fetchBytes(resource, signal)).rejects.toThrow(HttpError);
  expect(refused).toHaveBeenCalledTimes(1);
});
