import { configError, isSignedIn } from "./session";

const TIMEOUT_MS = 29_000;
const ID = /^[0-9a-f-]{36,49}$/;
const PLAYLIST = /^[a-z0-9]+\.m3u8$/;

type Init = { method?: string; body?: string };

const error = (status: number, message: string) => Response.json({ error: message }, { status });

/**
 * Forwards a signed-in request to the AWS API. The API key is added here, on the
 * server, and never reaches the browser.
 */
export async function forward(path: string, init: Init = {}) {
  const problem = configError();
  if (problem) return error(500, problem);
  if (!(await isSignedIn())) return error(401, "Sign in again.");

  let response: Response;
  try {
    response = await fetch(`${process.env.API_URL!.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: { "x-api-key": process.env.API_KEY!, "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return error(502, "Could not reach the AWS API. Check API_URL.");
  }

  const type = response.headers.get("Content-Type") ?? "";
  if (response.ok && type.includes("mpegurl")) {
    return new Response(await response.text(), {
      headers: { "Content-Type": type, "Cache-Control": "no-store" },
    });
  }
  const body = await response.json().catch(() => null);
  if (response.ok && body) return Response.json(body, { status: response.status });
  // The API reports problems as `error`. API Gateway itself uses `message`.
  if (body?.error) return error(response.status, body.error);
  if (response.status === 403) return error(502, "AWS rejected the request. Check API_URL and API_KEY.");
  if (response.status === 429) {
    return error(429, "The AWS API's request limit was reached. Try again later.");
  }
  return error(502, `The AWS API failed (${response.status}). Try again.`);
}

/** Forwards a request about one download or stream. Checks the id, as it becomes part of the path. */
export async function forwardForId(kind: "downloads" | "streams", id: string, rest = "", init?: Init) {
  if (!ID.test(id)) return error(404, kind === "downloads" ? "No such download" : "No such stream");
  return forward(`/${kind}/${id}${rest}`, init);
}

export async function forwardPlaylist(id: string, playlist: string) {
  if (!PLAYLIST.test(playlist)) return error(404, "No such playlist");
  return forwardForId("streams", id, `/${playlist}`);
}
