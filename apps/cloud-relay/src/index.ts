import { AiGateway } from "./ai/gateway.js";
import { AccountService } from "./auth/service.js";
import { BillingService } from "./billing/service.js";
import { ChatService } from "./chat/service.js";
import { relayConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { createHttpServer } from "./http/server.js";
import { RemoteService } from "./remote/service.js";

async function bootstrap() {
  const db = await createDb();
  const accounts = new AccountService(db);
  const billing = new BillingService(db);
  const chat = new ChatService(db);
  const gateway = new AiGateway(billing, chat);
  const remote = new RemoteService(db);
  const { server } = createHttpServer(accounts, billing, gateway, remote, chat);

  server.listen(relayConfig.port, relayConfig.host, () => {
    console.log(`🚀 [Cloud Relay] 启动成功 | HTTP: http://${relayConfig.host}:${relayConfig.port}`);
    console.log(`   账号:     ${relayConfig.publicUrl}/v1/auth/*（邮箱验证码 / GitHub / Google）`);
    console.log(`   云网关:   ${relayConfig.publicUrl}/v1/ai/chat/completions（OpenAI 兼容，Bearer accessToken）`);
    console.log(`   远程操作: ${relayConfig.publicUrl}/v1/remote/ws（宿主 ↔ 客户端密文转发）`);
    if (!relayConfig.adminApiKey) {
      console.log("   ⚠️ 未配置 ADMIN_API_KEY：兑换码生成等管理端接口已关闭");
    }
  });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      server.close();
      void db.close().finally(() => process.exit(0));
    });
  }
}

bootstrap().catch((err) => {
  console.error("[Cloud Relay] 启动失败:", err);
  process.exit(1);
});