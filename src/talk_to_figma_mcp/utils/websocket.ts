import WebSocket from "ws";
import { v4 as uuidv4 } from "uuid";
import { logger } from "./logger";
import { serverUrl, defaultPort, WS_URL, reconnectInterval } from "../config/config";
import { CommandProgressUpdate, FigmaCommand, PendingRequest, ProgressMessage } from "../types";
import { normalizeAliasKey } from "./channel-aliases";

interface SocketAvailability {
  needsPluginConnection?: boolean;
  recommendedAction?: string;
}

interface SocketTarget {
  channel: string;
  alias?: string | null;
  aliasKey?: string | null;
  label?: string;
}

export interface SocketStatus {
  activePluginChannels?: string[];
  activePluginTargets?: SocketTarget[];
  channelDetails?: SocketTarget[];
  channelAliases?: Array<SocketTarget & { active?: boolean }>;
  lastPluginChannel?: string | null;
  lastPluginTarget?: SocketTarget | null;
  availability?: SocketAvailability;
}

const CONNECTION_TIMEOUT_MS = 10000;
const STATUS_TIMEOUT_MS = 5000;

let ws: WebSocket | null = null;
let currentChannel: string | null = null;
let connectPromise: Promise<void> | null = null;
let autoJoinPromise: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

const pendingRequests = new Map<string, PendingRequest>();

function getWebSocketUrl(port: number): string {
  return serverUrl === "localhost" ? `${WS_URL}:${port}` : WS_URL;
}

function getStatusUrl(port: number): string {
  if (serverUrl === "localhost") {
    return `http://127.0.0.1:${port}/status`;
  }

  return `https://${serverUrl}/status`;
}

function getAliasUrl(port: number): string {
  if (serverUrl === "localhost") {
    return `http://127.0.0.1:${port}/channels/alias`;
  }

  return `https://${serverUrl}/channels/alias`;
}

