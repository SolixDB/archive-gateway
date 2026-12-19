import { AwsClient } from "aws4fetch";

export interface Env {
  B2_ENDPOINT: string; // https://s3.<region>.backblazeb2.com
  B2_REGION: string;
  B2_BUCKET: string;
  B2_KEY_ID: string; // read-only key
  B2_KEY: string;
}

const PREFIX = "/pubnet/v1/";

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

    // 3. signed GET to B2, the client's Range copied over; always GET, as Cloudflare may change a HEAD and break the signature
    const b2 = new AwsClient({
      accessKeyId: env.B2_KEY_ID,
      secretAccessKey: env.B2_KEY,
      service: "s3",
      region: env.B2_REGION,
    });
    const headers = new Headers();
    const range = request.headers.get("Range");
    if (range) headers.set("Range", range);
    const upstream = await b2.fetch(`${env.B2_ENDPOINT}/${env.B2_BUCKET}${path}`, { method: "GET", headers });

    // 4. stream the body back, never buffer; HEAD drops it
    if (request.method === "HEAD") {
      await upstream.body?.cancel();
      return new Response(null, { status: upstream.status, headers: upstream.headers });
    }
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  },
};