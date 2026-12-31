# HLS player

A video player for HLS streams (`.m3u8`), written from scratch with no dependencies. It has its own streaming engine and controls, and works on any website. A React component is included.

[`../ui`](../ui) uses it to play the videos that [`../aws`](../aws) converts.

## Use with React

```tsx
import { HlsPlayer } from "hls-player/react";
import "hls-player/styles.css";

<HlsPlayer src="https://example.com/film/master.m3u8" title="My film" />
```

It works with React 18 and later, including the Next.js App Router. Changing `src` loads the new video.

## Use without React

```html
<link rel="stylesheet" href="/hls-player/src/styles.css" />
<div id="player"></div>

<script type="module">
  import { Player } from "/hls-player/dist/index.js";

  const player = new Player(document.getElementById("player"), {
    src: "https://example.com/film/master.m3u8",
    title: "My film",
  });
</script>
```

Call `player.destroy()` when you remove it from the page.

## Install in another project

The package is not on npm. Build a file from this folder and install that:

```bash
npm install && npm pack                              # here
npm install /path/to/hls-player/hls-player-1.0.0.tgz   # in your project
```

If the video is on another domain, that server must allow requests from your site (CORS), including the `Range` header.

## Features

- Picks the quality from the connection speed and player size, or lets the viewer choose. Neither interrupts playback.
- Audio tracks, and captions in four sizes
- Timeline with preview pictures and a view of what has loaded
- Speed from 0.5x to 2x, loop, picture in picture, fullscreen
- Remembers the volume, the speed, the caption choice, and where each video was left
- Keyboard shortcuts (press `?` for the list), and double tap to skip on touch screens
- Controls on the lock screen and media keys
- Continues after a short connection loss, and after signed links expire
- A panel with resolution, bitrate, buffer and dropped frames

## Options

The same names are props of the React component, which also takes `className` and `style`.

| Option | Meaning |
|---|---|
| `src` | Address of the stream's master playlist. Required. |
| `title` | Shown at the top and on the lock screen |
| `poster` | Picture to show before playback |
| `autoplay` | Start by itself. Browsers may block this until the visitor has used the page. |
| `loop` | Start again at the end |
| `startTime` | Where to start, in seconds. Overrides the remembered position. |
| `storageKey` | A name for this video. The player then remembers where the viewer stopped. |
| `hotkeys` | `"focus"` (default) handles keys while the player has the focus. `"page"` handles them anywhere on the page. |
| `onReady(player)` | Gives you the `Player` object |
| `onEnded()`, `onError(error)` | Called at the end, and when playback fails |

A `Player` has `play()`, `pause()`, `togglePlay()`, `seek(seconds)`, `skip(seconds)`, `setSpeed(speed)`, `toggleMute()`, `toggleCaptions()` and `destroy()`. Its `video` property is the page's `<video>` element.

## Colours and font

Set these on any element around the player:

```css
.my-page {
  --hlsp-accent: #f4b632;
  --hlsp-surface: rgb(16 22 24 / 0.94); /* menus */
  --hlsp-radius: 6px;
  --hlsp-font: inherit;
}
```

## What it plays

The engine plays recorded, unencrypted streams made of fragmented MP4 files, which is what `../aws` makes. The master playlist must list `CODECS`.

It hands other streams (live, encrypted, or MPEG-TS) to the browser's own HLS support. It does the same in browsers without Media Source Extensions, such as Safari on iPhones. The controls stay the same, but the quality is then automatic. A browser that cannot play the stream either shows an error.

## Develop

```bash
npm install
npm test
npm run build
```

| File | Purpose |
|---|---|
| `player.ts` | Controls, shortcuts and public API |
| `engine.ts` | Decides what to load, and at which quality |
| `loader.ts`, `buffer.ts` | Download segments and pass them to the browser |
| `m3u8.ts`, `vtt.ts` | Read playlists and thumbnail or caption files |
| `bandwidth.ts`, `network.ts` | Speed estimate, retries |
