import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { WatchPlayer } from "@/components/watch-player";
import { forwardForId } from "@/lib/aws";
import { fileTitle } from "@/lib/format";
import { isSignedIn } from "@/lib/session";
import type { Stream } from "@/lib/types";

export const metadata = { title: "Watch" };

export default async function Watch({ params }: { params: Promise<{ id: string }> }) {
  if (!(await isSignedIn())) redirect("/login");
  const { id } = await params;
  const response = await forwardForId("streams", id);
  if (response.status === 404) notFound();

  return (
    <main className="watch">
      <Link className="back-link" href="/">
        Back to downloads
      </Link>
      {response.ok ? (
        <Video stream={await response.json()} />
      ) : (
        <p role="alert">{(await response.json()).error}</p>
      )}
    </main>
  );
}

function Video({ stream }: { stream: Stream }) {
  const title = fileTitle(stream.path);
  return (
    <>
      {stream.status === "COMPLETED" ? (
        <WatchPlayer id={stream.id} title={title} />
      ) : (
        <p>This video is not ready to watch yet. The downloads page shows its progress.</p>
      )}
      <h1>{title}</h1>
    </>
  );
}
