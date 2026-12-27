import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "vitest";
import { bindUpstream } from "./upstream.js";

test("provider requires an exact authorized origin, excludes credentials from child configuration", () => {
  const baseUrl = "https://example.test:8443/v1";
  const policy = { hosts: ["example.test:8443"] };
  for (const value of ["https://example.test/v1", "https://a.example.test:8443/v1",
    "http://example.test:8443", baseUrl + "?token=x", "https://user@example.test:8443"]) {
    expect(() => bindUpstream({ baseUrl: value }, policy)).toThrow("UNAUTHORIZED");
  }
  expect(() => bindUpstream({ baseUrl })).toThrow("UNAUTHORIZED");
  const binding = bindUpstream({ baseUrl, apiKey: "test", headers: { "x-key": "hidden" } }, policy);
  expect(binding.publicConfig).toEqual({ baseUrl });
});

test("provider host broker refuses redirects, unknown methods and revoked grants", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    res.writeHead(302, { location: "/outside" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const host = "127.0.0.1:" + (server.address() as { port: number }).port;
    let active = true;
    const { send } = bindUpstream({ baseUrl: "http://" + host + "/v1", allowInsecureLocalhost: true },
      { hosts: [host], current: () => active });
    const signal = AbortSignal.timeout(3000);
    await expect(send!("models.list", {}, signal)).rejects.toThrow();
    await expect(send!("other", {}, signal)).rejects.toThrow("未授权");
    active = false;
    await expect(send!("models.list", {}, signal)).rejects.toThrow("撤销");
    expect(paths).toEqual(["/v1/models"]);
  } finally {
    server.close();
  }
});
