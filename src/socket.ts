import { Server, ServerWebSocket } from "bun";
import { existsSync } from "fs";
import {
  bindChannelAlias,
  getChannelAlias,
  getChannelAliasSummary,
  loadChannelAliasRegistry,
  saveChannelAliasRegistry,
  unbindChannelAlias,
} from "./talk_to_figma_mcp/utils/channel-aliases";

// Enhanced logging system
const logger = {
  info: (message: string, ...args: any[]) => {
    console.log(`[INFO] ${message}`, ...args);
  },
  debug: (message: string, ...args: any[]) => {
    console.log(`[DEBUG] ${message}`, ...args);
  },
  warn: (message: string, ...args: any[]) => {
    console.warn(`[WARN] ${message}`, ...args);
  },
  error: (message: string, ...args: any[]) => {
    console.error(`[ERROR] ${message}`, ...args);
  }
};

const IDLE_TTL_MS = Number(process.env.FIGMA_MCP_IDLE_TTL_MS || 0);
const IDLE_CHECK_MS = Number(process.env.FIGMA_MCP_IDLE_CHECK_MS || 30000);

// Plain ws:// port — Figma Desktop and the Node MCP bridge connect here.
const SOCKET_PORT = Number(process.env.FIGMA_SOCKET_PORT || process.env.FIGMA_MCP_SOCKET_PORT || 3055);
// Separate wss:// port — only used when TLS is configured. The Figma *web app*
// runs the plugin iframe on https://www.figma.com, so it cannot open an insecure
// ws:// to localhost (mixed content + Chrome Private Network Access). We add a
// SECOND listener here serving wss://, sharing all channel state with the ws://
// listener so a browser client and the bridge still meet on the same channel.
// The ws:// listener is left untouched, so Desktop and the bridge (which do not
// trust the local mkcert CA) keep working with zero changes.
const SOCKET_WSS_PORT = Number(process.env.FIGMA_SOCKET_WSS_PORT || process.env.FIGMA_MCP_SOCKET_WSS_PORT || 3056);

function resolveTls(): { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> } | undefined {
  const certsDir = `${process.env.HOME || "."}/.config/lvn-agent/figma-ws/certs`;
  const certPath = process.env.FIGMA_SOCKET_TLS_CERT || `${certsDir}/localhost.pem`;
  const keyPath = process.env.FIGMA_SOCKET_TLS_KEY || `${certsDir}/localhost-key.pem`;
  if (existsSync(certPath) && existsSync(keyPath)) {
    return { cert: Bun.file(certPath), key: Bun.file(keyPath) };
  }
  return undefined;
}
const tlsOptions = resolveTls();

// Store clients by channel
const channels = new Map<string, Set<ServerWebSocket<any>>>();
const announcedPluginChannels = new Set<string>();
const pluginClientsByChannel = new Map<string, Set<ServerWebSocket<any>>>();
const channelAliases = loadChannelAliasRegistry();
let lastPluginChannel: string | null = null;
let lastActivityAt = Date.now();

// Keep track of channel statistics
const stats = {
  totalConnections: 0,
  activeConnections: 0,
  messagesSent: 0,
  messagesReceived: 0,
  errors: 0
};

function getChannelSummaries() {
  return Array.from(channels.entries()).map(([name, clients]) => ({
    name,
    alias: getChannelAlias(channelAliases, name)?.alias ?? null,
    aliasKey: getChannelAlias(channelAliases, name)?.aliasKey ?? null,
    clientCount: clients.size
  }));
}

function getDetailedChannelSummaries() {
  return Array.from(channels.entries()).map(([name, clients]) => {
    const pluginClientCount = pluginClientsByChannel.get(name)?.size || 0;
    const alias = getChannelAlias(channelAliases, name);
    return {
      name,
      alias: alias?.alias ?? null,
      aliasKey: alias?.aliasKey ?? null,
      clientCount: clients.size,
      pluginClientCount,
      bridgeClientCount: Math.max(0, clients.size - pluginClientCount)
    };
  });
}

function getActivePluginChannels() {
  return Array.from(pluginClientsByChannel.entries())
    .filter(([, clients]) => clients.size > 0)
    .map(([name]) => name);
}

function getActivePluginTargets() {
  return getActivePluginChannels().map((channel) => {
    const alias = getChannelAlias(channelAliases, channel);
    return {
      channel,
      alias: alias?.alias ?? null,
      aliasKey: alias?.aliasKey ?? null,
      label: alias?.alias ?? channel,
    };
  });
}

