import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ChannelAliasBinding {
  channel: string;
  alias: string;
  aliasKey: string;
}

export interface ChannelAliasSummary extends ChannelAliasBinding {
  active: boolean;
}

export interface UnboundChannelAliasSummary {
  channel: string;
  alias: null;
  aliasKey: null;
  active: boolean;
}

export interface ChannelAliasRegistry {
  byChannel: Map<string, ChannelAliasBinding>;
  byAliasKey: Map<string, string>;
}

export function normalizeAliasKey(alias: string): string {
  const key = alias
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  if (!key) {
    throw new Error("Alias must contain at least one letter or number");
  }

  return key;
}

export function createChannelAliasRegistry(bindings: ChannelAliasBinding[] = []): ChannelAliasRegistry {
  const registry: ChannelAliasRegistry = {
    byChannel: new Map(),
    byAliasKey: new Map(),
  };

  for (const binding of bindings) {
    bindChannelAlias(registry, binding.channel, binding.alias);
  }

  return registry;
}

export function bindChannelAlias(
  registry: ChannelAliasRegistry,
  channel: string,
  alias: string
): ChannelAliasBinding {
  const channelName = channel.trim();
  if (!channelName) {
    throw new Error("Channel is required");
  }

  const aliasName = alias.trim();
  const aliasKey = normalizeAliasKey(aliasName);

  const existingForChannel = registry.byChannel.get(channelName);
  if (existingForChannel) {
    registry.byAliasKey.delete(existingForChannel.aliasKey);
  }

  const previousChannel = registry.byAliasKey.get(aliasKey);
  if (previousChannel && previousChannel !== channelName) {
    registry.byChannel.delete(previousChannel);
  }

  const binding = {
    channel: channelName,
    alias: aliasName,
    aliasKey,
  };

  registry.byChannel.set(channelName, binding);
  registry.byAliasKey.set(aliasKey, channelName);
  return binding;
}

export function unbindChannelAlias(
  registry: ChannelAliasRegistry,
  reference: string
): ChannelAliasBinding | null {
  const channel = resolveChannelReference(registry, reference);
  if (!channel) {
    return null;
  }

  const binding = registry.byChannel.get(channel);
  if (!binding) {
    return null;
  }

  registry.byChannel.delete(binding.channel);
  registry.byAliasKey.delete(binding.aliasKey);
  return binding;
}

export function resolveChannelReference(
  registry: ChannelAliasRegistry,
  reference: string
): string | null {
  const rawReference = reference.trim();
  if (!rawReference) {
    return null;
  }

  if (registry.byChannel.has(rawReference)) {
    return rawReference;
  }

  const aliasKey = normalizeAliasKey(rawReference);
  return registry.byAliasKey.get(aliasKey) ?? null;
}

export function getChannelAlias(
  registry: ChannelAliasRegistry,
  channel: string
): ChannelAliasBinding | null {
  return registry.byChannel.get(channel) ?? null;
}

export function getChannelAliasSummary(
  registry: ChannelAliasRegistry,
  activeChannels: string[] = []
): Array<ChannelAliasSummary | UnboundChannelAliasSummary> {
  const channels = new Set([
    ...activeChannels,
    ...Array.from(registry.byChannel.keys()),
  ]);

  return Array.from(channels).sort().map((channel) => {
    const binding = registry.byChannel.get(channel);
    if (binding) {
      return {
        ...binding,
        active: activeChannels.includes(channel),
      };
    }

    return {
      channel,
      alias: null,
      aliasKey: null,
      active: activeChannels.includes(channel),
    };
  });
}

export function serializeChannelAliasRegistry(registry: ChannelAliasRegistry): ChannelAliasBinding[] {
  return Array.from(registry.byChannel.values()).sort((a, b) => a.channel.localeCompare(b.channel));
}

export function getDefaultChannelAliasPath(): string {
  return process.env.FIGMA_MCP_CHANNEL_ALIASES_PATH ||
    path.join(os.homedir(), ".config", "lvn-agent", "figma-mcp", "channel-aliases.json");
}

export function loadChannelAliasRegistry(filePath: string = getDefaultChannelAliasPath()): ChannelAliasRegistry {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) {
      return createChannelAliasRegistry();
    }

    const bindings = parsed.filter((item): item is ChannelAliasBinding => {
      return Boolean(
        item &&
        typeof item === "object" &&
        typeof (item as ChannelAliasBinding).channel === "string" &&
        typeof (item as ChannelAliasBinding).alias === "string"
      );
    });
    return createChannelAliasRegistry(bindings);
  } catch {
    return createChannelAliasRegistry();
  }
}

export function saveChannelAliasRegistry(
  registry: ChannelAliasRegistry,
  filePath: string = getDefaultChannelAliasPath()
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(serializeChannelAliasRegistry(registry), null, 2)}\n`);
}
