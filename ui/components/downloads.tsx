"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { message, request } from "@/lib/client";
import { type Download, isActive } from "@/lib/types";
import { usePolling } from "@/lib/use-polling";
import { ActiveDownload } from "./active-download";
import { AddForm } from "./add-form";
import { FinishedDownload } from "./finished-download";

// The worker reports every 10 seconds, so polling faster than this shows nothing new.
const ACTIVE_INTERVAL_MS = 5_000;
const IDLE_INTERVAL_MS = 60_000;

export function Downloads({ signOut }: { signOut: React.ReactNode }) {
  const [downloads, setDownloads] = useState<Download[] | null>(null);
  const [watched, setWatched] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const loading = useRef(false);
  const changes = useRef(0);

  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    const changesBefore = changes.current;
    try {
      const { downloads: latest } = await request<{ downloads: Download[] }>("");
      // A list requested before a download was added or cancelled is out of date.
      if (changes.current === changesBefore) {
        setDownloads(latest);
        const active = latest.filter(isActive).map((download) => download.id);
        setWatched((current) => new Set([...current, ...active]));
      }
      setError("");
    } catch (e) {
      setError(message(e));
    }
    loading.current = false;
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const active = downloads?.filter(isActive) ?? [];
  const finished = downloads?.filter((download) => !isActive(download)) ?? [];
  usePolling(refresh, active.length ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS);

  async function add(source: string) {
    const created = await request<Download>("", { url: source });
    changes.current++;
    setDownloads((current) => [created, ...(current ?? [])]);
    setWatched((current) => new Set([...current, created.id]));
  }

  async function cancel(id: string) {
    const cancelled = await request<Download>(`/${id}/cancel`, {});
    changes.current++;
    setDownloads((current) => current?.map((d) => (d.id === id ? cancelled : d)) ?? null);
  }

  return (
    <>
      <header className="band">
        <div className="column">
          <div className="band-heading">
            <h1>Download a torrent</h1>
            {signOut}
          </div>
          <AddForm onAdd={add} />
        </div>
      </header>
      <main className="column">
        {error && (
          <p className="error notice" role="alert">
            The list is not up to date. {error}
          </p>
        )}
        {!downloads && !error && <p className="notice">Loading downloads</p>}
        {downloads?.length === 0 && (
          <p className="notice">
            No downloads yet. Paste a link above, and its files will appear here when they are ready.
          </p>
        )}
        {active.length > 0 && (
          <section>
            <h2>In progress</h2>
            <ul>
              {active.map((download) => (
                <ActiveDownload key={download.id} download={download} onCancel={cancel} />
              ))}
            </ul>
          </section>
        )}
        {finished.length > 0 && (
          <section>
            <h2>Finished</h2>
            <ul>
              {finished.map((download) => (
                <FinishedDownload
                  key={download.id}
                  download={download}
                  openInitially={watched.has(download.id)}
                  onRetry={add}
                />
              ))}
            </ul>
          </section>
        )}
      </main>
    </>
  );
}