function clearReconnectTimer() {
  if (!reconnectTimer) {
    return;
  }

  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function rejectPendingRequests(error: Error) {
  for (const [id, request] of pendingRequests.entries()) {
    clearTimeout(request.timeout);
    request.reject(error);
    pendingRequests.delete(id);
  }
}

function scheduleReconnect(port: number) {
  if (reconnectTimer) {
    return;
  }

  const backoff = Math.min(
    30000,
    reconnectInterval * Math.pow(1.5, Math.floor(Math.random() * 5))
  );
  logger.info(`Attempting to reconnect in ${backoff / 1000} seconds...`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectToFigma(port).catch((error) => {
      logger.warn(`Reconnect attempt failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, backoff);
}

function handleSocketMessage(data: WebSocket.RawData) {
  try {
    const json = JSON.parse(data.toString()) as ProgressMessage;

    if (json.type === "progress_update") {
      const progressData = json.message.data as CommandProgressUpdate;
      const requestId = json.id || "";

      if (requestId && pendingRequests.has(requestId)) {
        const request = pendingRequests.get(requestId)!;
        request.lastActivity = Date.now();
        clearTimeout(request.timeout);
        request.timeout = setTimeout(() => {
          if (pendingRequests.has(requestId)) {
            logger.error(`Request ${requestId} timed out after extended period of inactivity`);
            pendingRequests.delete(requestId);
            request.reject(new Error("Request to Figma timed out"));
          }
        }, 120000);

        logger.info(
          `Progress update for ${progressData.commandType}: ${progressData.progress}% - ${progressData.message}`
        );

        if (progressData.status === "completed" && progressData.progress === 100) {
          logger.info(`Operation ${progressData.commandType} completed, waiting for final result`);
        }
      }
      return;
    }

    const response = json.message;
    logger.debug(`Received message: ${JSON.stringify(response)}`);

    if (response?.command) {
      return;
    }

    if (response?.id && pendingRequests.has(response.id)) {
      const request = pendingRequests.get(response.id)!;
      clearTimeout(request.timeout);

      const error = response.error ?? response.result?.error;
      if (error) {
        logger.error(`Error from Figma: ${error}`);
        request.reject(new Error(String(error)));
      } else {
        request.resolve(response.result ?? response);
      }

      pendingRequests.delete(response.id);
      return;
    }

    logger.info(`Received broadcast message: ${JSON.stringify(response)}`);
  } catch (error) {
    logger.error(`Error parsing message: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function ensureSocketOpen(port: number = defaultPort): Promise<void> {
  await connectToFigma(port);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma socket server");
  }
}

async function dispatchCommand(
  command: FigmaCommand,
  params: unknown = {},
  timeoutMs: number = 60000
): Promise<unknown> {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma socket server");
  }

  const requiresChannel = command !== "join";
  const targetChannel = command === "join" ? (params as { channel?: string }).channel : currentChannel;

  if (requiresChannel && !targetChannel) {
    throw new Error("Must join a channel before sending commands");
  }

  return new Promise((resolve, reject) => {
    const id = uuidv4();
    const request = {
      id,
      type: command === "join" ? "join" : "message",
      ...(command === "join" ? { channel: targetChannel } : { channel: currentChannel }),
      message: {
        id,
        command,
        params: {
          ...(params as Record<string, unknown>),
          commandId: id,
        },
      },
    };

    const timeout = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        logger.error(`Request ${id} to Figma timed out after ${timeoutMs / 1000} seconds`);
        reject(new Error("Request to Figma timed out"));
      }
    }, timeoutMs);

    pendingRequests.set(id, {
      resolve,
      reject,
      timeout,
      lastActivity: Date.now(),
    });

    logger.info(`Sending command to Figma: ${command}`);
    logger.debug(`Request details: ${JSON.stringify(request)}`);

    ws!.send(JSON.stringify(request), (error) => {
      if (!error) {
        return;
      }

      clearTimeout(timeout);
      pendingRequests.delete(id);
      reject(error);
    });
  });
}

export async function getSocketStatus(port: number = defaultPort): Promise<SocketStatus | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);

  try {
    const response = await fetch(getStatusUrl(port), {
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }

    return await response.json() as SocketStatus;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function resolveChannelFromStatus(status: SocketStatus | null, reference: string): string | null {
  const rawReference = reference.trim();
  if (!rawReference) {
    return null;
  }

  const targets = [
    ...(status?.activePluginTargets ?? []),
    ...(status?.channelDetails ?? []),
    ...(status?.channelAliases ?? []),
  ];

  const exactChannel = targets.find((target) => target.channel === rawReference);
  if (exactChannel) {
    return exactChannel.channel;
  }

  try {
    const aliasKey = normalizeAliasKey(rawReference);
    const aliasTarget = targets.find((target) => target.aliasKey === aliasKey);
    return aliasTarget?.channel ?? null;
  } catch {
    return null;
  }
}

async function resolveChannelReference(reference: string, port: number = defaultPort): Promise<string> {
  const status = await getSocketStatus(port);
  return resolveChannelFromStatus(status, reference) ?? reference;
}

export async function setChannelAlias(
  channel: string,
  alias: string,
  port: number = defaultPort
): Promise<SocketTarget> {
  const response = await fetch(getAliasUrl(port), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel, alias }),
  });

  const body = await response.json() as { binding?: SocketTarget; error?: string };
  if (!response.ok || !body.binding) {
    throw new Error(body.error ?? `Failed to bind channel alias: HTTP ${response.status}`);
  }

  return body.binding;
}

export async function clearChannelAlias(
  reference: string,
  port: number = defaultPort
): Promise<SocketTarget | null> {
  const response = await fetch(`${getAliasUrl(port)}?reference=${encodeURIComponent(reference)}`, {
    method: "DELETE",
  });

  const body = await response.json() as { binding?: SocketTarget | null; error?: string };
  if (!response.ok) {
    throw new Error(body.error ?? `Failed to clear channel alias: HTTP ${response.status}`);
  }

  return body.binding ?? null;
}

