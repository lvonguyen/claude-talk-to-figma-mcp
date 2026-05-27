const fs = require("node:fs");
const { performance } = require("node:perf_hooks");

const BENCHMARK_CONTRACT = require("./coordinator-benchmark-contract.json");
const REQUIRED_METRIC_GROUPS = BENCHMARK_CONTRACT.metricGroups;
const SCENARIOS = BENCHMARK_CONTRACT.scenarios;

function parseTargetSpec(value) {
  const splitAt = value.indexOf("=");
  if (splitAt <= 0 || splitAt === value.length - 1) {
    throw new Error(`Invalid target "${value}". Use name=http://host:port`);
  }

  const name = value.slice(0, splitAt).trim();
  const rawUrl = value.slice(splitAt + 1).trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(`Invalid target name "${name}". Use letters, numbers, underscore, or dash.`);
  }

  const url = new URL(rawUrl);
  url.pathname = url.pathname.replace(/\/status\/?$/, "") || "/";
  url.search = "";
  url.hash = "";

  return {
    name,
    baseUrl: url.toString().replace(/\/$/, ""),
  };
}

function parseTargets(value) {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((target) => target.trim())
    .filter(Boolean)
    .map(parseTargetSpec);
}

function parseArgs(argv, env = process.env) {
  const options = {
    iterations: 5,
    timeoutMs: 5000,
    jsonl: null,
    token: env.FIGMA_MCP_AUTH_TOKEN || "",
    targets: parseTargets(env.FIGMA_COORDINATOR_BENCH_TARGETS || ""),
    scenarios: ["status-latency", "synthetic-queue-contention", "auth-surface"],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];

    if (arg === "--target") {
      options.targets.push(parseTargetSpec(requireValue(arg, next)));
      index += 1;
    } else if (arg === "--targets") {
      options.targets.push(...parseTargets(requireValue(arg, next)));
      index += 1;
    } else if (arg === "--scenario") {
      options.scenarios = [requireValue(arg, next)];
      index += 1;
    } else if (arg === "--scenarios") {
      options.scenarios = requireValue(arg, next).split(",").map((value) => value.trim()).filter(Boolean);
      index += 1;
    } else if (arg === "--iterations") {
      options.iterations = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = parsePositiveInt(requireValue(arg, next), arg);
      index += 1;
    } else if (arg === "--jsonl") {
      options.jsonl = requireValue(arg, next);
      index += 1;
    } else if (arg === "--token") {
      options.token = requireValue(arg, next);
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.targets.length === 0) {
    options.targets.push(parseTargetSpec("mac=http://127.0.0.1:3055"));
  }

  const scenarioNames = new Set(SCENARIOS.map((scenario) => scenario.name));
  for (const scenario of options.scenarios) {
    if (!scenarioNames.has(scenario)) {
      throw new Error(`Unknown scenario "${scenario}". Known scenarios: ${Array.from(scenarioNames).join(", ")}`);
    }
  }

  return options;
}

function requireValue(flag, value) {
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveInt(value, flag) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function percentile(values, percentileValue) {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((percentileValue / 100) * sorted.length) - 1);
  return sorted[index];
}

function summarize(values) {
  return {
    count: values.length,
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
  };
}

function channelKey(operation) {
  return `${operation.hostId}:${operation.channelId}`;
}

