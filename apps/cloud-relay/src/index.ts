import { AccountService } from "./auth/service.js";
import { relayConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { createHttpServer } from "./http/server.js";
import { RelayHub } from "./relay/hub.js";

async function bootstrap() {
  const db = await createDb();
  const accounts = new AccountService(db);
  const server = createHttpServer(accounts);
  const hub = new RelayHub(server, accounts);

  server.listen(relayConfig.port, relayConfig.host, () => {
    console.log(`🚀 [Cloud Relay] 启动成功 | HTTP: http://${relayConfig.host}:${relayConfig.port}`);
    console.log(`   桌面接入: ${relayConfig.publicUrl.replace(/^http/, "ws")}/v1/relay/agent?token=<deviceToken>`);
    console.log(`   手机/Web: ${relayConfig.publicUrl.replace(/^http/, "ws")}/v1/relay/client?token=<accessToken>`);
  });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      hub.close();
      server.close();
      void db.close().finally(() => process.exit(0));
    });
  }
}

bootstrap().catch((err) => {
  console.error("[Cloud Relay] 启动失败:", err);
  process.exit(1);
});