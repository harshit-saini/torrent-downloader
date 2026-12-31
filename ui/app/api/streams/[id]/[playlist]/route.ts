import { forwardPlaylist } from "@/lib/aws";

type Context = { params: Promise<{ id: string; playlist: string }> };

export async function GET(_: Request, { params }: Context) {
  const { id, playlist } = await params;
  return forwardPlaylist(id, playlist);
}
