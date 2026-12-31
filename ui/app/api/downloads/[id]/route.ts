import { forwardForId } from "@/lib/aws";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const token = new URL(request.url).searchParams.get("next_token");
  const query = token ? `?next_token=${encodeURIComponent(token)}` : "";
  return forwardForId("downloads", (await params).id, query);
}
