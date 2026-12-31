import { useState } from "react";
import { message } from "@/lib/client";
import { displayName, formatAgo, formatBytes } from "@/lib/format";
import type { Download } from "@/lib/types";
import { FileList, type StreamActions } from "./file-list";

type Props = {
  download: Download;
  /** True for a download that finished while the page was open. */
  openInitially: boolean;
  onRetry: (source: string) => Promise<void>;
} & StreamActions;

export function FinishedDownload({ download, openInitially, onRetry, ...streamActions }: Props) {
  const completed = download.status === "COMPLETED";
  const [open, setOpen] = useState(openInitially && completed);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState("");
  const name = displayName(download);
  const ago = formatAgo(download.completed_at ?? download.updated_at);

  async function retry() {
    setRetrying(true);
    setError("");
    try {
      await onRetry(download.source);
    } catch (e) {
      setError(message(e));
    }
    setRetrying(false);
  }

  return (
    <li className="finished">
      <div className="finished-row">
        <div>
          <h3 className="torrent-name">{name}</h3>
          {completed && (
            <p>
              {formatBytes(download.total_bytes ?? 0)}, finished {ago}
            </p>
          )}
          {download.status === "CANCELLED" && <p>Cancelled {ago}</p>}
          {download.status === "FAILED" && (
            <p className="error">
              Failed {ago}. {download.error}
            </p>
          )}
        </div>
        {completed ? (
          <button
            className="quiet-button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} files of ${name}`}
          >
            {open ? "Hide files" : "Show files"}
          </button>
        ) : (
          <button
            className="quiet-button"
            onClick={retry}
            disabled={retrying}
            aria-label={`Try ${name} again`}
          >
            {retrying ? "Starting" : "Try again"}
          </button>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {open && <FileList download={download} {...streamActions} />}
    </li>
  );
}
