import { daemonDb } from "../../db/sqlite.js";
import { EditorMigrationService } from "../../system/editor-migration.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class MigrationRpc {
  private readonly editorMigration = new EditorMigrationService(daemonDb);

  readonly routes: RpcRoutes = {
    ...routeGroup([
      "migration.preview",
      "migration.apply",
      "migration.deviceResult",
      "migration.undo",
      "migration.receipts",
      "migration.review",
      "migration.dismiss"
    ], async ({ method, params, stdio, remote, reply, notify }) => {
      if (!stdio || remote) {
        throw new Error("编辑器迁移仅在本机桌面端可用");
      }
      const result = await this.editorMigration.request(method, params, (event) => {
        // Project names/paths from this private operation never go into the relay or persistent events.
        notify(event);
      });
      reply(result);
    })
  };
}
