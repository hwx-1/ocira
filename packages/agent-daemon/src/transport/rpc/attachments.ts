import type { AttachmentInfo } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { canReadUpload, attachmentDataURL, attachmentInfo, isImageAttachment, saveAttachment } from "../../system/attachments.js";
import type { RpcRoutes } from "./context.js";

export class AttachmentRpc {
  readonly routes: RpcRoutes = {
    "attachment.upload": ({ params, remote, clientOwner, reply }) => {
      const input = params as { name?: string; mimeType?: string; data: string };
      const declared = (input.mimeType || /^data:([^;,]*)/i.exec(String(input.data ?? ""))?.[1] || "").trim().toLowerCase().split(";")[0]?.trim() ?? "";
      if (remote && !isImageAttachment({ mimeType: declared })) {
        throw new Error("文档附件目前仅在本机桌面端使用");
      }
      const info = saveAttachment(input, remote ? undefined : clientOwner());
      reply(info);
    },
    "attachment.get": ({ params, remote, clientOwner, reply }) => {
      if (remote) throw new Error("附件下载仅在本机桌面端使用");
      const rawIds = Array.isArray(params.ids) ? [...new Set(params.ids.map(String))].slice(0, 20) : [];
      let responseBytes = 0;
      const items = rawIds.flatMap<AttachmentInfo & { dataUrl?: string }>((attId) => {
        const row = daemonDb.getAttachment(attId);
        if (!row || !canReadUpload(row, clientOwner())) throw new Error("invalid_attachment_id: 附件不存在或无权访问");
        try {
          if (params.metadataOnly === true) return [attachmentInfo(row)];
          // Keep a combined response bounded. The client requests document downloads one at a time.
          if (responseBytes + row.size > 10 * 1024 * 1024) throw new Error("请分批读取图片");
          const item = { ...attachmentInfo(row), dataUrl: attachmentDataURL(row) };
          responseBytes += row.size;
          return [item];
        } catch {
          throw new Error("invalid_image_payload: 附件已失效或超出批量限制，请单独读取");
        }
      });
      reply(items);
    }
  };
}
