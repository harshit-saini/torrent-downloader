/** Turns SourceBuffer's event-based interface into promises. */
export class Buffer {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private source: SourceBuffer,
    private mimeType: string,
  ) {}

  /** One operation at a time: SourceBuffer throws when it is still busy. */
  private run(action: () => void): Promise<void> {
    const result = this.queue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          const done = () => {
            this.source.removeEventListener("updateend", done);
            this.source.removeEventListener("error", failed);
            resolve();
          };
          const failed = () => {
            this.source.removeEventListener("updateend", done);
            this.source.removeEventListener("error", failed);
            reject(new Error("The browser could not decode this video"));
          };
          this.source.addEventListener("updateend", done);
          this.source.addEventListener("error", failed);
          try {
            action();
            if (!this.source.updating) done();
          } catch (error) {
            this.source.removeEventListener("updateend", done);
            this.source.removeEventListener("error", failed);
            reject(error);
          }
        }),
    );
    this.queue = result.catch(() => {});
    return result;
  }

  append(data: Uint8Array<ArrayBuffer>) {
    return this.run(() => this.source.appendBuffer(data));
  }

  remove(from: number, to: number) {
    return this.run(() => {
      if (to > from) this.source.remove(Math.max(0, from), to);
    });
  }

  changeType(mimeType: string) {
    return this.run(() => {
      if (mimeType === this.mimeType) return;
      this.source.changeType(mimeType);
      this.mimeType = mimeType;
    });
  }

  get busy() {
    return this.source.updating;
  }

  /** End of the unbroken stretch of video around a time, or the time itself if there is none. */
  endAt(time: number) {
    const range = rangeAt(this.source.buffered, time);
    return range ? range[1] : time;
  }

  has(time: number) {
    return rangeAt(this.source.buffered, time) !== null;
  }
}

/** The buffered range around a time. Joins ranges with gaps too small to see. */
export function rangeAt(ranges: TimeRanges, time: number, gap = 0.1): [number, number] | null {
  for (let i = 0; i < ranges.length; i++) {
    if (time < ranges.start(i) - gap) return null;
    if (time > ranges.end(i) + 0.01) continue;
    const start = ranges.start(i);
    let end = ranges.end(i);
    while (i + 1 < ranges.length && ranges.start(i + 1) - end <= gap) end = ranges.end(++i);
    return [start, end];
  }
  return null;
}
