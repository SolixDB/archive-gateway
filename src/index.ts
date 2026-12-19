import { AwsClient } from "aws4fetch";

export interface Env {
  B2_ENDPOINT: string; // https://s3.<region>.backblazeb2.com
  B2_REGION: string;
  B2_BUCKET: string;
  B2_KEY_ID: string; // read-only key
  B2_KEY: string;
  GH_TOKEN: string;
}

const PREFIX = "/pubnet/v1/";

// Cloudflare caches files up to 512 MB, so .lcm (~3 GB) is never cached; the manifest changes hourly; everything else is written once
function cacheControl(path: string): string | null {
  if (path.endsWith(".lcm")) return null;
  if (path === `${PREFIX}manifest.json`) return "public, max-age=60";
  return "public, max-age=31536000, immutable";
}

// Objects are stored without a Content-Type, so it is set here, with the CORS headers the site needs
function withHeaders(res: Response, path: string, body: ReadableStream | null = res.body): Response {
  const headers = new Headers(res.headers);
  headers.set("Content-Type", path.endsWith(".json") ? "application/json" : "application/octet-stream");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "Content-Range, Content-Length, ETag, Accept-Ranges");
  const cache = cacheControl(path);
  if (cache && res.ok) headers.set("Cache-Control", cache);
  return new Response(body, { status: res.status, headers });
}

// Signed GET to B2, with the client's Range if any; always GET, as Cloudflare may change a HEAD and break the signature
function fromB2(env: Env, path: string, range: string | null): Promise<Response> {
  const b2 = new AwsClient({
    accessKeyId: env.B2_KEY_ID,
    secretAccessKey: env.B2_KEY,
    service: "s3",
    region: env.B2_REGION,
  });
  const headers = new Headers();
  if (range) headers.set("Range", range);
  return b2.fetch(`${env.B2_ENDPOINT}/${env.B2_BUCKET}${path}`, { method: "GET", headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 1. GET and HEAD only
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    // 2. only files under pubnet/v1/ (URL parsing already resolves "..")
    const path = new URL(request.url).pathname;
    if (!path.startsWith(PREFIX)) {
      return new Response("not found\n", { status: 404 });
    }
    const range = request.headers.get("Range");

    // 3. HEAD and .lcm go straight to B2, streamed, never buffered; HEAD drops the body
    if (request.method === "HEAD" || !cacheControl(path)) {
      const res = await fromB2(env, path, range);
      if (request.method === "HEAD") {
        await res.body?.cancel();
        return withHeaders(res, path, null);
      }
      return withHeaders(res, path);
    }

    // 4. small files come from the cache; it answers a Range from the cached whole file
    const key = new Request(new URL(path, request.url).toString());
    const fromCache = () => caches.default.match(range ? new Request(key, { headers: { Range: range } }) : key);
    const hit = await fromCache();
    if (hit) return hit;

    // 5. miss: the whole file from B2 into the cache, then answer from the cache
    const whole = await fromB2(env, path, null);
    if (whole.status !== 200) return withHeaders(whole, path);
    await caches.default.put(key, withHeaders(whole, path));
    // the cache can refuse a file (too large, or no cache on this host): then go to B2 again
    return (await fromCache()) ?? withHeaders(await fromB2(env, path, range), path);
  },
  // Cloudflare's cron starts the hourly seal: GitHub's own schedule didn't fire
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // 1. no token, no request
    if (!env.GH_TOKEN) throw new Error("GH_TOKEN is not set");

    // 2. start archive-hourly on main; no inputs, so the workflow's max_chunks default applies
    const res = await fetch(
      "https://api.github.com/repos/SolixDB/stellar-archive/actions/workflows/archive-hourly.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "archive-gateway", // GitHub rejects requests without one
        },
        body: JSON.stringify({ ref: "main" }),
      },
    );

    // 3. a throw marks the run failed in Cron Events; the body is GitHub's message, never the token
    if (!res.ok) throw new Error(`dispatch failed: ${res.status} ${await res.text()}`);
  },
};