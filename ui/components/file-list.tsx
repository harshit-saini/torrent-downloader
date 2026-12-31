import { useCallback, useEffect, useRef, useState } from "react";
import { message, request } from "@/lib/client";
import { formatBytes } from "@/lib/format";
import type { Download, DownloadDetail, DownloadFile } from "@/lib/types";
import { usePolling } from "@/lib/use-polling";
import { StreamAction } from "./stream-action";

// The links last an hour, so replace them before they expire.
const LINK_LIFETIME_MS = 50 * 60 * 1000;

export type StreamActions = {
  onConvert: (downloadId: string, path: string) => Promise<void>;
  onCancelStream: (id: string) => Promise<void>;
};

export function FileList({ download, onConvert, onCancelStream }: { download: Download } & StreamActions) {
  const [files, setFiles] = useState<DownloadFile[] | null>(null);
  const [location, setLocation] = useState("");
  const [nextToken, setNextToken] = useState<string>();
  const [error, setError] = useState("");
  const loadedAt = useRef(0);

  const load = useCallback(
    async (token?: string) => {
      try {
        const query = token ? `?next_token=${encodeURIComponent(token)}` : "";
        const detail = await request<DownloadDetail>(`/downloads/${download.id}${query}`);
        const page = detail.files ?? [];
        setFiles((current) => (token && current ? [...current, ...page] : page));
        setLocation(detail.s3_uri ?? "");
        setNextToken(detail.next_token);
        setError("");
        if (!token) loadedAt.current = Date.now();
      } catch (e) {
        setError(message(e));
      }
    },
    [download.id],
  );

  useEffect(() => {
    load();
  }, [load]);

  usePolling(() => {
    if (Date.now() - loadedAt.current > LINK_LIFETIME_MS) load();
  }, 60_000);

  // Torrents usually keep everything in a folder named after the torrent.
  const folder = `${download.name}/`;
  const shortPath = (path: string) => (path.startsWith(folder) ? path.slice(folder.length) : path);

  return (
    <div className="files">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!files && !error && <p>Loading files</p>}
      {files?.length === 0 && <p>The files are no longer in S3.</p>}
      {files && files.length > 0 && (
        <>
          <ul>
            {files.map((file) => (
              <li key={file.path}>
                <a href={file.url} download>
                  {shortPath(file.path)}
                </a>
                <span className="file-size">{formatBytes(file.size)}</span>
                {file.convertible && (
                  <StreamAction
                    fileName={shortPath(file.path)}
                    stream={download.streams?.find((stream) => stream.path === file.path)}
                    onConvert={() => onConvert(download.id, file.path)}
                    onCancel={onCancelStream}
                  />
                )}
              </li>
            ))}
          </ul>
          {nextToken && (
            <button className="quiet-button" onClick={() => load(nextToken)}>
              Show more files
            </button>
          )}
          <p className="location">Stored in {location}</p>
        </>
      )}
    </div>
  );
}
