import type { Level } from "./m3u8.js";

const DEFAULT_BPS = 3_000_000;
/** Samples smaller than this mostly measure latency. */
const MIN_SAMPLE_BYTES = 16_000;
/** Share of the measured bandwidth to spend, leaving room for it to drop. */
const SAFETY = 0.75;

/**
 * Estimates bandwidth from finished downloads. It keeps a fast and a slow moving average
 * and trusts the lower one, so it reacts at once to a drop but only slowly to a peak.
 */
export class Bandwidth {
  private fast = { total: 0, weight: 0, halfLife: 1 };
  private slow = { total: 0, weight: 0, halfLife: 4 };

  constructor(private initial = DEFAULT_BPS) {}

  /**
   * Weighs downloads by size: small ones are mostly waiting. Weighing by time instead would
   * all but ignore fast downloads, and the quality would never recover from a slow patch.
   */
  add(bytes: number, seconds: number, weight = Math.sqrt(bytes / 1e6)) {
    if (bytes < MIN_SAMPLE_BYTES) return;
    const bps = (bytes * 8) / Math.max(seconds, 0.02);
    for (const average of [this.fast, this.slow]) {
      const keep = 0.5 ** (weight / average.halfLife);
      average.total = average.total * keep + bps * (1 - keep);
      average.weight = average.weight * keep + (1 - keep);
    }
  }

  get bps() {
    if (!this.fast.weight) return this.initial;
    const value = (average: { total: number; weight: number }) => average.total / average.weight;
    return Math.min(value(this.fast), value(this.slow));
  }
}

/** The best level that the bandwidth and the player's size allow. Levels go from low to high. */
export function chooseLevel(levels: Level[], bps: number, displayHeight = Infinity): number {
  let choice = 0;
  for (let i = 1; i < levels.length; i++) {
    // Going one step above the display size is useful, any further is waste.
    const previousHeight = levels[i - 1].height ?? 0;
    if (levels[i].bitrate <= bps * SAFETY && previousHeight < displayHeight) choice = i;
  }
  return choice;
}