function getLastPluginTarget() {
  if (!lastPluginChannel) {
    return null;
  }

  const alias = getChannelAlias(channelAliases, lastPluginChannel);
  return {
    channel: lastPluginChannel,
    alias: alias?.alias ?? null,
    aliasKey: alias?.aliasKey ?? null,
    label: alias?.alias ?? lastPluginChannel,
  };
}

function getAvailability() {
  const activePluginChannels = getActivePluginChannels();
  const pluginConnected = activePluginChannels.length > 0;

  return {
    socketHealthy: true,
    pluginConnected,
    needsPluginConnection: !pluginConnected,
    recommendedAction: pluginConnected
      ? "Native Figma plugin channel is connected."
      : "Open the Figma plugin. Native auto-connect should reconnect it to the socket automatically."
  };
}

function markActivity() {
  lastActivityAt = Date.now();
}

function persistChannelAliases() {
  saveChannelAliasRegistry(channelAliases);
}

function removeClientFromChannels(ws: ServerWebSocket<any>, clientId: string, reason: string) {
  channels.forEach((clients, channelName) => {
    if (clients.delete(ws)) {
      logger.debug(`Removed client ${clientId} from channel ${channelName} due to ${reason}`);
      if (clients.size === 0) {
        channels.delete(channelName);
        logger.debug(`Deleted empty channel: ${channelName}`);
      }
    }
  });

  pluginClientsByChannel.forEach((clients, channelName) => {
    if (clients.delete(ws)) {
      logger.debug(`Removed plugin client ${clientId} from channel ${channelName} due to ${reason}`);
      if (clients.size === 0) {
        pluginClientsByChannel.delete(channelName);
        logger.debug(`Deleted empty plugin channel: ${channelName}`);
      }
    }
  });
}

function announcePluginChannel(channelName: string) {
  if (announcedPluginChannels.has(channelName)) {
    return;
  }

  announcedPluginChannels.add(channelName);
  lastPluginChannel = channelName;

  logger.info(`Plugin channel ready: ${channelName}`);
  // Plain output makes the channel easy to capture from `bun run socket`.
  console.log(`CHANNEL_ID=${channelName}`);
}

