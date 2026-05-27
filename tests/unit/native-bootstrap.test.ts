import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("native bootstrap build freshness", () => {
  function loadBootstrapLib() {
    return require("../../scripts/native-bootstrap-lib.cjs") as {
      shouldBuild: (options: { distFiles: string[]; sourceFiles: string[] }) => boolean;
    };
  }

  function writeFile(filePath: string, secondsSinceEpoch: number) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "fixture");
    fs.utimesSync(filePath, secondsSinceEpoch, secondsSinceEpoch);
  }

  it("rebuilds when any source file is newer than dist outputs", async () => {
    const { shouldBuild } = loadBootstrapLib();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "figma-bootstrap-"));
    const socketDist = path.join(root, "dist", "socket.js");
    const mcpDist = path.join(root, "dist", "talk_to_figma_mcp", "server.js");
    const socketSource = path.join(root, "src", "socket.ts");
    const mcpSource = path.join(root, "src", "talk_to_figma_mcp", "server.ts");

    writeFile(socketDist, 100);
    writeFile(mcpDist, 100);
    writeFile(socketSource, 90);
    writeFile(mcpSource, 110);

    expect(shouldBuild({
      distFiles: [socketDist, mcpDist],
      sourceFiles: [socketSource, mcpSource],
    })).toBe(true);
  });
});
