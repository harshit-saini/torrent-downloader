import { useState } from "react";
import { message } from "@/lib/client";
import { describeProgress, displayName } from "@/lib/format";
import type { Download } from "@/lib/types";
import { PieceMap } from "./piece-map";

type Props = { download: Download; onCancel: (id: string) => Promise<void> };

export function ActiveDownload({ download, onCancel }: Props) {
  const [step, setStep] = useState<"idle" | "confirm" | "cancelling">("idle");
  const [error, setError] = useState("");
  const name = displayName(download);

  async function cancel() {
    setStep("cancelling");
    setError("");
    try {
      await onCancel(download.id);
    } catch (e) {
      setError(message(e));
      setStep("idle");
    }
  }

  return (
    <li className="active">
      <div className="active-heading">
        <h3 className="torrent-name">{name}</h3>
        {download.total_bytes ? (
          <span className="percent">{Math.floor(download.progress_percent ?? 0)}%</span>
        ) : null}
      </div>
      <PieceMap download={download} label={`Progress of ${name}`} />
      <div className="active-footer">
        <p>{describeProgress(download)}</p>
        {step === "confirm" ? (
          <div className="confirm">
            <button className="quiet-button danger" onClick={cancel}>
              Cancel download
            </button>
            <button className="quiet-button" onClick={() => setStep("idle")} autoFocus>
              Keep going
            </button>
          </div>
        ) : (
          <button
            className="quiet-button"
            onClick={() => setStep("confirm")}
            disabled={step === "cancelling"}
            aria-label={`Cancel ${name}`}
          >
            {step === "cancelling" ? "Cancelling" : "Cancel"}
          </button>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
