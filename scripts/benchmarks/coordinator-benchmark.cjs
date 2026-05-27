#!/usr/bin/env node

const {
  parseArgs,
  runBenchmark,
  usage,
  writeJsonl,
} = require("./coordinator-benchmark-lib.cjs");

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const records = await runBenchmark(options);
  writeJsonl(records, options.jsonl);
}

main().catch((error) => {
  process.stderr.write(`coordinator benchmark failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
