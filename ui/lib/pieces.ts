export const PIECES = 200;

/**
 * The order in which a download's pieces fill in: `order[i]` is the turn of piece i.
 * Torrents arrive out of order, so it is shuffled, but always the same way for one id.
 * The API reports only a percentage, so this pictures the amount, not actual pieces.
 */
export function pieceOrder(id: string): number[] {
  let state = 0;
  for (const char of id) state = (Math.imul(state, 31) + char.charCodeAt(0)) >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const order = Array.from({ length: PIECES }, (_, i) => i);
  for (let i = PIECES - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}
