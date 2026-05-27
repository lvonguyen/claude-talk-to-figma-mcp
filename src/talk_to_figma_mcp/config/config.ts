import { z } from "zod";

// Argumentos de línea de comandos
const args = process.argv.slice(2);
const serverArg = args.find(arg => arg.startsWith('--server='));
const portArg = args.find(arg => arg.startsWith('--port='));
const mcpPortArg = args.find(arg => arg.startsWith('--mcp-port='));
const hostArg = args.find(arg => arg.startsWith('--host='));
const transportArg = args.find(arg => arg.startsWith('--transport='));
const reconnectArg = args.find(arg => arg.startsWith('--reconnect-interval='));

function parseNumberArg(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value.split('=')[1] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Configuración de conexión extraída de argumentos CLI
export const serverUrl = serverArg ? serverArg.split('=')[1] : 'localhost';
export const defaultPort = parseNumberArg(portArg, 3055);
export const mcpPort = parseNumberArg(mcpPortArg, 3846);
export const mcpHost = hostArg ? hostArg.split('=')[1] : '127.0.0.1';
export const reconnectInterval = parseNumberArg(reconnectArg, 2000);
export const transportMode = z.enum(["stdio", "http"]).catch("stdio").parse(
  transportArg ? transportArg.split('=')[1] : process.env.FIGMA_MCP_TRANSPORT ?? "stdio"
);

// URL de WebSocket basada en el servidor (WS para localhost, WSS para remoto)
export const WS_URL = serverUrl === 'localhost' ? `ws://${serverUrl}` : `wss://${serverUrl}`;

// Configuración del servidor MCP
export const SERVER_CONFIG = {
  name: "ClaudeTalkToFigmaMCP",
  description: "Claude MCP Plugin for Figma",
  version: "0.4.0",
};
