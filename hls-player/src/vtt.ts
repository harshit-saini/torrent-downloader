/** Parses WebVTT subtitles. */

export type Cue = { start: number; end: number; text: string };

function parseTime(text: string): number {
  const parts = text.trim().split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function parseVtt(text: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  let offset = 0;

  for (const block of blocks) {
    const lines = block.split("\n");
    const map = lines.find((line) => line.startsWith("X-TIMESTAMP-MAP="));
    if (map) {
      // Links subtitle time to the 90 kHz clock of the video.
      const local = map.match(/LOCAL:([\d:.]+)/)?.[1];
      const ticks = map.match(/MPEGTS:(\d+)/)?.[1];
      if (local && ticks) offset = Number(ticks) / 90_000 - parseTime(local);
    }
    const timing = lines.findIndex((line) => line.includes("-->"));
    if (timing < 0) continue;
    const [from, rest] = lines[timing].split("-->");
    const start = parseTime(from) + offset;
    const end = parseTime(rest.trim().split(/\s+/)[0]) + offset;
    const content = lines.slice(timing + 1).join("\n").trim();
    if (content && end > start) cues.push({ start, end, text: content });
  }
  return cues;
}
