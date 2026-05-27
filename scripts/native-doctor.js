#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";

const SOCKET_PORT = Number(process.env.FIGMA_MCP_SOCKET_PORT || 3055);
const MCP_PORT = Number(process.env.FIGMA_MCP_HTTP_PORT || 3846);
const SOCKET_STATUS_URL = `http://127.0.0.1:${SOCKET_PORT}/status`;
const MCP_STATUS_URL = `http://127.0.0.1:${MCP_PORT}/status`;
const CLAUDE_CONFIG_PATH = path.join(os.homedir(), ".claude.json");
const EXPECTED_FIGMA_CREATE_CONFIG = {
  type: "http",
  url: `http://127.0.0.1:${MCP_PORT}/mcp`,
};
const REQUIRE_CLAUDE_CONFIG = process.env.FIGMA_MCP_REQUIRE_CLAUDE_CONFIG === "1";

async function getJson(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

function readClaudeConfig() {
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_CONFIG_PATH, "utf8"));
  } catch {
    return null;
  }
}

function printState(label, ok, detail) {
  process.stdout.write(`${ok ? "[ok]" : "[!]" } ${label}: ${detail}\n`);
}

async function main() {
  let hasProblem = false;
  const socketStatus = await getJson(SOCKET_STATUS_URL);
  const mcpStatus = await getJson(MCP_STATUS_URL);
  const claudeConfig = readClaudeConfig();
  const figmaCreateConfig =
    claudeConfig?.mcpServers?.["figma-create"] ??
    claudeConfig?.mcpServers?.["ClaudeTalkToFigma"] ??
    null;

  if (socketStatus) {
    printState("socket", true, SOCKET_STATUS_URL);
  } else {
    hasProblem = true;
    printState("socket", false, `not reachable at ${SOCKET_STATUS_URL}`);
  }

  if (mcpStatus) {
    printState("native mcp", true, EXPECTED_FIGMA_CREATE_CONFIG.url);
  } else {
    hasProblem = true;
    printState("native mcp", false, `not reachable at ${MCP_STATUS_URL}`);
  }

  if (!figmaCreateConfig) {
    if (REQUIRE_CLAUDE_CONFIG) {
      hasProblem = true;
      printState("claude config", false, `expected ${JSON.stringify(EXPECTED_FIGMA_CREATE_CONFIG)}`);
    } else {
      printState("claude config", true, "figma-create is not configured; optional cold-start posture is allowed");
    }
  } else if (
    figmaCreateConfig?.type === EXPECTED_FIGMA_CREATE_CONFIG.type &&
    figmaCreateConfig?.url === EXPECTED_FIGMA_CREATE_CONFIG.url
  ) {
    printState("claude config", true, "figma-create points at the native HTTP endpoint");
  } else {
    hasProblem = true;
    printState("claude config", false, `expected ${JSON.stringify(EXPECTED_FIGMA_CREATE_CONFIG)}`);
  }

  const activeChannel = socketStatus?.activePluginChannels?.[0] || null;
  if (activeChannel) {
    printState("plugin channel", true, activeChannel);
  } else if (socketStatus?.availability?.recommendedAction) {
    printState("plugin channel", true, socketStatus.availability.recommendedAction);
  }

  process.exit(hasProblem ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`native:doctor failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
