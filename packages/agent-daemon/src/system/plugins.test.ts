import AdmZip from "adm-zip";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("旧版专家包可在无系统 unzip 的环境安装，失败更新保留已安装专家", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-legacy-zip-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "fixture.db");
  process.env.EXPERTS_DIR = path.join(home, "experts");
  fs.mkdirSync(process.env.EXPERTS_DIR);
  const { daemonDb } = await import("../db/sqlite.js");
  try {
    const { installPlugin, listPlugins, uninstallPlugin } = await import("./plugins.js");
    const archive = new AdmZip();
    archive.addFile("fixture/plugin.json", Buffer.from(JSON.stringify({ id: "legacy-demo", name: "旧版专家" })));
    const expert = "---\nid: legacy-writer\nname: 测试专家\n---\n只读审阅。";
    archive.addFile("fixture/experts/writer.md", Buffer.from(expert));
    const source = path.join(home, "专家包.zip");
    archive.writeZip(source);
    expect(installPlugin(source)).toMatchObject({ id: "legacy-demo", expertIds: ["legacy-writer"] });
    const installed = path.join(process.env.EXPERTS_DIR, "legacy-demo__writer.md");
    expect(fs.readFileSync(installed, "utf8")).toBe(expert);
    fs.writeFileSync(source, "truncated");
    expect(() => installPlugin(source)).toThrow();
    expect(listPlugins().some(plugin => plugin.id === "legacy-demo")).toBe(true);
    expect(fs.readFileSync(installed, "utf8")).toBe(expert);
    expect(uninstallPlugin("legacy-demo").uninstalled).toBe(true);
    expect(fs.existsSync(installed)).toBe(false);
  } finally {
    daemonDb.db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
