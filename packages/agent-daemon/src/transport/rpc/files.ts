import { createEntry, deleteEntry, listDir, listExternalOpeners, openExternal, readBatch, readFile, renameEntry, writeFile } from "../../system/fs-ops.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class FileRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {}

  readonly routes: RpcRoutes = {
    "fs.list": ({ params, reply }) => {
      reply(listDir(String(params.path || ""), Boolean(params.showHidden)));
    },
    "fs.readBatch": async ({ params, reply }) => {
      reply(await readBatch(params));
    },
    "fs.read": ({ params, reply }) => {
      // encoding:"base64" → 返回 data URL，供聊天里生成的图片素材行内预览
      const encoding = params.encoding === "base64" ? "base64" : undefined;
      reply(readFile(String(params.path || ""), { encoding }));
    },
    "fs.write": ({ params, reply }) => {
      const result = writeFile(String(params.path || ""), String(params.content ?? ""), Boolean(params.createParents));
      this.services.events.broadcast({ type: "fs.changed", path: result.path, kind: "write" });
      reply(result);
    },
    "fs.create": ({ params, reply }) => {
      const kind = params.kind === "dir" ? "dir" : "file";
      const entry = createEntry(String(params.path || ""), kind);
      this.services.events.broadcast({ type: "fs.changed", path: entry.path, kind: "create" });
      reply(entry);
    },
    "fs.rename": ({ params, reply }) => {
      const result = renameEntry(String(params.path || ""), String(params.newPath || ""));
      this.services.events.broadcast({ type: "fs.changed", path: result.path, kind: "rename" });
      reply(result);
    },
    "fs.delete": ({ params, reply }) => {
      const result = deleteEntry(String(params.path || ""), Boolean(params.recursive));
      this.services.events.broadcast({ type: "fs.changed", path: result.path, kind: "delete" });
      reply(result);
    },
    "fs.openExternal": ({ params, reply }) => {
      // 用户在编辑器或顶部工具栏显式发起：用 Cursor / VS Code / 系统默认程序打开目录或文件
      const result = openExternal(String(params.path || ""), typeof params.app === "string" ? params.app : undefined);
      reply(result);
    },
    "fs.listOpeners": ({ reply }) => {
      reply({ openers: listExternalOpeners() });
    }
  };
}
