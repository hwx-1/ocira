import { createRoot } from "react-dom/client";
import RootLayout from "../../../mobile/app/_layout";
import { fetch, RelaySocket } from "./transport";
import "./app.css";

// Install before mounting providers (including the cold launch notification
// and session restoration paths). No browser fallbacks for secrets or HTTP.
window.fetch = fetch as typeof window.fetch;
window.WebSocket = RelaySocket as unknown as typeof window.WebSocket;
const root = document.getElementById("root")!;
if (!window.ociraNative || typeof window.ociraNative.invoke !== "function") {
  root.textContent = "未连接鸿蒙系统服务，请重新启动 Ocira。";
} else {
  createRoot(root).render(<RootLayout />);
}
