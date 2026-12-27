import React from "react";
import ReactDOM from "react-dom/client";
import { installMockDaemon } from "./mock-daemon";
import { App } from "../App";
import "../styles/tailwind.css";
import "../styles/codex.css";
import "../styles/surface-system.css";
import "../styles/desktop.css";

installMockDaemon();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);