import { expect, test } from "vitest";
import {
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  segmentIndexAt,
  UnsupportedError,
} from "../src/m3u8.js";

const BASE = "https://site.example/api/streams/1/master.m3u8";

test("reads levels, tracks and thumbnails from a master playlist", () => {
  const text = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English, main",LANGUAGE="en",DEFAULT=YES,URI="audio0.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="French",LANGUAGE="fr",DEFAULT=NO,URI="subs.m3u8"
#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="c",NAME="CC",INSTREAM-ID="CC1"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,AVERAGE-BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="a",SUBTITLES="s"
video0.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000
https://cdn.example/low.m3u8
#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=10000,RESOLUTION=240x136,CODECS="jpeg",URI="thumbs.m3u8"
`;
  expect(isMasterPlaylist(text)).toBe(true);
  const { levels, tracks, thumbnails } = parseMasterPlaylist(text, BASE);
  expect(levels).toEqual([
    {
      url: "https://site.example/api/streams/1/video0.m3u8",
      bitrate: 4_000_000,
      width: 1920,
      height: 1080,
      codecs: ["avc1.640028", "mp4a.40.2"],
      audioGroup: "a",
      subtitleGroup: "s",
    },
    expect.objectContaining({ url: "https://cdn.example/low.m3u8", bitrate: 900_000, codecs: [] }),
  ]);
  expect(tracks.map(({ type, name, isDefault }) => [type, name, isDefault])).toEqual([
    ["AUDIO", "English, main", true],
    ["SUBTITLES", "French", false],
  ]);
  expect(thumbnails).toBe("https://site.example/api/streams/1/thumbs.m3u8");
});

test("reads byte ranges and fills in variables", () => {
  const { segments, duration } = parseMediaPlaylist(
    `#EXTM3U
#EXT-X-DEFINE:NAME="file0",VALUE="https://s3.example/v.mp4?a=1&b=2,3"
#EXT-X-MAP:URI="{$file0}",BYTERANGE="100@0"
#EXTINF:4.000,
#EXT-X-BYTERANGE:50@100
{$file0}
#EXTINF:3.5,title
#EXT-X-BYTERANGE:60
{$file0}
#EXT-X-ENDLIST`,
    BASE,
  );
  const url = "https://s3.example/v.mp4?a=1&b=2,3";
  const init = { url, range: { offset: 0, length: 100 } };
  expect(segments).toEqual([
    { url, start: 0, duration: 4, range: { offset: 100, length: 50 }, init, tiles: undefined },
    { url, start: 4, duration: 3.5, range: { offset: 150, length: 60 }, init, tiles: undefined },
  ]);
  expect(duration).toBe(7.5);
});

test("reads thumbnail sheets", () => {
  const { segments } = parseMediaPlaylist(
    "#EXTM3U\n#EXTINF:200,\n#EXT-X-TILES:RESOLUTION=240x136,LAYOUT=10x5,DURATION=4\na.jpg\n#EXT-X-ENDLIST",
    BASE,
  );
  expect(segments[0].tiles).toEqual({ width: 240, height: 136, columns: 10, rows: 5, interval: 4 });
});

test("refuses what it cannot play", () => {
  expect(() => parseMediaPlaylist("<html>", BASE)).toThrow("not an HLS playlist");
  expect(() => parseMediaPlaylist("#EXTM3U\n#EXTINF:4,\na.mp4", BASE)).toThrow(UnsupportedError);
  const encrypted = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-ENDLIST';
  expect(() => parseMediaPlaylist(encrypted, BASE)).toThrow(UnsupportedError);
});

test("finds the segment at a time", () => {
  const segments = [0, 4, 8].map((start) => ({ url: "", start, duration: 4 }));
  expect([-1, 0, 3.9, 4, 9, 99].map((time) => segmentIndexAt(segments, time))).toEqual([0, 0, 0, 1, 2, 2]);
});
