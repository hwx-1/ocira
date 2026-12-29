import { once } from "node:events";
import net from "node:net";
import { expect, it } from "vitest";
import { isPrivateOrLocalIp, SandboxNetworkProxy } from "./network-proxy.js";

it("checks every resolved address, including canonical IPv6 forms", async () => {
  expect(isPrivateOrLocalIp("::ffff:7f00:1")).toBe(true);
  expect(isPrivateOrLocalIp("0:0:0:0:0:0:0:1")).toBe(true);
  expect(isPrivateOrLocalIp("2606:4700:4700::1111")).toBe(false);
  const proxy = new SandboxNetworkProxy({
    allowedDomains: ["fixture.example"], blockedDomains: [],
    resolveHost: async () => ["93.184.216.34", "::ffff:a00:1"]
  });
  await expect(proxy.authorizeTarget("CONNECT", "fixture.example", 443)).resolves.toMatchObject({ allowed: false });
});

it("closes established tunnels, upstream connections and incomplete requests on stop", async () => {
  const proxy = new SandboxNetworkProxy({
    allowedDomains: ["fixture.test"], blockedDomains: [],
    allowPrivateTargets: true, resolveHost: async () => ["127.0.0.1"]
  });
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  const sockets: net.Socket[] = [];
  try {
    const [a, b] = await Promise.all([proxy.start(), proxy.start()]);
    expect(a).toEqual(b);
    const url = new URL(a.proxyUrl);
    const auth = Buffer.from(`${url.username}:${url.password}`).toString("base64");
    const tunnel = net.connect(a.port, "127.0.0.1");
    const idle = net.connect(a.port, "127.0.0.1");
    sockets.push(tunnel, idle);
    const accepted = once(server, "connection");
    await Promise.all([once(tunnel, "connect"), once(idle, "connect")]);
    idle.write("GET ");
    tunnel.write(`CONNECT fixture.test:${port} HTTP/1.1\r\nHost: fixture.test\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    const reply = once(tunnel, "data");
    const [remote] = await accepted;
    sockets.push(remote);
    expect(String((await reply)[0])).toContain("200 Connection Established");
    const closed = sockets.map(socket => once(socket, "close"));
    await proxy.stop();
    await Promise.all(closed);
    expect(proxy.proxyPort).toBe(0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await proxy.stop();
    server.close();
  }
});
