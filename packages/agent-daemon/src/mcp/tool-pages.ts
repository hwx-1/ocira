import type { CoreTool } from "ai";

export const MCP_PAGE_SIZE = 4;
const MAX_OPEN_PAGES = 2;
type Tools = Record<string, CoreTool>;

/** Node-local discovery. Keep a source and destination available for transfers.
 * Latest request wins for one server, even if an older connection finishes last. */
export class McpToolPages {
  private readonly loading = new Map<string, symbol>();
  private readonly active = new Map<string, { id: symbol; tools: Tools }>();

  begin(serverId: string) {
    const id = Symbol();
    this.loading.set(serverId, id);
    return {
      publish: (tools: Tools) => {
        if (this.loading.get(serverId) !== id) throw new Error("MCP 工具页已变化，请使用最近一次查询结果");
        this.loading.delete(serverId);
        this.active.delete(serverId);
        if (!Object.keys(tools).length) return;
        this.active.set(serverId, { id, tools });
        if (this.active.size > MAX_OPEN_PAGES) this.active.delete(this.active.keys().next().value!);
      },
      assertCurrent: () => {
        if (this.active.get(serverId)?.id !== id) throw new Error("MCP 工具页已变化，请重新加载工具");
      }
    };
  }

  lookup(serverId: string, name: string) {
    const tools = this.active.get(serverId)?.tools;
    return tools && Object.hasOwn(tools, name) ? tools[name] : undefined;
  }

  snapshot(): Tools {
    return Object.assign({}, ...Array.from(this.active.values(), page => page.tools));
  }
}
