// Injected by Playwright only. Never included by the offline renderer.
export function fixture({ loggedIn = false, streamChat = false, api = {}, secure = {}, prefs = {}, actions = {} } = {}) {
  const user = { id: "user-1", email: "test@example.com", displayName: "测试账号", emailVerified: true, createdAt: Date.now() };
  const session = {
    user, accessToken: "test-session", refreshToken: "test-refresh",
    accessExpiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 86400000
  };
  if (loggedIn) secure["myagent.cloud-session"] = JSON.stringify(session);
  const data = {
    "/v1/auth/oauth/providers": { providers: [{ id: "github" }, { id: "google" }] },
    "/v1/auth/email-code/login": session, "/v1/auth/me": user,
    "/v1/billing/overview": { plan: { id: "test", name: "测试套餐" }, balance: 10, planExpiresAt: null, usage30d: { requests: 2, credits: 1 } },
    "/v1/auth/oauth/desktop-start": { flowId: "one", authUrl: "https://example.com/oauth" },
    "/v1/auth/oauth/desktop-poll": { status: "success", session },
    "/v1/ai/models": { data: [{ id: "ocira-model", display_name: "Ocira Test", capabilities: ["vision"] }] },
    "/v1/ai/chat/completions": { choices: [{ message: { content: "离线测试回复" } }] },
    ...api
  };
  const history = window.calls = [];
  function handle(raw) {
    const { id, method, params } = JSON.parse(raw);
    history.push({ method, params });
    const reply = value => window.__ociraResolve(id, true, value);
    if (method === "scan" && window.mockLink) return reply(window.mockLink);
    if (method in actions) return reply(actions[method]);
    if (method.startsWith("secure.") || method.startsWith("prefs.")) {
      const storage = method.startsWith("secure.") ? secure : prefs;
      if (method.endsWith(".get")) return reply(storage[params.key] ?? null);
      if (method.endsWith(".set")) storage[params.key] = params.value;
      if (method.endsWith(".remove")) delete storage[params.key];
    }
    if (method === "http.start") {
      const { requestId, url } = params;
      if (streamChat && new URL(url).pathname === "/v1/ai/chat/completions") {
        reply({ status: 200, headers: { "content-type": "text/event-stream" } });
        const send = content => {
          const data = new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
          // Deliberately split inside non-ASCII text to exercise streaming UTF-8.
          const split = data.findIndex(byte => byte >= 224) + 1;
          for (const piece of [data.slice(0, split), data.slice(split)]) {
            const base64 = btoa(String.fromCharCode(...piece));
            window.__ociraEvent("http.data", { requestId, base64 });
          }
        };
        setTimeout(() => send("离线测试"), 40);
        setTimeout(() => { send("回复"); window.__ociraEvent("http.end", { requestId }); }, 150);
        return;
      }
      const path = new URL(url).pathname;
      const body = JSON.stringify(path === "/v1/remote/pairings/claim" && window.mockPairing ? window.mockPairing : data[path] ?? {});
      reply({ status: 200, headers: { "content-type": "application/json" } });
      const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(body)));
      window.__ociraEvent("http.data", { requestId, base64 });
      window.__ociraEvent("http.end", { requestId });
      return;
    }
    if (method.startsWith("permissions.")) return reply({ granted: true, canAskAgain: true });
    if (method.startsWith("pick.")) return reply([]);
    reply(null);
  }
  const chunks = {};
  window.ociraNative = {
    invoke: handle,
    chunk(id, piece, last) {
      chunks[id] = (chunks[id] ?? "") + piece;
      if (last) { handle(chunks[id]); delete chunks[id]; }
    }
  };
}
