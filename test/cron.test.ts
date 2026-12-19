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

const DISPATCH = "https://api.github.com/repos/SolixDB/stellar-archive/actions/workflows/archive-hourly.yml/dispatches";

// Replaces GitHub: records every request the Worker sends
function github(respond: (req: Request) => Response) {
  const seen: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    seen.push(req);
    return respond(req);
  });
  return seen;
}

const controller = { cron: "17 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const run = (e: Env = env) => worker.scheduled(controller, e, ctx);

afterEach(() => vi.restoreAllMocks());

describe("cron trigger dispatches archive-hourly", () => {
  it("sends one POST to the dispatch endpoint with ref main and no inputs", async () => {
    const seen = github(() => new Response('{"workflow_run_id":1}', { status: 200 }));
    await run();
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe("POST");
    expect(seen[0].url).toBe(DISPATCH);
    // no inputs: the workflow's own default for max_chunks applies
    expect(await seen[0].json()).toEqual({ ref: "main" });
  });

  it("sends the headers GitHub asks for", async () => {
    const seen = github(() => new Response(null, { status: 200 }));
    await run();
    const h = seen[0].headers;
    expect(h.get("Authorization")).toBe("Bearer gh-token");
    expect(h.get("Accept")).toBe("application/vnd.github+json");
    expect(h.get("X-GitHub-Api-Version")).toBeTruthy();
    expect(h.get("Content-Type")).toMatch(/^application\/json/);
    // GitHub rejects requests without a User-Agent
    expect(h.get("User-Agent")).toBeTruthy();
  });

  // GitHub's docs list 200 today; older answers were 204: any 2xx is success
  it.each([200, 204])("GitHub %i resolves", async (status) => {
    github(() => new Response(null, { status }));
    await expect(run()).resolves.toBeUndefined();
  });

  // a throw marks the run failed in Cloudflare's Cron Events
  it.each([401, 403, 404, 422, 500])("GitHub %i throws, naming the status", async (status) => {
    github(() => new Response('{"message":"x"}', { status }));
    await expect(run()).rejects.toThrow(String(status));
  });

  it("the token never appears in the error", async () => {
    github(() => new Response("bad credentials", { status: 401 }));
    await expect(run()).rejects.not.toThrow("gh-token");
  });

  it("missing GH_TOKEN throws before any request", async () => {
    const seen = github(() => new Response(null, { status: 200 }));
    await expect(run({ ...env, GH_TOKEN: "" })).rejects.toThrow(/GH_TOKEN/);
    expect(seen).toHaveLength(0);
  });

  it("does not touch B2", async () => {
    const seen = github(() => new Response(null, { status: 200 }));
    await run();
    expect(seen.every((r) => new URL(r.url).host === "api.github.com")).toBe(true);
  });
});