function simulateQueueContention(operations) {
  const channelWriteAvailableAt = new Map();
  const seenOperationIds = new Set();
  let duplicateExecutionCount = 0;
  let wrongChannelCount = 0;

  const perOperation = operations.map((operation, index) => {
    if (!operation.hostId || !operation.channelId) {
      wrongChannelCount += 1;
    }

    if (operation.operationId) {
      if (seenOperationIds.has(operation.operationId)) {
        duplicateExecutionCount += 1;
      }
      seenOperationIds.add(operation.operationId);
    }

    const key = channelKey(operation);
    const enqueuedAtMs = operation.enqueuedAtMs || 0;
    const availableAt = channelWriteAvailableAt.get(key) || 0;
    const isWrite = operation.intent === "write";
    const startMs = Math.max(enqueuedAtMs, availableAt);
    const finishMs = startMs + operation.durationMs;

    if (isWrite) {
      channelWriteAvailableAt.set(key, finishMs);
    }

    return {
      index,
      hostId: operation.hostId,
      channelId: operation.channelId,
      intent: operation.intent,
      enqueuedAtMs,
      startMs,
      finishMs,
      waitMs: startMs - enqueuedAtMs,
    };
  });

  return {
    schemaVersion: BENCHMARK_CONTRACT.outputSchemaVersion,
    scenario: "synthetic-queue-contention",
    operationCount: perOperation.length,
    duplicateExecutionCount,
    wrongChannelCount,
    waitMs: summarize(perOperation.map((operation) => operation.waitMs)),
    durationMs: summarize(perOperation.map((operation) => operation.finishMs - operation.startMs)),
    perOperation,
  };
}

