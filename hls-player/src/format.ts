import type { Level } from "./m3u8.js";

export function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

export function formatBitrate(bps: number) {
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1000)} kbps`;
}

/** "1080p", also for wide films such as 1920x800. */
export function levelName({ width = 0, height = 0, bitrate }: Level) {
  if (!height) return formatBitrate(bitrate);
  const nominal = Math.max(height, Math.round((width * 9) / 16));
  const standard = [2160, 1440, 1080, 720, 480, 360, 240].find((h) => Math.abs(h - nominal) < h * 0.03);
  return `${standard ?? nominal}p`;
}

/** Turns a bare language code into its name: "eng" becomes "English". */
export function trackName(name: string, language?: string) {
  const code = language || name;
  const isCode = /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(name) && name.toLowerCase() === code.toLowerCase();
  if (!isCode) return name;
  try {
    const [locale] = Intl.getCanonicalLocales(code);
    return new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? name;
  } catch {
    return name;
  }
}
