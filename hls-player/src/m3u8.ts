/** Parses HLS playlists (RFC 8216) into plain objects. */

export type ByteRange = { offset: number; length: number };

export type Resource = { url: string; range?: ByteRange };

export type Tiles = {
  width: number;
  height: number;
  columns: number;
  rows: number;
  /** Seconds that each thumbnail stands for. */
  interval: number;
};

export type Segment = Resource & {
  start: number;
  duration: number;
  init?: Resource;
  tiles?: Tiles;
};

export type MediaPlaylist = { segments: Segment[]; duration: number };

export type Level = {
  url: string;
  /** Average bits per second, or the peak if the stream does not give an average. */
  bitrate: number;
  width?: number;
  height?: number;
  codecs: string[];
  audioGroup?: string;
  subtitleGroup?: string;
};

export type Track = {
  type: "AUDIO" | "SUBTITLES";
  group: string;
  name: string;
  language?: string;
  isDefault: boolean;
  /** Missing when the audio is part of the video files. */
  url?: string;
};

export type MasterPlaylist = { levels: Level[]; tracks: Track[]; thumbnails?: string };

/** The stream is valid, but uses something this player does not implement. */
export class UnsupportedError extends Error {}

export function parseAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [, name, value] of text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^",]*)/g)) {
    attributes[name] = value.replace(/^"|"$/g, "");
  }
  return attributes;
}

/** Splits a playlist into lines and fills in EXT-X-DEFINE variables. */
function readLines(text: string): string[] {
  if (!text.startsWith("#EXTM3U")) throw new Error("This is not an HLS playlist");
  const variables: Record<string, string> = {};
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/\{\$([\w-]+)\}/g, (match, name) => variables[name] ?? match);
    if (line.startsWith("#EXT-X-DEFINE:")) {
      const { NAME, VALUE } = parseAttributes(line);
      if (NAME && VALUE !== undefined) variables[NAME] = VALUE;
    } else if (line) {
      lines.push(line);
    }
  }
  return lines;
}

const valueOf = (line: string) => line.slice(line.indexOf(":") + 1);

function parseSize(text = ""): [number, number] {
  const [a, b] = text.split("x").map(Number);
  return [a || 0, b || 0];
}

export function isMasterPlaylist(text: string) {
  return text.includes("#EXT-X-STREAM-INF:");
}

export function parseMasterPlaylist(text: string, baseUrl: string): MasterPlaylist {
  const resolve = (uri: string) => new URL(uri, baseUrl).href;
  const master: MasterPlaylist = { levels: [], tracks: [] };
  let pending: Record<string, string> | null = null;

  for (const line of readLines(text)) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = parseAttributes(line);
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const media = parseAttributes(line);
      if (media.TYPE !== "AUDIO" && media.TYPE !== "SUBTITLES") continue;
      master.tracks.push({
        type: media.TYPE,
        group: media["GROUP-ID"],
        name: media.NAME,
        language: media.LANGUAGE,
        isDefault: media.DEFAULT === "YES",
        url: media.URI ? resolve(media.URI) : undefined,
      });
    } else if (line.startsWith("#EXT-X-IMAGE-STREAM-INF:")) {
      const { URI } = parseAttributes(line);
      if (URI) master.thumbnails ??= resolve(URI);
    } else if (!line.startsWith("#") && pending) {
      const [width, height] = parseSize(pending.RESOLUTION);
      master.levels.push({
        url: resolve(line),
        bitrate: Number(pending["AVERAGE-BANDWIDTH"] ?? pending.BANDWIDTH) || 0,
        width: width || undefined,
        height: height || undefined,
        codecs: (pending.CODECS ?? "").split(",").map((c) => c.trim()).filter(Boolean),
        audioGroup: pending.AUDIO,
        subtitleGroup: pending.SUBTITLES,
      });
      pending = null;
    }
  }
  return master;
}

export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist {
  const resolve = (uri: string) => new URL(uri, baseUrl).href;
  const segments: Segment[] = [];
  let start = 0;
  let duration = 0;
  let range: string | undefined;
  let rangeEnd = 0;
  let init: Resource | undefined;
  let tiles: Tiles | undefined;
  let ended = false;

  /** A range without an offset continues where the previous one stopped. */
  const parseRange = (value: string, previousEnd: number): ByteRange => {
    const [length, offset] = value.split("@").map(Number);
    return { length, offset: offset ?? previousEnd };
  };

  for (const line of readLines(text)) {
    if (line.startsWith("#EXTINF:")) {
      duration = parseFloat(valueOf(line)) || 0;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      range = valueOf(line);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const { URI, BYTERANGE } = parseAttributes(line);
      init = { url: resolve(URI), range: BYTERANGE ? parseRange(BYTERANGE, 0) : undefined };
    } else if (line.startsWith("#EXT-X-TILES:")) {
      const attributes = parseAttributes(line);
      const [width, height] = parseSize(attributes.RESOLUTION);
      const [columns, rows] = parseSize(attributes.LAYOUT);
      tiles = { width, height, columns, rows, interval: Number(attributes.DURATION) };
    } else if (line.startsWith("#EXT-X-KEY:")) {
      if (parseAttributes(line).METHOD !== "NONE") {
        throw new UnsupportedError("Encrypted streams are not supported");
      }
    } else if (line === "#EXT-X-ENDLIST") {
      ended = true;
    } else if (!line.startsWith("#")) {
      const segment: Segment = { url: resolve(line), start, duration, init, tiles };
      if (range) {
        segment.range = parseRange(range, rangeEnd);
        rangeEnd = segment.range.offset + segment.range.length;
      }
      segments.push(segment);
      start += duration;
      range = undefined;
    }
  }
  if (!ended) throw new UnsupportedError("Live streams are not supported");
  return { segments, duration: start };
}

/** The segment that contains a time, or the closest one. */
export function segmentIndexAt(segments: Segment[], time: number): number {
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (segments[middle].start <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}
