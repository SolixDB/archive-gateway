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

// Replaces B2: answers a Range itself, like B2 does, and records every request
function origin(body: string, status = 200) {
  const seen: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    seen.push(req);
    if (status !== 200) return new Response("<Error/>", { status });
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("Range") ?? "");
    if (!m) return new Response(body, { headers: { "Content-Length": `${body.length}`, ETag: '"e"' } });
    const [a, b] = [Number(m[1]), Number(m[2])];
    return new Response(body.slice(a, b + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${a}-${b}/${body.length}`, "Content-Length": `${b - a + 1}` },
    });
  });
  return seen;
}

const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://archive.solixdb.com${path}`, init), env);

afterEach(() => vi.restoreAllMocks());

// The cache lives across tests, so every test uses its own chunk id
describe("Content-Type and CORS", () => {
  it.each([
    ["/pubnet/v1/chunks/000100.json", "application/json"],
    ["/pubnet/v1/chunks/000100.idx", "application/octet-stream"],
    ["/pubnet/v1/chunks/000100.lcm", "application/octet-stream"],
  ])("%s is %s", async (path, type) => {
    origin("data");
    expect((await call(path)).headers.get("Content-Type")).toBe(type);
  });

  it.each([
    ["200", "/pubnet/v1/chunks/000101.idx", {}, 200],
    ["206", "/pubnet/v1/chunks/000102.lcm", { Range: "bytes=0-1" }, 200],
    ["404", "/pubnet/v1/chunks/000103.lcm", {}, 404],
  ])("CORS headers on a %s", async (_, path, headers, status) => {
    origin("data", status);
    const res = await call(path, { headers });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Content-Range, Content-Length, ETag, Accept-Ranges");
  });
});

describe("caching", () => {
  it(".idx: cached for a year; the second GET doesn't reach B2", async () => {
    const seen = origin("index-bytes");
    const first = await call("/pubnet/v1/chunks/000200.idx");
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(await first.text()).toBe("index-bytes");
    const second = await call("/pubnet/v1/chunks/000200.idx");
    expect(await second.text()).toBe("index-bytes");
    expect(seen).toHaveLength(1);
  });

  it(".idx Range on a cold cache: the whole file is fetched once, the Range is answered from the cache", async () => {
    const seen = origin("0123456789");
    const res = await call("/pubnet/v1/chunks/000201.idx", { headers: { Range: "bytes=2-5" } });
    expect(seen[0].headers.has("Range")).toBe(false);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(await res.text()).toBe("2345");
    const again = await call("/pubnet/v1/chunks/000201.idx", { headers: { Range: "bytes=6-9" } });
    expect(await again.text()).toBe("6789");
    expect(seen).toHaveLength(1);
  });

  it("manifest.json: cached 60 s", async () => {
    origin("{}");
    const res = await call("/pubnet/v1/manifest.json?fresh");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
  });

  it(".lcm: never cached; every GET reaches B2 with its Range", async () => {
    const seen = origin("0123456789");
    await call("/pubnet/v1/chunks/000202.lcm", { headers: { Range: "bytes=0-3" } });
    await call("/pubnet/v1/chunks/000202.lcm", { headers: { Range: "bytes=0-3" } });
    expect(seen).toHaveLength(2);
    expect(seen.map((r) => r.headers.get("Range"))).toEqual(["bytes=0-3", "bytes=0-3"]);
  });

  it("a B2 404 isn't cached and has no Cache-Control", async () => {
    const seen = origin("", 404);
    const res = await call("/pubnet/v1/chunks/000203.idx");
    expect(res.status).toBe(404);
    expect(res.headers.has("Cache-Control")).toBe(false);
    await call("/pubnet/v1/chunks/000203.idx");
    expect(seen).toHaveLength(2);
  });

  it("the query string doesn't make a second cache entry", async () => {
    const seen = origin("x");
    await call("/pubnet/v1/chunks/000204.idx?a=1");
    await call("/pubnet/v1/chunks/000204.idx?b=2");
    expect(seen).toHaveLength(1);
  });

  it("HEAD of a cached file goes to B2 and has no body", async () => {
    const seen = origin("abc");
    await call("/pubnet/v1/chunks/000205.idx");
    const res = await call("/pubnet/v1/chunks/000205.idx", { method: "HEAD" });
    expect(seen).toHaveLength(2);
    expect(res.body).toBeNull();
  });
});
