import { forward } from "@/lib/aws";

export function GET() {
  return forward("");
}

export async function POST(request: Request) {
  return forward("", { method: "POST", body: await request.text() });
}
