import { AiGateway } from "./ai/gateway.js";
import { AccountService } from "./auth/service.js";
import { BillingService } from "./billing/service.js";
import { relayConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { createHttpServer } from "./http/server.js";
import { RelayHub } from "./relay/hub.js";

async function bootstrap() {
  const db = await createDb();
  const accounts = new AccountService(db);
  const billing = new BillingService(db);
  const gateway = new AiGateway(accounts, billing);
  const server = createHttpServer(accounts, billing, gateway);
  const hub = new RelayHub(server, accounts);

  server.listen(relayConfig.port, relayConfig.host, () => {
    console.log(`🚀 [Cloud Relay] 启动成功 | HTTP: http://${relayConfig.host}:${relayConfig.port}`);
    console.log(`   桌面接入: ${relayConfig.publicUrl.replace(/^http/, "ws")}/v1/relay/agent?token=<deviceToken>`);
    console.log(`   手机/Web: ${relayConfig.publicUrl.replace(/^http/, "ws")}/v1/relay/client?token=<accessToken>`);
    console.log(`   云网关:   ${relayConfig.publicUrl}/v1/ai/chat/completions（OpenAI 兼容，Bearer 用户 token）`);
    if (!relayConfig.adminApiKey) {
      console.log("   ⚠️ 未配置 ADMIN_API_KEY：兑换码生成等管理端接口已关闭");
    }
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