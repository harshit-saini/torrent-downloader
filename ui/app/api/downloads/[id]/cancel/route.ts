import { forwardForId } from "@/lib/aws";

export async function POST(_: Request, { params }: { params: Promise<{ id: string }> }) {
  return forwardForId((await params).id, "/cancel", { method: "POST" });
}
