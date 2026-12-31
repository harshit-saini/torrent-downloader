import { forwardForId } from "@/lib/aws";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const body = await request.text();
  return forwardForId("downloads", (await params).id, "/streams", { method: "POST", body });
}
