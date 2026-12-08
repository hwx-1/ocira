/**
 * 已废弃：纯对话推理已按「核壳分离基线」迁移至 Daemon 模型池。
 * 客户端请改用 WebSocket JSON-RPC：chat.send / chat.cancel + chat.delta / chat.done / chat.error 事件。
 * 保留此路由仅作为迁移说明，避免旧客户端静默打到错误的直连通道。
 */
export async function POST() {
  return Response.json(
    {
      error: "此接口已下线：对话推理统一经桌面端 Daemon 模型池路由，请使用 WebSocket RPC chat.send（见 apps/web/src/lib/use-daemon-chat.ts）"
    },
    { status: 410 }
  );
}