async function fetchJsonWithTiming(target, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const startedAt = performance.now();

  try {
    const response = await options.fetchImpl(`${target.baseUrl}/status`, {
      signal: controller.signal,
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
    });
    const latencyMs = performance.now() - startedAt;
    let body = null;

    try {
      body = await response.json();
    } catch (_error) {
      body = null;
    }

    return {
      ok: response.ok,
      statusCode: response.status,
      latencyMs,
      body,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: performance.now() - startedAt,
      body: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function runStatusLatency(target, options) {
  const samples = [];
  for (let index = 0; index < options.iterations; index += 1) {
    samples.push(await fetchJsonWithTiming(target, options));
  }

  const reachable = samples.filter((sample) => sample.ok);
  const schemaKeys = new Set();
  for (const sample of reachable) {
    if (sample.body && typeof sample.body === "object" && !Array.isArray(sample.body)) {
      for (const key of Object.keys(sample.body)) {
        schemaKeys.add(key);
      }
    }
  }

  return {
    schemaVersion: BENCHMARK_CONTRACT.outputSchemaVersion,
    scenario: "status-latency",
    target,
    metricGroups: findScenario("status-latency").metricGroups,
    samples: samples.length,
    reachableSamples: reachable.length,
    latencyMs: summarize(samples.map((sample) => Math.round(sample.latencyMs * 1000) / 1000)),
    statusCodes: countBy(samples.map((sample) => sample.statusCode === null ? "error" : String(sample.statusCode))),
    schemaKeys: Array.from(schemaKeys).sort(),
    process: {
      pid: process.pid,
      rssBytes: process.memoryUsage().rss,
    },
    errors: samples.map((sample) => sample.error).filter(Boolean),
  };
}

function runSyntheticQueue(target) {
  return {
    target,
    metricGroups: findScenario("synthetic-queue-contention").metricGroups,
    ...simulateQueueContention([
      { operationId: `${target.name}-read-1`, hostId: target.name, channelId: "channel-a", intent: "read", durationMs: 5 },
      { operationId: `${target.name}-write-1`, hostId: target.name, channelId: "channel-a", intent: "write", durationMs: 20 },
      { operationId: `${target.name}-write-2`, hostId: target.name, channelId: "channel-a", intent: "write", durationMs: 20 },
      { operationId: `${target.name}-peer-write`, hostId: `${target.name}-peer`, channelId: "channel-a", intent: "write", durationMs: 20 },
    ]),
  };
}

function runAuthSurface(target) {
  return {
    schemaVersion: BENCHMARK_CONTRACT.outputSchemaVersion,
    scenario: "auth-surface",
    target,
    metricGroups: findScenario("auth-surface").metricGroups,
    status: "spec-ready",
    liveProbe: "pending-control-endpoints",
    requiredChecks: [
      "unauthenticated control endpoint rejection",
      "WebSocket upgrade token enforcement",
      "loopback-only bind detection",
      "status payload secret redaction",
      "Mac/Win19 auth behavior parity",
    ],
  };
}

async function runBenchmark(options) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("global fetch is unavailable; run with Node 18+");
  }

  const records = [];
  for (const target of options.targets) {
    for (const scenario of options.scenarios) {
      if (scenario === "status-latency") {
        records.push(await runStatusLatency(target, { ...options, fetchImpl }));
      } else if (scenario === "synthetic-queue-contention") {
        records.push(runSyntheticQueue(target));
      } else if (scenario === "auth-surface") {
        records.push(runAuthSurface(target));
      }
    }
  }

  records.push(buildParitySummary(records, options.targets));
  return records;
}

function buildParitySummary(records, targets) {
  const statusRecords = records.filter((record) => record.scenario === "status-latency");
  const schemaByTarget = new Map(statusRecords.map((record) => [
    record.target.name,
    record.schemaKeys || [],
  ]));
  const allSchemaKeys = new Set(statusRecords.flatMap((record) => record.schemaKeys || []));
  const schemaDrift = [];

  for (const target of targets) {
    const targetKeys = new Set(schemaByTarget.get(target.name) || []);
    const missing = Array.from(allSchemaKeys).filter((key) => !targetKeys.has(key));
    if (missing.length > 0) {
      schemaDrift.push({ target: target.name, missing });
    }
  }

  return {
    schemaVersion: BENCHMARK_CONTRACT.outputSchemaVersion,
    scenario: "parity-summary",
    metricGroups: ["cross_host_parity", "correctness_accuracy"],
    targets: targets.map((target) => target.name),
    schemaDrift,
    thresholdViolations: evaluateThresholds(records),
    parityStatus: schemaDrift.length === 0 ? "pass" : "review",
  };
}

function evaluateThresholds(records) {
  const violations = [];
  const hardFailureCounters = BENCHMARK_CONTRACT.thresholds.hardFailureCounters || [];

  for (const record of records) {
    for (const metric of hardFailureCounters) {
      const value = record[metric];
      if (typeof value === "number" && value > 0) {
        violations.push({
          severity: "critical",
          scenario: record.scenario,
          target: record.target?.name || null,
          metric,
          actual: value,
          threshold: 0,
          reason: `${metric} must remain zero`,
        });
      }
    }
  }

  return violations;
}

function countBy(values) {
  const counts = {};
  for (const value of values) {
    counts[value] = (counts[value] || 0) + 1;
  }
  return counts;
}

function findScenario(name) {
  const scenario = SCENARIOS.find((candidate) => candidate.name === name);
  if (!scenario) {
    throw new Error(`Unknown scenario: ${name}`);
  }
  return scenario;
}

function writeJsonl(records, filePath) {
  const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  if (filePath) {
    fs.writeFileSync(filePath, payload);
  } else {
    process.stdout.write(payload);
  }
}

function usage() {
  return [
    "Usage: node scripts/benchmarks/coordinator-benchmark.cjs [options]",
    "",
    "Options:",
    "  --target name=http://host:port       Add one coordinator/socket target",
    "  --targets a=http://x,b=http://y      Add comma-separated targets",
    "  --scenarios a,b                     Run selected scenarios",
    "  --iterations 5                      Status probe iterations",
    "  --timeout-ms 5000                   Status probe timeout",
    "  --jsonl /tmp/results.jsonl          Write JSONL results to a file",
    "  --token TOKEN                       Bearer token for live probes",
    "",
    "Exact commands:",
    `  ${BENCHMARK_CONTRACT.exactCommands.syntheticParity}`,
    `  ${BENCHMARK_CONTRACT.exactCommands.liveSingleTarget}`,
    `  ${BENCHMARK_CONTRACT.exactCommands.dualHostParity}`,
    "",
    "Environment:",
    "  FIGMA_COORDINATOR_BENCH_TARGETS=mac=http://127.0.0.1:3055,win19=http://win19.local:3055",
    "  FIGMA_MCP_AUTH_TOKEN=...",
  ].join("\n");
}

module.exports = {
  BENCHMARK_CONTRACT,
  REQUIRED_METRIC_GROUPS,
  SCENARIOS,
  parseArgs,
  parseTargetSpec,
  parseTargets,
  evaluateThresholds,
  simulateQueueContention,
  runBenchmark,
  runStatusLatency,
  writeJsonl,
  usage,
};
