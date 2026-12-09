import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { signSession } from "../../src/session";
import worker from "../../src/worker";

it("answers unknown routes with a 404 JSON error", async () => {
  const response = await exports.default.fetch("https://example.com/nope");
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Not found." });
});

it("logs the matched route and status when the database fails", async () => {
  const token = await signSession(env, "private-player");
  const request = new Request("https://example.com/boards/private-level?filter=private-query", {
    headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.7" },
  });
  const db = new Proxy(env.DB, {
    get() { throw new Error("private database detail"); },
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await worker.fetch(request, { ...env, DB: db });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal error." });
    expect(log.mock.calls).toEqual([[{ event: "request_failed", route: "GET /boards/:sha256", status: 500 }]]);
  } finally {
    log.mockRestore();
  }
});
