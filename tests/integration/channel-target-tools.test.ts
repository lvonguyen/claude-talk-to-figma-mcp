import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerDocumentTools } from "../../src/talk_to_figma_mcp/tools/document-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  clearChannelAlias: jest.fn().mockResolvedValue({ channel: "channel-a", alias: "ui-wireframes" }),
  getCurrentChannel: jest.fn().mockReturnValue(null),
  getSocketStatus: jest.fn().mockResolvedValue({
    activePluginChannels: ["channel-a"],
    activePluginTargets: [
      { channel: "channel-a", alias: "UI Wireframes", aliasKey: "ui-wireframes", label: "UI Wireframes" },
    ],
    channelAliases: [
      { channel: "channel-a", alias: "UI Wireframes", aliasKey: "ui-wireframes", active: true },
    ],
  }),
  joinChannel: jest.fn().mockResolvedValue(undefined),
  sendCommandToFigma: jest.fn().mockResolvedValue({}),
  setChannelAlias: jest.fn().mockResolvedValue({
    channel: "channel-a",
    alias: "UI Wireframes",
    aliasKey: "ui-wireframes",
  }),
}));

function makeServer() {
  const server = new McpServer(
    { name: "test-server", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );
  const handlers: Record<string, Function> = {};
  const schemas: Record<string, z.ZodObject<any>> = {};

  const originalTool = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args.length === 4) {
      const [name, , schema, handler] = args;
      handlers[name] = handler;
      schemas[name] = Object.keys(schema).length > 0 ? z.object(schema) : z.object({});
    }
    return (originalTool as any)(...args);
  });

  registerDocumentTools(server);

  async function call(toolName: string, args: any = {}) {
    const validated = schemas[toolName].parse(args);
    return handlers[toolName](validated, { meta: {} });
  }

  return { call };
}

describe("Figma channel target tools", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("lists active plugin channels with friendly aliases", async () => {
    const { call } = makeServer();

    const result = await call("list_figma_targets");

    expect(result.content[0].text).toContain("UI Wireframes");
    expect(result.content[0].text).toContain("channel-a");
  });

  it("binds an alias to the only active channel when no channel is supplied", async () => {
    const { call } = makeServer();
    const websocket = require("../../src/talk_to_figma_mcp/utils/websocket");

    const result = await call("set_channel_alias", { alias: "UI Wireframes" });

    expect(websocket.setChannelAlias).toHaveBeenCalledWith("channel-a", "UI Wireframes");
    expect(result.content[0].text).toContain("UI Wireframes");
  });

  it("clears a channel alias by reference", async () => {
    const { call } = makeServer();
    const websocket = require("../../src/talk_to_figma_mcp/utils/websocket");

    const result = await call("clear_channel_alias", { reference: "ui-wireframes" });

    expect(websocket.clearChannelAlias).toHaveBeenCalledWith("ui-wireframes");
    expect(result.content[0].text).toContain("Cleared alias");
  });
});
