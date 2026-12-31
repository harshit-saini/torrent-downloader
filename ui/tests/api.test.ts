import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GET as getOne } from "@/app/api/downloads/[id]/route";
import { POST as cancel } from "@/app/api/downloads/[id]/cancel/route";
import { POST as convert } from "@/app/api/downloads/[id]/streams/route";
import { GET as list, POST as create } from "@/app/api/downloads/route";
import { GET as playlist } from "@/app/api/streams/[id]/[playlist]/route";
import { POST as cancelStream } from "@/app/api/streams/[id]/cancel/route";
import { createToken, isPassword, isValidToken } from "@/lib/session";

const ID = "0b0e7b9e-6f7c-4c57-9a53-0d3f0c9a1f11";
const PASSWORD = "a-long-test-password";
let cookie: string | undefined;

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (cookie ? { value: cookie } : undefined) }),
}));

const aws = vi.fn<typeof fetch>();
const STREAM = `${ID}-0123456789ab`;
const withId = (id: string) => ({ params: Promise.resolve({ id }) });
const withPlaylist = (id: string, name: string) => ({ params: Promise.resolve({ id, playlist: name }) });

beforeEach(() => {
  vi.stubEnv("API_URL", "https://aws.example/v1/");
  vi.stubEnv("API_KEY", "secret-key");
  vi.stubEnv("APP_PASSWORD", PASSWORD);
  vi.stubGlobal("fetch", aws);
  aws.mockReset().mockResolvedValue(Response.json({ downloads: [] }));
  cookie = createToken();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("every route refuses a signed-out visitor without calling AWS", async () => {
  cookie = undefined;
  const responses = await Promise.all([
    list(),
    create(new Request("https://ui.example", { method: "POST", body: "{}" })),
    getOne(new Request("https://ui.example"), withId(ID)),
    cancel(new Request("https://ui.example", { method: "POST" }), withId(ID)),
    convert(new Request("https://ui.example", { method: "POST", body: "{}" }), withId(ID)),
    cancelStream(new Request("https://ui.example", { method: "POST" }), withId(STREAM)),
    playlist(new Request("https://ui.example"), withPlaylist(STREAM, "master.m3u8")),
  ]);
  expect(responses.map((r) => r.status)).toEqual(Array(7).fill(401));
  expect(aws).not.toHaveBeenCalled();
});

test("adds the API key and forwards the body", async () => {
  aws.mockResolvedValue(Response.json({ id: ID }, { status: 202 }));
  const body = JSON.stringify({ url: "magnet:?xt=urn:btih:abc" });
  const response = await create(new Request("https://ui.example", { method: "POST", body }));
  expect(response.status).toBe(202);
  const [url, init] = aws.mock.calls[0];
  expect(url).toBe("https://aws.example/v1/downloads");
  expect(init).toMatchObject({ method: "POST", body, headers: { "x-api-key": "secret-key" } });
});

test("passes playlists on as they are", async () => {
  const type = "application/vnd.apple.mpegurl";
  aws.mockResolvedValue(new Response("#EXTM3U\n", { headers: { "Content-Type": type } }));
  const response = await playlist(new Request("https://ui.example"), withPlaylist(STREAM, "video0.m3u8"));
  expect(aws.mock.calls[0][0]).toBe(`https://aws.example/v1/streams/${STREAM}/video0.m3u8`);
  expect([response.headers.get("Content-Type"), await response.text()]).toEqual([type, "#EXTM3U\n"]);
  aws.mockClear();
  const bad = await playlist(new Request("https://ui.example"), withPlaylist(STREAM, "../cancel"));
  expect(bad.status).toBe(404);
  expect(aws).not.toHaveBeenCalled();
});

test("passes the page token and refuses ids that could change the path", async () => {
  await getOne(new Request("https://ui.example/?next_token=a%2Bb%3D"), withId(ID));
  expect(aws.mock.calls[0][0]).toBe(`https://aws.example/v1/downloads/${ID}?next_token=a%2Bb%3D`);
  aws.mockClear();
  expect((await getOne(new Request("https://ui.example"), withId("../admin"))).status).toBe(404);
  expect(aws).not.toHaveBeenCalled();
});

test.each([
  [Response.json({ error: "The link is too long" }, { status: 400 }), 400, "The link is too long"],
  [Response.json({ message: "Forbidden" }, { status: 403 }), 502, "API_KEY"],
  [Response.json({ message: "Limit Exceeded" }, { status: 429 }), 429, "limit"],
  [new Response("<html>", { status: 500 }), 502, "500"],
  [new Response("<html>", { status: 200 }), 502, "200"],
])("explains an AWS failure (%#)", async (upstream, status, text) => {
  aws.mockResolvedValue(upstream);
  const response = await list();
  expect(response.status).toBe(status);
  expect((await response.json()).error).toContain(text);
});

test("explains an unreachable API", async () => {
  aws.mockRejectedValue(new TypeError("fetch failed"));
  const response = await list();
  expect(response.status).toBe(502);
  expect((await response.json()).error).toContain("API_URL");
});

test("session tokens expire, resist tampering and depend on the password", () => {
  const token = createToken();
  const [expires, signature] = token.split(".");
  expect(isValidToken(token)).toBe(true);
  expect(isValidToken(token, Date.now() + 31 * 24 * 3600 * 1000)).toBe(false);
  expect(isValidToken(`${Number(expires) + 1}.${signature}`)).toBe(false);
  expect(isValidToken(expires)).toBe(false);
  vi.stubEnv("APP_PASSWORD", "another-long-password");
  expect(isValidToken(token)).toBe(false);
});

test("nobody can sign in when the password is missing or short", () => {
  expect(isPassword(PASSWORD)).toBe(true);
  expect(isPassword("wrong")).toBe(false);
  vi.stubEnv("APP_PASSWORD", "");
  expect(isPassword("")).toBe(false);
  vi.stubEnv("APP_PASSWORD", "short");
  expect(isPassword("short")).toBe(false);
});
