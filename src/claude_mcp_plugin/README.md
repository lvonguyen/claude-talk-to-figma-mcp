# Figma Plugin — Claude Talk to Figma

This directory contains the **Figma Plugin** that runs inside the Figma design editor. It is the WebSocket bridge between the Figma canvas and the MCP server (which Claude Code talks to).

## Two Manifests in This Repo

| File | Format | Purpose |
|------|--------|---------|
| `/manifest.json` (repo root) | DXT (Claude Desktop Extension) | Packaging for Claude Desktop via `dxt pack` |
| `/src/claude_mcp_plugin/manifest.json` (this dir) | Figma Plugin API | Loaded by Figma Desktop for the in-app plugin |

These are **incompatible schemas**. If Figma loads the root manifest, it errors with `manifest.api undefined` because the DXT format has no `api` field.

The Figma manifest uses a numeric local-development `id` (`3055003846000000001`)
because Figma treats non-numeric IDs as a manifest issue.
It also avoids private/proposed API flags so the plugin can load from a clean
desktop or web design-editor manifest.

## Importing the Plugin in Figma

1. Figma Desktop -> **Plugins** -> **Development** -> **Import plugin from manifest...**
2. In the macOS file dialog, press **Cmd+Shift+G** and paste:
   ```
   /Users/lvonguyen/repos/local/claude-talk-to-figma-mcp/src/claude_mcp_plugin
   ```
3. Select `manifest.json` and click **Open**

If the file appears greyed out in the file picker:
- Clear quarantine flags: `xattr -cr src/claude_mcp_plugin/`
- Or copy to a simple path: `cp -r src/claude_mcp_plugin/ /tmp/figma-plugin/` and import from there

## Editor Type Constraints

Figma design files use `editorType: ["figma"]` for design mode. Do not add
`"dev"` just to support the browser; `"dev"` means Figma Dev Mode and brings
read-only behavior plus extra manifest constraints.

Current config: `["figma"]` — verified for Design Mode in Figma Desktop. The
same manifest shape is the right target for a published/installed design-mode
plugin in Figma web, but local plugin development and manifest import require
Figma Desktop because Figma must read local plugin files from disk.

If you need FigJam or Dev Mode support, create a separate manifest so the
read-write design bridge does not inherit those restrictions.

Valid combinations:

| editorType | Design | Dev Mode | FigJam | Slides |
|------------|--------|----------|--------|--------|
| `["figma"]` (current) | Y | N | N | N |
| `["figma", "dev"]` | Y | Y | N | N |
| `["figma", "dev", "slides"]` | Y | Y | N | Y |
| `["figma", "figjam", "slides"]` | Y | N | Y | Y |
| `["figma", "figjam"]` | Y | N | Y | N |
| `["dev"]` | N | Y (read-only) | N | N |

## networkAccess

Localhost domains in `allowedDomains` require a `reasoning` field explaining why production access is needed. Without it, Figma errors: `Invalid value for networkAccess`.

```json
"networkAccess": {
  "allowedDomains": ["http://localhost:3055", "ws://localhost:3055"],
  "reasoning": "Communicates with local MCP WebSocket bridge server",
  "devAllowedDomains": ["http://localhost:3055", "ws://localhost:3055"]
}
```

If the plugin only needs localhost during development (not when published), use `devAllowedDomains` only and set `"allowedDomains": ["none"]` — this avoids needing the `reasoning` field.

Use `localhost` in the plugin manifest and iframe code. Figma Desktop currently
rejects `127.0.0.1` entries in `devAllowedDomains` as invalid even though the
local bridge itself is still loopback-only.

## Dev Mode Restrictions

Plugins in Dev Mode are **read-only**. The plugin can:
- Read node properties, inspect selections, export images
- Access `pluginData`, `relaunchData`, `exportAsync()`
- Make network requests, open UI iframes

The plugin **cannot** in Dev Mode:
- Create, delete, or modify nodes
- Change names, fills, layouts, or any document content

Use `figma.editorType` at runtime to branch logic:

```js
if (figma.editorType === 'dev') {
  // read-only inspection mode
} else {
  // full read-write design mode
}
```

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| `manifest.api undefined` | Figma loaded the root DXT manifest | Re-import from `src/claude_mcp_plugin/manifest.json` |
| `Invalid value for networkAccess` | localhost in `allowedDomains` without `reasoning` | Add `"reasoning"` field to `networkAccess` |
| `Invalid value for devAllowedDomains` for `127.0.0.1` | Figma Desktop rejects numeric loopback in dev plugin manifests | Use `localhost` only in the manifest/UI |
| `editorType does not include "dev"` | Plugin opened in Dev Mode tab | Use a separate Dev Mode manifest; the design bridge intentionally stays `["figma"]` |
| File greyed out in import dialog | macOS quarantine/provenance xattr | Run `xattr -cr src/claude_mcp_plugin/` |

## Channel Aliases

The local socket status endpoint exposes both raw channel IDs and optional
friendly aliases for activity monitors and multi-file routing. Use MCP tools:

- `list_figma_targets` to show active channels and aliases.
- `set_channel_alias` to bind a name such as `ui-wireframes` or `arch-diagrams`.
- `clear_channel_alias` to remove a binding.

Aliases are stored locally at
`~/.config/lvn-agent/figma-mcp/channel-aliases.json` by default. Set
`FIGMA_MCP_CHANNEL_ALIASES_PATH` to use a different file.

## References

- [Figma Plugin Manifest](https://developers.figma.com/docs/plugins/manifest/)
- [Setting Editor Type](https://developers.figma.com/docs/plugins/setting-editor-type/)
- [Working in Dev Mode](https://developers.figma.com/docs/plugins/working-in-dev-mode/)
- [Widget Manifest](https://developers.figma.com/docs/widgets/widget-manifest/) (different schema — has `widgetApi` + `containsWidget`)
