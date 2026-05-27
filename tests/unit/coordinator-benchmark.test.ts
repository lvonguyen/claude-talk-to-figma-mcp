describe("coordinator benchmark harness", () => {
  function loadBenchLib() {
    return require("../../scripts/benchmarks/coordinator-benchmark-lib.cjs") as {
      BENCHMARK_CONTRACT: {
        outputSchemaVersion: string;
        thresholds: Record<string, unknown>;
        exactCommands: Record<string, string>;
      };
      REQUIRED_METRIC_GROUPS: string[];
      SCENARIOS: Array<{ metricGroups: string[] }>;
      evaluateThresholds: (records: Array<Record<string, unknown>>) => Array<{ severity: string; metric: string }>;
      parseTargetSpec: (value: string) => { name: string; baseUrl: string };
      runBenchmark: (options: {
        targets: Array<{ name: string; baseUrl: string }>;
        scenarios: string[];
        iterations: number;
        timeoutMs: number;
        fetchImpl: (url: string, init?: unknown) => Promise<Response>;
      }) => Promise<Array<{ schemaVersion: string; scenario: string; metricGroups: string[] }>>;
      simulateQueueContention: (operations: Array<{
        hostId: string;
        channelId: string;
        intent: "read" | "write";
        durationMs: number;
        enqueuedAtMs?: number;
      }>) => {
        duplicateExecutionCount: number;
        wrongChannelCount: number;
        perOperation: Array<{ startMs: number; finishMs: number }>;
      };
    };
  }

  it("loads a machine-readable benchmark contract with thresholds and exact commands", () => {
    const { BENCHMARK_CONTRACT, REQUIRED_METRIC_GROUPS, SCENARIOS } = loadBenchLib();

    expect(BENCHMARK_CONTRACT.outputSchemaVersion).toMatch(/^figma-coordinator-benchmark\//);
    expect(BENCHMARK_CONTRACT.thresholds).toMatchObject({
      mediumP95LatencyRegressionRatio: 1.1,
      highP95LatencyRegressionRatio: 1.25,
      idleRssGrowthRegressionRatio: 1.1,
    });
    expect(BENCHMARK_CONTRACT.exactCommands).toMatchObject({
      syntheticParity: expect.stringContaining("synthetic-queue-contention"),
      liveSingleTarget: expect.stringContaining("--iterations"),
      dualHostParity: expect.stringContaining("mac=http://127.0.0.1:3055"),
    });
    expect(BENCHMARK_CONTRACT.exactCommands.dualHostParity).toContain("win19=");
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(3);
    expect(REQUIRED_METRIC_GROUPS).toContain("cross_host_parity");
  });

  it("parses named Mac and Win19 targets without treating either host as special", () => {
    const { parseTargetSpec } = loadBenchLib();

    expect(parseTargetSpec("mac=http://127.0.0.1:3055")).toEqual({
      name: "mac",
      baseUrl: "http://127.0.0.1:3055",
    });
    expect(parseTargetSpec("win19=http://win19.local:3055/status")).toEqual({
      name: "win19",
      baseUrl: "http://win19.local:3055",
    });
  });

  it("keeps benchmark scenarios mapped to every required metric group", () => {
    const { REQUIRED_METRIC_GROUPS, SCENARIOS } = loadBenchLib();
    const covered = new Set(SCENARIOS.flatMap((scenario) => scenario.metricGroups));

    for (const group of REQUIRED_METRIC_GROUPS) {
      expect(covered.has(group)).toBe(true);
    }
  });

  it("serializes writes per execution host and channel while allowing peer host progress", () => {
    const { simulateQueueContention } = loadBenchLib();

    const result = simulateQueueContention([
      { hostId: "mac", channelId: "figma-a", intent: "write", durationMs: 20 },
      { hostId: "mac", channelId: "figma-a", intent: "write", durationMs: 20 },
      { hostId: "win19", channelId: "figma-a", intent: "write", durationMs: 20 },
    ]);

    expect(result.perOperation[0]).toMatchObject({ startMs: 0, finishMs: 20 });
    expect(result.perOperation[1]).toMatchObject({ startMs: 20, finishMs: 40 });
    expect(result.perOperation[2]).toMatchObject({ startMs: 0, finishMs: 20 });
    expect(result.duplicateExecutionCount).toBe(0);
    expect(result.wrongChannelCount).toBe(0);
  });

  it("emits schema-versioned JSONL records for all benchmark scenarios", async () => {
    const { BENCHMARK_CONTRACT, runBenchmark } = loadBenchLib();
    const fetchImpl = async () => new Response(JSON.stringify({
      status: "running",
      activePluginChannels: [],
    }), { status: 200 });

    const records = await runBenchmark({
      targets: [{ name: "mac", baseUrl: "http://127.0.0.1:3055" }],
      scenarios: ["status-latency", "synthetic-queue-contention", "auth-surface"],
      iterations: 1,
      timeoutMs: 100,
      fetchImpl,
    });

    expect(records.length).toBe(4);
    for (const record of records) {
      expect(record.schemaVersion).toBe(BENCHMARK_CONTRACT.outputSchemaVersion);
      expect(record.scenario).toEqual(expect.any(String));
      expect(Array.isArray(record.metricGroups)).toBe(true);
    }
  });

  it("flags hard-failure threshold counters independently of host topology", () => {
    const { evaluateThresholds } = loadBenchLib();

    expect(evaluateThresholds([
      {
        scenario: "synthetic-queue-contention",
        duplicateExecutionCount: 1,
        wrongChannelCount: 0,
      },
    ])).toEqual([
      expect.objectContaining({
        severity: "critical",
        metric: "duplicateExecutionCount",
      }),
    ]);
  });
});
