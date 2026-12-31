"use client";

import { HlsPlayer } from "hls-player/react";
import "hls-player/styles.css";

export function WatchPlayer({ id, title }: { id: string; title: string }) {
  return (
    <HlsPlayer
      className="watch-player"
      src={`/api/streams/${id}/master.m3u8`}
      title={title}
      storageKey={id}
      hotkeys="page"
      autoplay
    />
  );
}
