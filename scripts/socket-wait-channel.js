#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const PORT = Number(process.env.FIGMA_MCP_SOCKET_PORT || 3055);
const STATUS_URL = `http://127.0.0.1:${PORT}/status`;
const SOCKET_STARTUP_TIMEOUT_MS = Number(process.env.FIGMA_MCP_SOCKET_STARTUP_TIMEOUT_MS || 15000);
const CHANNEL_TIMEOUT_MS = Number(process.env.FIGMA_MCP_CHANNEL_TIMEOUT_MS || 120000);
const POLL_INTERVAL_MS = Number(process.env.FIGMA_MCP_POLL_INTERVAL_MS || 1000);
const LOG_DIR = path.join(os.tmpdir(), "claude-talk-to-figma-mcp");
const LOG_FILE = path.join(LOG_DIR, `socket-${PORT}.log`);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getStatus() {
  try {
    const response = await fetch(STATUS_URL);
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

function startSocketDetached() {
  ensureLogDir();

  const logFd = fs.openSync(LOG_FILE, "a");
  const runtime = process.versions.bun ? process.execPath : "bun";
  const child = spawn(runtime, ["run", "dist/socket.js"], {
    cwd: REPO_ROOT,
    detached: true,
    env: {
      ...process.env,
      FIGMA_SOCKET_PORT: process.env.FIGMA_SOCKET_PORT || String(PORT),
    },
    stdio: ["ignore", logFd, logFd],
  });

  child.unref();
}

function printTimeoutHelp(status) {
  const lines = [
    `Timed out waiting for a Figma plugin channel after ${CHANNEL_TIMEOUT_MS}ms.`,
    `Socket status: ${STATUS_URL}`,
    `Socket log: ${LOG_FILE}`,
  ];

  if (status?.availability?.needsPluginConnection) {
    lines.push("Socket is healthy, but no native Figma plugin channel is connected.");
  }

  if (status?.availability?.recommendedAction) {
    lines.push(status.availability.recommendedAction);
  } else {
    lines.push("Open the Figma plugin and click Connect, then rerun this helper.");
  }

  process.stderr.write(`${lines.join("\n")}\n`);
}

async function main() {
  let status = await getStatus();
  if (!status) {
    startSocketDetached();
    status = await waitFor(getStatus, SOCKET_STARTUP_TIMEOUT_MS);
    if (!status) {
      process.stderr.write(`Socket did not become healthy within ${SOCKET_STARTUP_TIMEOUT_MS}ms.\n`);
      process.stderr.write(`Check ${LOG_FILE} for startup errors.\n`);
      process.exit(1);
    }
  }

  const activeChannel = status.activePluginChannels?.[0] || null;
  if (activeChannel) {
    process.stdout.write(`${activeChannel}\n`);
    return;
  }

  const channel = await waitFor(async () => {
    const nextStatus = await getStatus();
    return nextStatus?.activePluginChannels?.[0] || null;
  }, CHANNEL_TIMEOUT_MS);

  if (!channel) {
    const finalStatus = await getStatus();
    printTimeoutHelp(finalStatus);
    process.exit(1);
  }

  process.stdout.write(`${channel}\n`);
}

main().catch((error) => {
  process.stderr.write(`socket:wait-channel failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
