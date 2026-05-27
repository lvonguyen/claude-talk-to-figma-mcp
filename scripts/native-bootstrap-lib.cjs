const fs = require("fs");
const path = require("path");

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".cjs", ".mjs", ".json"]);
const IGNORED_DIRS = new Set(["dist", "node_modules", ".git"]);

function newestMtimeMs(files) {
  return files.reduce((newest, file) => {
    try {
      return Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }, 0);
}

function oldestMtimeMs(files) {
  return files.reduce((oldest, file) => {
    try {
      return Math.min(oldest, fs.statSync(file).mtimeMs);
    } catch {
      return Number.NEGATIVE_INFINITY;
    }
  }, Number.POSITIVE_INFINITY);
}

function collectBuildInputs(repoRoot) {
  const files = [
    path.join(repoRoot, "package.json"),
    path.join(repoRoot, "tsup.config.ts"),
  ];

  const stack = [
    path.join(repoRoot, "src"),
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(absolutePath);
        }
        continue;
      }

      if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        files.push(absolutePath);
      }
    }
  }

  return files;
}

function shouldBuild({ distFiles, sourceFiles }) {
  if (distFiles.some((file) => !fs.existsSync(file))) {
    return true;
  }

  return newestMtimeMs(sourceFiles) > oldestMtimeMs(distFiles);
}

module.exports = {
  collectBuildInputs,
  shouldBuild,
};
