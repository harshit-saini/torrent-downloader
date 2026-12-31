/** Calls this app's own API from the browser. Throws an Error fit to show. */
export async function request<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/downloads${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("You appear to be offline.");
  }
  if (response.status === 401) {
    window.location.assign("/login");
    throw new Error("Sign in again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? "Something failed. Try again.");
  return data;
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