async function ensureActiveChannel(port: number = defaultPort): Promise<string> {
  if (currentChannel) {
    return currentChannel;
  }

  if (!autoJoinPromise) {
    autoJoinPromise = (async () => {
      const status = await getSocketStatus(port);
      const activeChannel = status?.activePluginChannels?.[0] ?? null;

      if (!activeChannel) {
        throw new Error(
          status?.availability?.recommendedAction ??
            "No active Figma plugin channel is connected. Open the Figma plugin and let it auto-connect."
        );
      }

      await joinChannel(activeChannel, port);
    })().finally(() => {
      autoJoinPromise = null;
    });
  }

  await autoJoinPromise;

  if (!currentChannel) {
    throw new Error("Failed to join an active Figma plugin channel");
  }

  return currentChannel;
}

export async function connectToFigma(port: number = defaultPort): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return;
  }

  if (connectPromise) {
    return connectPromise;
  }

  clearReconnectTimer();

  if (ws && (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED)) {
    ws.removeAllListeners();
    ws = null;
  }

  const wsUrl = getWebSocketUrl(port);
  logger.info(`Connecting to Figma socket server at ${wsUrl}...`);

  connectPromise = new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    ws = socket;

    let settled = false;
    const finishResolve = () => {
      if (settled) {
        return;
      }

      settled = true;
      connectPromise = null;
      resolve();
    };

    const finishReject = (error: Error) => {
      if (settled) {
        return;
      }

      settled = true;
      connectPromise = null;
      reject(error);
    };

    const connectionTimeout = setTimeout(() => {
      if (socket.readyState === WebSocket.CONNECTING) {
        logger.error("Connection to Figma timed out");
        socket.terminate();
        finishReject(new Error("Connection to Figma timed out"));
      }
    }, CONNECTION_TIMEOUT_MS);

    socket.on("open", () => {
      clearTimeout(connectionTimeout);
      logger.info("Connected to Figma socket server");
      currentChannel = null;
      finishResolve();
    });

    socket.on("message", (data) => {
      handleSocketMessage(data);
    });

    socket.on("error", (error) => {
      logger.error(`Socket error: ${error instanceof Error ? error.message : String(error)}`);
      if (socket.readyState !== WebSocket.OPEN) {
        finishReject(
          error instanceof Error ? error : new Error(String(error))
        );
      }
    });

    socket.on("close", (code, reasonBuffer) => {
      clearTimeout(connectionTimeout);
      const reason = reasonBuffer.toString() || "No reason provided";
      logger.info(`Disconnected from Figma socket server with code ${code} and reason: ${reason}`);

      if (ws === socket) {
        ws = null;
      }

      currentChannel = null;
      rejectPendingRequests(new Error(`Connection closed with code ${code}: ${reason}`));
      finishReject(new Error(`Connection closed with code ${code}: ${reason}`));
      scheduleReconnect(port);
    });
  });

  return connectPromise;
}

export async function joinChannel(channelName: string, port: number = defaultPort): Promise<void> {
  const resolvedChannel = await resolveChannelReference(channelName, port);
  if (currentChannel === resolvedChannel) {
    return;
  }

  await ensureSocketOpen(port);

  try {
    await dispatchCommand("join", { channel: resolvedChannel });
    currentChannel = resolvedChannel;
    await dispatchCommand("ping", {}, 12000);
    logger.info(`Joined channel: ${resolvedChannel}`);
  } catch (error) {
    currentChannel = null;
    logger.error(`Failed to join channel: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

export function getCurrentChannel(): string | null {
  return currentChannel;
}

export async function sendCommandToFigma(
  command: FigmaCommand,
  params: unknown = {},
  timeoutMs: number = 60000
): Promise<unknown> {
  await ensureSocketOpen();

  if (command !== "join") {
    await ensureActiveChannel();
  }

  return dispatchCommand(command, params, timeoutMs);
}
