import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installNpmPlugin, resolveNpmVersion } from "./npm.js";

const parents: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  })));
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTarball(version: string, marker: string): Buffer {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-npm-fixture-"));
  parents.push(parent);
  const pkg = path.join(parent, "package");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({
    name: "fixture-plugin",
    version,
    id: "fixture-plugin",
    kinds: ["tool"],
    main: "index.js",
    scripts: { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'ran')"` }
  }));
  fs.writeFileSync(path.join(pkg, "index.js"), "module.exports = 1;\n");
  const tarball = path.join(parent, "package.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", parent, "package"], { stdio: "pipe" });
  return fs.readFileSync(tarball);
}

describe("npm 受管安装", () => {
  it("本地 registry 指定版本可重复安装、记录 integrity，且 postinstall 不执行", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-npm-install-"));
    parents.push(parent);
    const marker = path.join(parent, "postinstall.marker");
    const tarball = makeTarball("1.0.0", marker);
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const metadata = {
      name: "fixture-plugin",
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "1.0.0": {
          name: "fixture-plugin",
          version: "1.0.0",
          dist: { tarball: "TARBALL_URL", integrity }
        }
      }
    };
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/fixture-plugin/-/")) {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": tarball.length });
        res.end(tarball);
        return;
      }
      if (req.url?.startsWith("/fixture-plugin")) {
        const body = JSON.stringify({
          ...metadata,
          versions: {
            "1.0.0": {
              ...metadata.versions["1.0.0"],
              dist: { ...metadata.versions["1.0.0"].dist, tarball: `http://127.0.0.1:${port}/fixture-plugin/-/fixture-plugin-1.0.0.tgz` }
            }
          }
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const registry = `http://127.0.0.1:${port}`;

    const resolved = await resolveNpmVersion("fixture-plugin", "1.0.0", registry);
    expect(resolved.version).toBe("1.0.0");
    const home = path.join(parent, "home");
    const first = await installNpmPlugin({ myagentHome: home, packageName: "fixture-plugin", version: "1.0.0", registry, expectedIntegrity: integrity });
    const second = await installNpmPlugin({ myagentHome: home, packageName: "fixture-plugin", version: "1.0.0", registry, expectedIntegrity: integrity });
    expect(first.version).toBe("1.0.0");
    expect(second.directory).toBe(first.directory);
    expect(first.integrity).toBe(integrity);
    expect(fs.existsSync(path.join(first.directory, "package.json"))).toBe(true);
    const record = JSON.parse(fs.readFileSync(path.join(first.directory, ".myagent-install.json"), "utf8")) as { scriptsExecuted: boolean; version: string };
    expect(record.scriptsExecuted).toBe(false);
    expect(record.version).toBe("1.0.0");
    expect(fs.existsSync(marker)).toBe(false);
  }, 30_000);
});
