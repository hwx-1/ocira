#!/usr/bin/env node
import React from "react";
import { render } from "ink";
import { App } from "./App.js";

const wsUrl = process.env.DAEMON_WS_URL || "ws://127.0.0.1:9527";
const workspace = process.env.AGENT_WORKSPACE || process.cwd();
const isolation = process.env.AGENT_ISOLATION?.trim() || undefined;
if (isolation !== undefined && isolation !== "local" && isolation !== "worktree") {
  throw new Error("AGENT_ISOLATION 只能是 local 或 worktree");
}
const initialPrompt = process.argv.slice(2).join(" ").trim() || undefined;

render(<App wsUrl={wsUrl} workspace={workspace} isolation={isolation} initialPrompt={initialPrompt} />);
