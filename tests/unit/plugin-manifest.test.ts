import fs from "node:fs";
import path from "node:path";

describe("Figma plugin manifest", () => {
  function readManifest() {
    return JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../src/claude_mcp_plugin/manifest.json"), "utf8"),
    ) as {
      id: string;
      editorType: string[];
      enablePrivatePluginApi?: boolean;
      enableProposedApi?: boolean;
      networkAccess: {
        allowedDomains: string[];
        devAllowedDomains: string[];
      };
    };
  }

  it("targets the Figma design editor for both desktop and web without Dev Mode-only manifest requirements", () => {
    const manifest = readManifest();

    expect(manifest.id).toMatch(/^\d+$/);
    expect(manifest.editorType).toEqual(["figma"]);
    expect(manifest.editorType).not.toContain("dev");
    expect(manifest.enablePrivatePluginApi).toBeUndefined();
    expect(manifest.enableProposedApi).toBeUndefined();
    expect(manifest.networkAccess.allowedDomains).toEqual(["none"]);
    expect(manifest.networkAccess.devAllowedDomains).toEqual([
      "http://localhost:3055",
      "ws://localhost:3055",
      "https://localhost:3056",
      "wss://localhost:3056",
    ]);
    expect(manifest.networkAccess.devAllowedDomains).not.toEqual(
      expect.arrayContaining(["http://127.0.0.1:3055", "ws://127.0.0.1:3055"]),
    );
  });
});
