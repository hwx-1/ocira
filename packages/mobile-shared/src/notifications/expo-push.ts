import Constants from "expo-constants";

function projectId(): string | undefined {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  const easConfig = (Constants as { easConfig?: { projectId?: string } }).easConfig;
  return extra?.eas?.projectId ?? easConfig?.projectId ?? process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
}

export async function fetchExpoToken(service: string, request: (id: string) => Promise<string>) {
  const id = projectId();
  if (!id) return { message: "未配置 EAS projectId" };
  try {
    return { token: await request(id), message: null };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { message: `离线推送暂不可用（${service}）：${reason}` };
  }
}
