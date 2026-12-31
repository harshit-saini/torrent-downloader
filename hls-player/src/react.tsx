"use client";

import { type CSSProperties, useEffect, useRef } from "react";
import { Player, type PlayerOptions } from "./player.js";

export type HlsPlayerProps = PlayerOptions & { className?: string; style?: CSSProperties };

/**
 * The player as a React component. Changing `src` loads the new video, and the other
 * options are read at that moment. `onReady` receives the Player, to control it from code.
 */
export function HlsPlayer({ className, style, ...options }: HlsPlayerProps) {
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  useEffect(() => {
    const player = new Player(container.current!, {
      ...latest.current,
      onReady: (ready) => latest.current.onReady?.(ready),
      onEnded: () => latest.current.onEnded?.(),
      onError: (error) => latest.current.onError?.(error),
    });
    return () => player.destroy();
  }, [options.src]);
  return <div ref={container} className={className} style={style} />;
}
