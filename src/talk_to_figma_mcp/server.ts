#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { defaultPort, mcpHost, mcpPort, SERVER_CONFIG, transportMode } from "./config/config";
import { registerPrompts } from "./prompts";
import { registerTools } from "./tools";
import { logger } from "./utils/logger";
import { connectToFigma, getCurrentChannel, getSocketStatus } from "./utils/websocket";

type HttpSession = {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
};

const httpSessions = new Map<string, HttpSession>();
let httpServer: Server | null = null;
const httpIdleTtlMs = Number(process.env.FIGMA_MCP_HTTP_IDLE_TTL_MS || process.env.FIGMA_MCP_IDLE_TTL_MS || 0);
const httpIdleCheckMs = Number(process.env.FIGMA_MCP_IDLE_CHECK_MS || 30000);
let lastHttpActivityAt = Date.now();

function buildServer(): McpServer {
  const server = new McpServer(SERVER_CONFIG);
  registerTools(server);
  registerPrompts(server);
  return server;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown) {
  if (res.headersSent) {
    return;
  }

  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(payload));
}

function markHttpActivity() {
  lastHttpActivityAt = Date.now();
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buffer);
    size += buffer.length;

    if (size > 1024 * 1024) {
      throw new Error("Request body too large");
    }
  }

  if (chunks.length === 0) {
    return undefined;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function getStatusPayload() {
  return {
    status: "running",
    transport: transportMode === "http" ? "streamable-http" : "stdio",
    mcpHost,
    mcpPort,
    socketPort: defaultPort,
    currentChannel: getCurrentChannel(),
    sessionCount: httpSessions.size,
    sessions: Array.from(httpSessions.keys()),
    socketStatus: await getSocketStatus(defaultPort),
  };
}

async function createHttpSession(): Promise<HttpSession> {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sessionId) => {
      markHttpActivity();
      httpSessions.set(sessionId, { server, transport });
      logger.info(`HTTP MCP session initialized: ${sessionId}`);
    },
  });

  transport.onclose = () => {
    markHttpActivity();
    const sessionId = transport.sessionId;
    if (sessionId) {
      httpSessions.delete(sessionId);
      logger.info(`HTTP MCP session closed: ${sessionId}`);
    }

    void server.close().catch((error) => {
      logger.warn(`Failed to close MCP session cleanly: ${describeError(error)}`);
    });
  };

  transport.onerror = (error) => {
    logger.error(`HTTP MCP transport error: ${describeError(error)}`);
  };

  await server.connect(transport);
  return { server, transport };
}

async function handleMcpRequest(req: IncomingMessage, res: ServerResponse) {
  const sessionId = getHeaderValue(req.headers["mcp-session-id"]);
  let body: unknown;

  if (req.method === "POST") {
    try {
      body = await readJsonBody(req);
    } catch (error) {
      writeJson(res, 400, {
        jsonrpc: "2.0",
        error: {
          code: -32700,
          message: `Invalid request body: ${describeError(error)}`,
        },
        id: null,
      });
      return;
    }
  }

  let session = sessionId ? httpSessions.get(sessionId) : undefined;

  if (!session && !sessionId && req.method === "POST" && body && isInitializeRequest(body)) {
    session = await createHttpSession();
  }

  if (!session) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: No valid session ID provided",
      },
      id: null,
    });
    return;
  }

  await session.transport.handleRequest(req, res, body);
}

async function startStreamableHttpServer() {
  httpServer = createServer(async (req, res) => {
    markHttpActivity();
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, MCP-Session-Id, Last-Event-ID");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${mcpHost}:${mcpPort}`}`);

    try {
      if (url.pathname === "/healthz") {
        writeJson(res, 200, {
          status: "ok",
          transport: "streamable-http",
          mcpHost,
          mcpPort,
          socketPort: defaultPort,
          currentChannel: getCurrentChannel(),
          sessionCount: httpSessions.size,
          socketStatus: await getSocketStatus(defaultPort),
        });
        return;
      }

      if (url.pathname === "/status") {
        writeJson(res, 200, await getStatusPayload());
        return;
      }

      if (url.pathname !== "/mcp") {
        writeJson(res, 404, { error: "Not found" });
        return;
      }

      if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) {
        writeJson(res, 405, { error: `Method ${req.method} not allowed` });
        return;
      }

      await handleMcpRequest(req, res);
    } catch (error) {
      logger.error(`HTTP MCP request failed: ${describeError(error)}`);
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer!.once("error", reject);
    httpServer!.listen(mcpPort, mcpHost, () => {
      httpServer!.off("error", reject);
      resolve();
    });
  });

  logger.info(`FigmaMCP server running on streamable HTTP at http://${mcpHost}:${mcpPort}/mcp`);
  startHttpIdleWatcher();

  try {
    await connectToFigma(defaultPort);
  } catch (error) {
    logger.warn(`Could not connect to Figma initially: ${describeError(error)}`);
    logger.warn("Will connect lazily when the first command is sent");
  }
}

function startHttpIdleWatcher() {
  if (transportMode !== "http" || httpIdleTtlMs <= 0) {
    return;
  }

  logger.info(`HTTP MCP idle shutdown enabled after ${httpIdleTtlMs / 1000}s with no sessions or plugin channel`);
  setInterval(() => {
    if (httpSessions.size > 0 || Date.now() - lastHttpActivityAt < httpIdleTtlMs) {
      return;
    }

    void (async () => {
      const socketStatus = await getSocketStatus(defaultPort);
      if ((socketStatus?.activePluginChannels?.length ?? 0) > 0) {
        markHttpActivity();
        return;
      }

      logger.info("No HTTP MCP sessions or Figma plugin channel; exiting idle MCP process");
      await shutdown().catch(() => undefined);
      process.exit(0);
    })();
  }, httpIdleCheckMs).unref();
}

async function startStdioServer() {
  const server = buildServer();

  try {
    await connectToFigma(defaultPort);
  } catch (error) {
    logger.warn(`Could not connect to Figma initially: ${describeError(error)}`);
    logger.warn("Will connect lazily when the first command is sent");
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("FigmaMCP server running on stdio");
}

async function shutdown() {
  for (const session of httpSessions.values()) {
    await session.server.close().catch(() => undefined);
  }
  httpSessions.clear();

  if (!httpServer) {
    return;
  }

  await new Promise<void>((resolve) => {
    httpServer!.close(() => resolve());
  });
}

async function main() {
  try {
    if (transportMode === "http") {
      await startStreamableHttpServer();
    } else {
      await startStdioServer();
    }
  } catch (error) {
    logger.error(`Error starting FigmaMCP server: ${describeError(error)}`);
    process.exit(1);
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

main().catch((error) => {
  logger.error(`Error starting FigmaMCP server: ${describeError(error)}`);
  process.exit(1);
});
