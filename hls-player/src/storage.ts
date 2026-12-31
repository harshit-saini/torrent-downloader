/** Remembers settings between videos, and how far each video was watched. */

export type Preferences = {
  volume: number;
  muted: boolean;
  speed: number;
  captions: string | null;
  captionSize: number;
  bandwidth?: number;
};

const DEFAULTS: Preferences = { volume: 1, muted: false, speed: 1, captions: null, captionSize: 1 };
const PREFERENCES = "hlsp:preferences";
const position = (key: string) => `hlsp:position:${key}`;

// Storage can be full or blocked. Playing a video must not depend on it.
function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function loadPreferences(): Preferences {
  return { ...DEFAULTS, ...(read(PREFERENCES) as Partial<Preferences> | null) };
}

export function savePreferences(changes: Partial<Preferences>) {
  write(PREFERENCES, { ...loadPreferences(), ...changes });
}

export function loadPosition(key: string) {
  const time = read(position(key));
  return typeof time === "number" ? time : 0;
}

/** Forgets the position near the start and the end, so a finished video starts over. */
export function savePosition(key: string, time: number, duration: number) {
  const worthKeeping = time > 10 && time < duration - Math.max(15, duration * 0.03);
  write(position(key), worthKeeping ? Math.floor(time) : null);
}
