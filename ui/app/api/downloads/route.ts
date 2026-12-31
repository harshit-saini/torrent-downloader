import { forward } from "@/lib/aws";

export function GET() {
  return forward("/downloads");
}

export async function POST(request: Request) {
  return forward("/downloads", { method: "POST", body: await request.text() });
}
