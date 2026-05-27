#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { execSync, spawn } from "child_process";
import { fileURLToPath } from "url";
import bootstrapLib from "./native-bootstrap-lib.cjs";

const { collectBuildInputs, shouldBuild } = bootstrapLib;

const SOCKET_PORT = Number(process.env.FIGMA_MCP_SOCKET_PORT || 3055);
const MCP_PORT = Number(process.env.FIGMA_MCP_HTTP_PORT || 3846);
const SOCKET_STATUS_URL = `http://127.0.0.1:${SOCKET_PORT}/status`;
const MCP_HEALTH_URL = `http://127.0.0.1:${MCP_PORT}/healthz`;
const STARTUP_TIMEOUT_MS = Number(process.env.FIGMA_MCP_STARTUP_TIMEOUT_MS || 15000);
const POLL_INTERVAL_MS = Number(process.env.FIGMA_MCP_POLL_INTERVAL_MS || 1000);
const LOG_DIR = path.join(os.tmpdir(), "claude-talk-to-figma-mcp");
const SOCKET_LOG = path.join(LOG_DIR, `socket-${SOCKET_PORT}.log`);
const MCP_LOG = path.join(LOG_DIR, `mcp-${MCP_PORT}.log`);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DIST_SOCKET = path.join(REPO_ROOT, "dist", "socket.js");
const DIST_MCP = path.join(REPO_ROOT, "dist", "talk_to_figma_mcp", "server.js");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function waitFor(predicate, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

function ensureLogDir() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function ensureBuilt() {
  if (!shouldBuild({
    distFiles: [DIST_SOCKET, DIST_MCP],
    sourceFiles: collectBuildInputs(REPO_ROOT),
  })) {
    return;
  }

  const hasBun = (() => {
    try {
      execSync("bun --version", { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  const command = hasBun ? "bun" : "npm";
  const args = ["run", "build"];
  execSync([command, ...args].join(" "), {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

function spawnDetached(command, args, logFile, env = {}) {
  ensureLogDir();
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    detached: true,
    env: {
      ...process.env,
      FIGMA_MCP_IDLE_TTL_MS: process.env.FIGMA_MCP_IDLE_TTL_MS || "600000",
      ...env,
    },
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
}

function startSocketDetached() {
  try {
    execSync("bun --version", { stdio: "ignore" });
  } catch {
    throw new Error("Bun is required to run the Figma socket server");
  }

  spawnDetached("bun", ["run", "dist/socket.js"], SOCKET_LOG, {
    FIGMA_SOCKET_PORT: process.env.FIGMA_SOCKET_PORT || String(SOCKET_PORT),
  });
}

function startMcpDetached() {
  spawnDetached(process.execPath, [
    "dist/talk_to_figma_mcp/server.js",
    "--transport=http",
    "--host=127.0.0.1",
    `--mcp-port=${MCP_PORT}`,
    `--port=${SOCKET_PORT}`,
  ], MCP_LOG, {
    FIGMA_MCP_HTTP_IDLE_TTL_MS: process.env.FIGMA_MCP_HTTP_IDLE_TTL_MS || process.env.FIGMA_MCP_IDLE_TTL_MS || "600000",
  });
}

async function main() {
  ensureBuilt();

  let socketStatus = await getJson(SOCKET_STATUS_URL);
  if (!socketStatus) {
    startSocketDetached();
    socketStatus = await waitFor(() => getJson(SOCKET_STATUS_URL), STARTUP_TIMEOUT_MS);
    if (!socketStatus) {
      process.stderr.write(`Socket did not become healthy within ${STARTUP_TIMEOUT_MS}ms.\n`);
      process.stderr.write(`Check ${SOCKET_LOG} for startup errors.\n`);
      process.exit(1);
    }
  }

  let mcpHealth = await getJson(MCP_HEALTH_URL);
  if (!mcpHealth) {
    startMcpDetached();
    mcpHealth = await waitFor(() => getJson(MCP_HEALTH_URL), STARTUP_TIMEOUT_MS);
    if (!mcpHealth) {
      process.stderr.write(`Native MCP server did not become healthy within ${STARTUP_TIMEOUT_MS}ms.\n`);
      process.stderr.write(`Check ${MCP_LOG} for startup errors.\n`);
      process.exit(1);
    }
  }

  const lines = [
    `Socket ready: ${SOCKET_STATUS_URL}`,
    `Native MCP ready: http://127.0.0.1:${MCP_PORT}/mcp`,
  ];

  const activeChannel = socketStatus.activePluginChannels?.[0] || null;
  if (activeChannel) {
    lines.push(`Active plugin channel: ${activeChannel}`);
  } else if (socketStatus.availability?.recommendedAction) {
    lines.push(socketStatus.availability.recommendedAction);
  }

  lines.push(`Socket log: ${SOCKET_LOG}`);
  lines.push(`MCP log: ${MCP_LOG}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error) => {
  process.stderr.write(`native:bootstrap failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
