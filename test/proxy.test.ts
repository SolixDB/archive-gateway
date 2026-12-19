import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const env: Env = {
  B2_ENDPOINT: "https://s3.test.backblazeb2.com",
  B2_REGION: "test",
  B2_BUCKET: "bucket",
  B2_KEY_ID: "key-id",
  B2_KEY: "key",
  GH_TOKEN: "gh-token",
};

// Replaces the origin: records every request the Worker sends to B2
function origin(respond: (req: Request) => Response) {
  const seen: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    seen.push(req);
    return respond(req);
  });
  return seen;
}

const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://archive.solixdb.com${path}`, init), env);

afterEach(() => vi.restoreAllMocks());

describe("methods and paths", () => {
  it("POST is 405 with Allow, and B2 is not called", async () => {
    const seen = origin(() => new Response("x"));
    const res = await call("/pubnet/v1/manifest.json", { method: "POST", body: "x" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(seen).toHaveLength(0);
  });

  it.each(["/", "/other/x", "/pubnet/v2/manifest.json", "/pubnet/v1", "/pubnet/v1/../x", "/pubnet/v1/%2e%2e/x"])(
    "%s is 404, and B2 is not called",
    async (path) => {
      const seen = origin(() => new Response("x"));
      const res = await call(path);
      expect(res.status).toBe(404);
      expect(seen).toHaveLength(0);
    },
  );
});

describe("proxy to B2", () => {
  it("GET goes to {endpoint}/{bucket}/{path}, signed, and passes status + body through", async () => {
    const seen = origin(() => new Response('{"v":1}', { status: 200 }));
    const res = await call("/pubnet/v1/manifest.json");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"v":1}');
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe("GET");
    expect(seen[0].url).toBe("https://s3.test.backblazeb2.com/bucket/pubnet/v1/manifest.json");
    expect(seen[0].headers.get("Authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=key-id\/\d{8}\/test\/s3\/aws4_request/);
  });

  // aws4fetch never signs Range (UNSIGNABLE_HEADERS); it is sent as a plain header
  it("Range is forwarded unchanged; 206 + Content-Range come back", async () => {
    const seen = origin(
      () => new Response("0123456789", { status: 206, headers: { "Content-Range": "bytes 10-19/100" } }),
    );
    const res = await call("/pubnet/v1/chunks/004092.lcm", { headers: { Range: "bytes=10-19" } });
    expect(seen[0].headers.get("Range")).toBe("bytes=10-19");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 10-19/100");
    expect(await res.text()).toBe("0123456789");
  });

  it("no Range from the client means no Range to B2", async () => {
    const seen = origin(() => new Response("x"));
    await call("/pubnet/v1/chunks/000001.lcm");
    expect(seen[0].headers.has("Range")).toBe(false);
  });

  it("only Range is forwarded, not other client headers", async () => {
    const seen = origin(() => new Response("x"));
    await call("/pubnet/v1/chunks/000002.lcm", { headers: { Cookie: "a=b", "X-Test": "1" } });
    expect(seen[0].headers.has("Cookie")).toBe(false);
    expect(seen[0].headers.has("X-Test")).toBe(false);
  });

  it("HEAD is sent to B2 as GET; the response has the headers and no body", async () => {
    const seen = origin(() => new Response("abc", { headers: { "Content-Length": "3", ETag: '"e"' } }));
    const res = await call("/pubnet/v1/manifest.json", { method: "HEAD" });
    expect(seen[0].method).toBe("GET");
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe('"e"');
    expect(res.body).toBeNull();
  });

  it("a B2 404 stays 404", async () => {
    origin(() => new Response("<Error/>", { status: 404 }));
    const res = await call("/pubnet/v1/chunks/999999.lcm");
    expect(res.status).toBe(404);
  });
});
