#!/usr/bin/env node
import React from "react";
import { render } from "ink";
import { App } from "./App.js";

const wsUrl = process.env.DAEMON_WS_URL || "ws://127.0.0.1:9527";
const workspace = process.env.AGENT_WORKSPACE || process.cwd();
const initialPrompt = process.argv.slice(2).join(" ").trim() || undefined;

render(<App wsUrl={wsUrl} workspace={workspace} initialPrompt={initialPrompt} />);
