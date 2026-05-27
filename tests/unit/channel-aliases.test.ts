import {
  bindChannelAlias,
  createChannelAliasRegistry,
  getChannelAliasSummary,
  resolveChannelReference,
  unbindChannelAlias,
} from "../../src/talk_to_figma_mcp/utils/channel-aliases";

describe("channel alias registry", () => {
  it("binds a friendly alias to a raw channel id without changing the channel id", () => {
    const registry = createChannelAliasRegistry();

    const binding = bindChannelAlias(registry, "abc123", "UI Wireframes");

    expect(binding).toEqual({
      channel: "abc123",
      alias: "UI Wireframes",
      aliasKey: "ui-wireframes",
    });
    expect(resolveChannelReference(registry, "abc123")).toBe("abc123");
    expect(resolveChannelReference(registry, "ui-wireframes")).toBe("abc123");
    expect(resolveChannelReference(registry, "UI Wireframes")).toBe("abc123");
  });

  it("keeps alias bindings one-to-one when aliases or channels are rebound", () => {
    const registry = createChannelAliasRegistry();

    bindChannelAlias(registry, "channel-a", "wireframes");
    bindChannelAlias(registry, "channel-b", "wireframes");

    expect(resolveChannelReference(registry, "wireframes")).toBe("channel-b");
    expect(getChannelAliasSummary(registry, ["channel-a", "channel-b"])).toEqual([
      { channel: "channel-a", alias: null, aliasKey: null, active: true },
      { channel: "channel-b", alias: "wireframes", aliasKey: "wireframes", active: true },
    ]);

    bindChannelAlias(registry, "channel-b", "arch-diagrams");

    expect(resolveChannelReference(registry, "wireframes")).toBeNull();
    expect(resolveChannelReference(registry, "arch-diagrams")).toBe("channel-b");
  });

  it("can clear an alias by channel id or alias reference", () => {
    const registry = createChannelAliasRegistry();
    bindChannelAlias(registry, "channel-a", "jam-board");

    expect(unbindChannelAlias(registry, "jam-board")).toEqual({
      channel: "channel-a",
      alias: "jam-board",
      aliasKey: "jam-board",
    });
    expect(resolveChannelReference(registry, "jam-board")).toBeNull();

    bindChannelAlias(registry, "channel-a", "jam-board");
    expect(unbindChannelAlias(registry, "channel-a")).toEqual({
      channel: "channel-a",
      alias: "jam-board",
      aliasKey: "jam-board",
    });
  });
});
