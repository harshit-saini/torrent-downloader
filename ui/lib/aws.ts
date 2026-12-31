import { configError, isSignedIn } from "./session";

const TIMEOUT_MS = 29_000;
const ID = /^[0-9a-f-]{36}$/;

const error = (status: number, message: string) => Response.json({ error: message }, { status });

/**
 * Forwards a signed-in request to the AWS API. The API key is added here, on the
 * server, and never reaches the browser.
 */
export async function forward(path: string, init: { method?: string; body?: string } = {}) {
  const problem = configError();
  if (problem) return error(500, problem);
  if (!(await isSignedIn())) return error(401, "Sign in again.");

  let response: Response;
  try {
    response = await fetch(`${process.env.API_URL!.replace(/\/+$/, "")}/downloads${path}`, {
      ...init,
      headers: { "x-api-key": process.env.API_KEY!, "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return error(502, "Could not reach the AWS API. Check API_URL.");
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

export async function forwardForId(id: string, path = "", init?: { method?: string }) {
  if (!ID.test(id)) return error(404, "No such download");
  return forward(`/${id}${path}`, init);
}
