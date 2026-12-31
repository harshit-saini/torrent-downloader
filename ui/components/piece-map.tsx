import { useMemo } from "react";
import { PIECES, pieceOrder } from "@/lib/pieces";
import type { Download } from "@/lib/types";

/** Progress drawn as torrent pieces: scattered while downloading, in order while saving. */
export function PieceMap({ download, label }: { download: Download; label: string }) {
  const order = useMemo(() => pieceOrder(download.id), [download.id]);
  const percent = download.progress_percent ?? 0;
  const filled = Math.floor((percent / 100) * PIECES);
  const saving = download.status === "UPLOADING";
  const searching = download.status === "DOWNLOADING" && !download.total_bytes;

  const pieceClass = (index: number) => {
    if (saving) return index < filled ? "piece saved" : "piece arrived";
    return order[index] < filled ? "piece arrived" : "piece";
  };

  return (
    <div
      className={searching ? "piece-map searching" : "piece-map"}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={download.total_bytes ? percent : undefined}
    >
      {order.map((_, index) => (
        <span key={index} className={pieceClass(index)} />
      ))}
    </div>
  );
}
