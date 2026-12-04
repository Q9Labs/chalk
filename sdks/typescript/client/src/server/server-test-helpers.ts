import { expect } from "vitest";

import { createChalkServerClient } from "./index.js";

export const tenantPath = "/v1/tenants/tenant-1";
export const spacePath = `${tenantPath}/spaces/space%2F1`;
export const episodePath = `${spacePath}/episodes/episode-1`;
export const schedulePath = `${spacePath}/scheduled-episodes/schedule-1`;
export const transcriptPath = `${tenantPath}/transcripts/transcript%2F1`;
export const webhookPath = `${tenantPath}/webhook-endpoints/endpoint%2F1`;

export function exampleServer(status: number, payload?: unknown) {
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    if (status === 204) return new Response(null, { status });
    if (typeof payload === "string") return new Response(payload, { status, headers: { "Content-Type": "text/plain" } });
    return Response.json(payload ?? {}, { status, headers: { "X-Request-ID": "request-1" } });
  };
  const client = createChalkServerClient({ apiKey: "test-key", tenantId: "tenant-1", apiBaseURL: "https://api.test", fetch, headers: { "If-Match": "outdated", "X-Extra": "retained" } });
  async function expectRequest(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("expected one request");
    expect(request.method).toBe(method);
    expect(request.url).toBe(`https://api.test${path}`);
    expect(request.headers.get("Authorization")).toBe("Bearer test-key");
    expect(request.headers.get("X-Extra")).toBe("retained");
    for (const [name, value] of Object.entries(headers ?? {})) expect(request.headers.get(name)).toBe(value);
    if (body === undefined) expect(request.body).toBeNull();
    else expect(await request.json()).toEqual(body);
    return request;
  }
  return { client, expectRequest };
}