function handleConnection(ws: ServerWebSocket<any>) {
  // Track connection statistics
  markActivity();
  stats.totalConnections++;
  stats.activeConnections++;
  
  // Assign a unique client ID for better tracking
  const clientId = `client_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  ws.data = { clientId };
  
  // Don't add to clients immediately - wait for channel join
  logger.info(`New client connected: ${clientId}`);

  // Send welcome message to the new client
  try {
    ws.send(JSON.stringify({
      type: "system",
      message: "Please join a channel to start communicating with Figma",
    }));
  } catch (error) {
    logger.error(`Failed to send welcome message to client ${clientId}:`, error);
    stats.errors++;
  }

}

// Shared handlers — spread into both the ws:// and wss:// listeners so they
// operate on the same module-scoped channel state.
const baseHandlers = {
  // uncomment to allow connections in windows wsl: hostname: "0.0.0.0"
  async fetch(req: Request, server: Server<any>) {
    const url = new URL(req.url);
    
    // Log incoming requests
    logger.debug(`Received ${req.method} request to ${url.pathname}`);
    
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          // Chrome Private Network Access: a public-origin (https://figma.com)
          // request to loopback fires a preflight that must be granted explicitly.
          "Access-Control-Allow-Private-Network": "true",
        },
      });
    }

    // Handle status endpoint
    if (url.pathname === "/status") {
      const activePluginChannels = getActivePluginChannels();
      return new Response(JSON.stringify({
        status: "running",
        uptime: process.uptime(),
        stats,
        lastPluginChannel,
        lastPluginTarget: getLastPluginTarget(),
        channels: getChannelSummaries(),
        channelDetails: getDetailedChannelSummaries(),
        channelAliases: getChannelAliasSummary(channelAliases, activePluginChannels),
        activePluginChannels,
        activePluginTargets: getActivePluginTargets(),
        availability: getAvailability()
      }), {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    if (url.pathname === "/channels/alias" && req.method === "POST") {
      try {
        const body = await req.json() as { channel?: unknown; alias?: unknown };
        if (typeof body.channel !== "string" || typeof body.alias !== "string") {
          return new Response(JSON.stringify({
            error: "Expected JSON body with string channel and alias",
          }), {
            status: 400,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          });
        }

        const binding = bindChannelAlias(channelAliases, body.channel, body.alias);
        persistChannelAliases();
        markActivity();

        return new Response(JSON.stringify({
          ok: true,
          binding,
          target: {
            channel: binding.channel,
            alias: binding.alias,
            aliasKey: binding.aliasKey,
            label: binding.alias,
          },
        }), {
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        });
      } catch (error) {
        return new Response(JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }), {
          status: 400,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
    }

    if (url.pathname === "/channels/alias" && req.method === "DELETE") {
      try {
        const reference = url.searchParams.get("reference") || "";
        const binding = unbindChannelAlias(channelAliases, reference);
        persistChannelAliases();
        markActivity();

        return new Response(JSON.stringify({
          ok: true,
          binding,
        }), {
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        });
      } catch (error) {
        return new Response(JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }), {
          status: 400,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
    }

    // Handle WebSocket upgrade
    try {
      const success = server.upgrade(req, {
        headers: {
          "Access-Control-Allow-Origin": "*",
        },
      });

      if (success) {
        return; // Upgraded to WebSocket
      }
    } catch (error) {
      logger.error("Failed to upgrade WebSocket connection:", error);
      stats.errors++;
      return new Response("Failed to upgrade to WebSocket", { status: 500 });
    }

    // Return response for non-WebSocket requests
    return new Response("Claude to Figma WebSocket server running. Try connecting with a WebSocket client.", {
      headers: {
        "Content-Type": "text/plain",
        "Access-Control-Allow-Origin": "*",
      },
    });
  },
  websocket: {
    open: handleConnection,
    message(ws: ServerWebSocket<any>, message: string | Buffer) {
      try {
        markActivity();
        stats.messagesReceived++;
        const clientId = ws.data?.clientId || "unknown";
        
        logger.debug(`Received message from client ${clientId}:`, typeof message === 'string' ? message : '<binary>');
        const data = JSON.parse(message as string);

        if (data.type === "join") {
          const channelName = data.channel;
          if (!channelName || typeof channelName !== "string") {
            logger.warn(`Client ${clientId} attempted to join without a valid channel name`);
            ws.send(JSON.stringify({
              type: "error",
              message: "Channel name is required"
            }));
            stats.messagesSent++;
            return;
          }

          // Create channel if it doesn't exist
          if (!channels.has(channelName)) {
            logger.info(`Creating new channel: ${channelName}`);
            channels.set(channelName, new Set());
          }

          // Add client to channel
          const channelClients = channels.get(channelName)!;
          channelClients.add(ws);
          logger.info(`Client ${clientId} joined channel: ${channelName}`);

          // The plugin emits a bare join payload; the MCP bridge sends a wrapped command.
          if (!data.message) {
            if (!pluginClientsByChannel.has(channelName)) {
              pluginClientsByChannel.set(channelName, new Set());
            }
            pluginClientsByChannel.get(channelName)!.add(ws);
            announcePluginChannel(channelName);
          }

          // Notify client they joined successfully
          try {
            const alias = getChannelAlias(channelAliases, channelName);
            ws.send(JSON.stringify({
              type: "system",
              message: `Joined channel: ${channelName}`,
              channel: channelName,
              alias: alias?.alias ?? null,
              aliasKey: alias?.aliasKey ?? null,
            }));
            stats.messagesSent++;

            ws.send(JSON.stringify({
              type: "system",
              message: {
                id: data.id,
                result: "Connected to channel: " + channelName,
              },
              channel: channelName,
              alias: alias?.alias ?? null,
              aliasKey: alias?.aliasKey ?? null,
            }));
            stats.messagesSent++;
            
            logger.debug(`Connection confirmation sent to client ${clientId} for channel ${channelName}`);
          } catch (error) {
            logger.error(`Failed to send join confirmation to client ${clientId}:`, error);
            stats.errors++;
          }

          // Notify other clients in channel
          try {
            let notificationCount = 0;
            channelClients.forEach((client) => {
              if (client !== ws && client.readyState === WebSocket.OPEN) {
                client.send(JSON.stringify({
                  type: "system",
                  message: "A new client has joined the channel",
                  channel: channelName
                }));
                stats.messagesSent++;
                notificationCount++;
              }
            });
            if (notificationCount > 0) {
              logger.debug(`Notified ${notificationCount} other clients in channel ${channelName}`);
            }
          } catch (error) {
            logger.error(`Error notifying channel about new client:`, error);
            stats.errors++;
          }
          
          return;
        }

        // Handle regular messages
        if (data.type === "message") {
          const channelName = data.channel;
          if (!channelName || typeof channelName !== "string") {
            logger.warn(`Client ${clientId} sent message without a valid channel name`);
            ws.send(JSON.stringify({
              type: "error",
              message: "Channel name is required"
            }));
            stats.messagesSent++;
            return;
          }

          const channelClients = channels.get(channelName);
          if (!channelClients || !channelClients.has(ws)) {
            logger.warn(`Client ${clientId} attempted to send to channel ${channelName} without joining first`);
            ws.send(JSON.stringify({
              type: "error",
              message: "You must join the channel first"
            }));
            stats.messagesSent++;
            return;
          }

          // Broadcast to all clients in the channel
          try {
            let broadcastCount = 0;
            channelClients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN) {
                logger.debug(`Broadcasting message to client in channel ${channelName}`);
                client.send(JSON.stringify({
                  type: "broadcast",
                  message: data.message,
                  sender: client === ws ? "You" : "User",
                  channel: channelName
                }));
                stats.messagesSent++;
                broadcastCount++;
              }
            });
            logger.info(`Broadcasted message to ${broadcastCount} clients in channel ${channelName}`);
          } catch (error) {
            logger.error(`Error broadcasting message to channel ${channelName}:`, error);
            stats.errors++;
          }
        }
        
        // Handle progress updates
        if (data.type === "progress_update") {
          const channelName = data.channel;
          if (!channelName || typeof channelName !== "string") {
            logger.warn(`Client ${clientId} sent progress update without a valid channel name`);
            return;
          }

          const channelClients = channels.get(channelName);
          if (!channelClients) {
            logger.warn(`Progress update for non-existent channel: ${channelName}`);
            return;
          }

          logger.debug(`Progress update for command ${data.id} in channel ${channelName}: ${data.message?.data?.status || 'unknown'} - ${data.message?.data?.progress || 0}%`);
          
          // Broadcast progress update to all clients in the channel
          try {
            channelClients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN) {
                client.send(JSON.stringify(data));
                stats.messagesSent++;
              }
            });
          } catch (error) {
            logger.error(`Error broadcasting progress update:`, error);
            stats.errors++;
          }
        }
        
      } catch (err) {
        stats.errors++;
        logger.error("Error handling message:", err);
        try {
          // Send error back to client
          ws.send(JSON.stringify({
            type: "error",
            message: "Error processing your message: " + (err instanceof Error ? err.message : String(err))
          }));
          stats.messagesSent++;
        } catch (sendError) {
          logger.error("Failed to send error message to client:", sendError);
        }
      }
    },
    close(ws: ServerWebSocket<any>, code: number, reason: string) {
      markActivity();
      const clientId = ws.data?.clientId || "unknown";
      logger.info(`WebSocket closed for client ${clientId}: Code ${code}, Reason: ${reason || 'No reason provided'}`);

      removeClientFromChannels(ws, clientId, "connection close");
      stats.activeConnections = Math.max(0, stats.activeConnections - 1);
    },
    drain(ws: ServerWebSocket<any>) {
      const clientId = ws.data?.clientId || "unknown";
      logger.debug(`WebSocket backpressure relieved for client ${clientId}`);
    }
  }
};

const wsServer = Bun.serve({ port: SOCKET_PORT, ...(baseHandlers as any) });
logger.info(`Claude to Figma ws:// server running on ws://localhost:${wsServer.port} (Figma Desktop + MCP bridge)`);
logger.info(`Status endpoint available at http://localhost:${wsServer.port}/status`);

let wssServer: ReturnType<typeof Bun.serve> | undefined;
if (tlsOptions) {
  wssServer = Bun.serve({ port: SOCKET_WSS_PORT, tls: tlsOptions, ...(baseHandlers as any) });
  logger.info(`TLS enabled: wss://localhost:${wssServer.port} (Figma web app / browser)`);
} else {
  logger.info("TLS not configured (no cert at ~/.config/lvn-agent/figma-ws/certs) — web-app/browser path disabled; run figma-ws/setup.sh to enable wss://");
}

if (IDLE_TTL_MS > 0) {
  logger.info(`Idle shutdown enabled after ${IDLE_TTL_MS / 1000}s with no socket clients`);
  setInterval(() => {
    if (stats.activeConnections > 0 || channels.size > 0) {
      return;
    }

    if (Date.now() - lastActivityAt < IDLE_TTL_MS) {
      return;
    }

    logger.info("No active Figma socket clients; exiting idle socket process");
    process.exit(0);
  }, IDLE_CHECK_MS).unref();
}

// Print server stats every 5 minutes
setInterval(() => {
  logger.info("Server stats:", {
    channels: channels.size,
    ...stats
  });
}, 5 * 60 * 1000);
