import Link from "next/link";
import { useState } from "react";
import { message } from "@/lib/client";
import { describeConversion } from "@/lib/format";
import { isActive, type Stream } from "@/lib/types";

type Props = {
  fileName: string;
  stream?: Stream;
  onConvert: () => Promise<void>;
  onCancel: (id: string) => Promise<void>;
};

/** What can be done with one video file: convert it, follow the conversion, or watch it. */
export function StreamAction({ fileName, stream, onConvert, onCancel }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  }

  const failure = error || (stream?.status === "FAILED" ? stream.error : "");
  let action = (
    <button
      className="quiet-button"
      onClick={() => run(onConvert)}
      disabled={busy}
      aria-label={`Convert ${fileName} to watch it here`}
    >
      {busy ? "Starting" : stream?.status === "FAILED" ? "Try again" : "Convert to watch"}
    </button>
  );
  if (stream?.status === "COMPLETED") {
    action = (
      <Link className="watch-link" href={`/watch/${stream.id}`} aria-label={`Watch ${fileName}`}>
        Watch
      </Link>
    );
  } else if (stream && isActive(stream)) {
    action = (
      <>
        <span role="status">{describeConversion(stream)}</span>
        <button
          className="quiet-button"
          onClick={() => run(() => onCancel(stream.id))}
          disabled={busy}
          aria-label={`Cancel the conversion of ${fileName}`}
        >
          {busy ? "Cancelling" : "Cancel"}
        </button>
      </>
    );
  }

  return (
    <div className="stream-action">
      {action}
      {failure && (
        <p className="error" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
