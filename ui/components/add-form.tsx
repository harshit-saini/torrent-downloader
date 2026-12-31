import { useState } from "react";
import { message } from "@/lib/client";

export function AddForm({ onAdd }: { onAdd: (source: string) => Promise<void> }) {
  const [source, setSource] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStarting(true);
    setError("");
    try {
      await onAdd(source.trim());
      setSource("");
    } catch (e) {
      setError(message(e));
    }
    setStarting(false);
  }

  return (
    <form onSubmit={submit}>
      <label htmlFor="source">Magnet link or .torrent URL</label>
      <div className="field-row">
        <input
          id="source"
          value={source}
          onChange={(event) => setSource(event.target.value)}
          placeholder="magnet:?xt=urn:btih:"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          aria-describedby={error ? "add-error" : undefined}
        />
        <button className="main-button" disabled={starting}>
          {starting ? "Starting" : "Download"}
        </button>
      </div>
      {error && (
        <p id="add-error" className="band-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
