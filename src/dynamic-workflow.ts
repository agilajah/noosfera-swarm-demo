import {
  COMPETITOR_REF_USD_PER_HR,
  NoosferaClient,
  PRESET_RATES_USD_PER_HR,
  costForSeconds,
  formatUsd,
  parseArg,
  percentile,
  runWithConcurrency,
} from "./client.ts";

const WORKER_COUNT = Math.max(1, Number(parseArg("workers", "20")));
const PRESET = parseArg("preset", "agent-micro");
const CONCURRENCY = Math.max(1, Number(parseArg("concurrency", "4")));
const RATE = PRESET_RATES_USD_PER_HR[PRESET] ?? PRESET_RATES_USD_PER_HR["agent-micro"]!;

const BENCH_SCRIPT = `
import { performance } from "node:perf_hooks";

const strategy = process.argv[2] || "baseline";
const chunk = Math.max(16, Number(process.argv[3] || "64"));
const unroll = Math.max(1, Number(process.argv[4] || "1"));

const N = 262144;
const src = new Float64Array(N);
const dst = new Float64Array(N);
for (let i = 0; i < N; i++) src[i] = (i % 97) * 0.125 + 1;

function runPass(c, u) {
  let acc = 0;
  for (let round = 0; round < 18; round++) {
    for (let base = 0; base < N; base += c) {
      const end = Math.min(N, base + c);
      let i = base;
      if (u >= 4) {
        for (; i + 3 < end; i += 4) {
          dst[i] = src[i] * 1.0001 + 0.5;
          dst[i + 1] = src[i + 1] * 1.0001 + 0.5;
          dst[i + 2] = src[i + 2] * 1.0001 + 0.5;
          dst[i + 3] = src[i + 3] * 1.0001 + 0.5;
          acc += dst[i] + dst[i + 3];
        }
      } else if (u >= 2) {
        for (; i + 1 < end; i += 2) {
          dst[i] = src[i] * 1.0001 + 0.5;
          dst[i + 1] = src[i + 1] * 1.0001 + 0.5;
          acc += dst[i];
        }
      }
      for (; i < end; i++) {
        dst[i] = src[i] * 1.0001 + 0.5;
        acc += dst[i];
      }
    }
  }
  return acc;
}

const tBase0 = performance.now();
runPass(64, 1);
const baseMs = performance.now() - tBase0;

const t0 = performance.now();
const checksum = runPass(chunk, unroll);
const elapsedMs = performance.now() - t0;

const speedupPct = ((baseMs - elapsedMs) / baseMs) * 100;
console.log(JSON.stringify({
  strategy,
  chunk,
  unroll,
  baseMs: Number(baseMs.toFixed(2)),
  elapsedMs: Number(elapsedMs.toFixed(2)),
  speedupPct: Number(speedupPct.toFixed(2)),
  checksum: Number(checksum.toFixed(1)),
}));
`.trim();

interface Strategy {
  name: string;
  chunk: number;
  unroll: number;
}

function buildStrategies(count: number): Strategy[] {
  const chunks = [64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];
  const unrolls = [1, 2, 4];
  const list: Strategy[] = [];
  for (const unroll of unrolls) {
    for (const chunk of chunks) {
      list.push({ name: `tile-${chunk}-u${unroll}`, chunk, unroll });
    }
  }
  return list.slice(0, count);
}

interface WorkerOutcome {
  idx: number;
  sandboxId: string;
  strategy: string;
  forkMs: number;
  execMs: number;
  activeSec: number;
  ok: boolean;
  speedupPct?: number;
  elapsedMs?: number;
  error?: string;
}

async function main() {
  const client = new NoosferaClient();
  const strategies = buildStrategies(WORKER_COUNT);
  const createdIds: string[] = [];
  const tStart = performance.now();

  let baseId = "";
  try {
    console.log(
      `\n=== Dynamic Workflow (/fork fan-out) ===\nWorkers: ${WORKER_COUNT} | Preset: ${PRESET} ($${RATE}/hr, $0/hr paused) | Fork concurrency: ${CONCURRENCY}\n`,
    );

    const tBoot0 = performance.now();
    const base = await client.createSandbox({
      templateID: "coding",
      preset: PRESET,
      idleTimeoutSec: 180,
      metadata: { demo: "letta-dynamic-workflow", role: "base" },
    });
    baseId = base.sandboxID;
    createdIds.push(baseId);
    const bootMs = Math.round(performance.now() - tBoot0);

    const b64 = Buffer.from(BENCH_SCRIPT, "utf8").toString("base64");
    const prep = await client.exec(
      baseId,
      `mkdir -p /workspace && printf '%s' '${b64}' | base64 -d > /workspace/bench.mjs && test -s /workspace/bench.mjs && echo READY`,
    );
    if (prep.exitCode !== 0 || !prep.stdout.includes("READY")) {
      throw new Error(`Failed to stage /workspace/bench.mjs: ${prep.stderr || prep.stdout}`);
    }

    const tPause0 = performance.now();
    await client.pauseSandbox(baseId);
    const basePauseMs = Math.round(performance.now() - tPause0);
    console.log(
      `[base] ${baseId} booted in ${bootMs}ms, staged bench.mjs, paused in ${basePauseMs}ms ($0/hr)`,
    );

    const tForkAll0 = performance.now();
    const forked = await runWithConcurrency(strategies, CONCURRENCY, async (strat, idx) => {
      const f0 = performance.now();
      const sbx = await client.forkSandbox(baseId, {
        idleTimeoutSec: 180,
        metadata: { demo: "letta-dynamic-workflow", worker: String(idx), strategy: strat.name },
      });
      const forkMs = Math.round(performance.now() - f0);
      createdIds.push(sbx.sandboxID);
      return { idx, strategy: strat, sandboxId: sbx.sandboxID, forkMs, startedAtMs: performance.now() };
    });
    const forkAllMs = Math.round(performance.now() - tForkAll0);
    const forkLatencies = forked.map((f) => f.forkMs);
    console.log(
      `[fork] ${forked.length}/${WORKER_COUNT} workers forked in ${forkAllMs}ms wall (p50=${percentile(forkLatencies, 50)}ms, p95=${percentile(forkLatencies, 95)}ms)`,
    );

    const healthDuring = await client.getHealth().catch(() => null);
    if (healthDuring) {
      console.log(
        `[host] live running=${healthDuring.counts?.running ?? "?"}, paused=${healthDuring.counts?.paused ?? "?"}, memAvail=${healthDuring.hostCapacity?.liveMemAvailableMb ?? "?"}MB`,
      );
    }

    const tExecAll0 = performance.now();
    const outcomes: WorkerOutcome[] = await Promise.all(
      forked.map(async (w) => {
        const e0 = performance.now();
        try {
          const res = await client.exec(
            w.sandboxId,
            `node /workspace/bench.mjs ${w.strategy.name} ${w.strategy.chunk} ${w.strategy.unroll}`,
            30_000,
          );
          const execMs = Math.round(performance.now() - e0);
          const activeSec = (performance.now() - w.startedAtMs) / 1000;
          if (res.exitCode !== 0) {
            return {
              idx: w.idx,
              sandboxId: w.sandboxId,
              strategy: w.strategy.name,
              forkMs: w.forkMs,
              execMs,
              activeSec,
              ok: false,
              error: (res.stderr || res.stdout).trim().slice(0, 140),
            };
          }
          const lastLine = res.stdout.trim().split("\n").pop() ?? "{}";
          const parsed = JSON.parse(lastLine) as { speedupPct: number; elapsedMs: number };
          return {
            idx: w.idx,
            sandboxId: w.sandboxId,
            strategy: w.strategy.name,
            forkMs: w.forkMs,
            execMs,
            activeSec,
            ok: true,
            speedupPct: parsed.speedupPct,
            elapsedMs: parsed.elapsedMs,
          };
        } catch (err) {
          return {
            idx: w.idx,
            sandboxId: w.sandboxId,
            strategy: w.strategy.name,
            forkMs: w.forkMs,
            execMs: Math.round(performance.now() - e0),
            activeSec: (performance.now() - w.startedAtMs) / 1000,
            ok: false,
            error: err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140),
          };
        }
      }),
    );
    const execAllMs = Math.round(performance.now() - tExecAll0);
    const okRows = outcomes.filter((o) => o.ok);
    const execLatencies = okRows.map((o) => o.execMs);
    const totalActiveSec =
      bootMs / 1000 + basePauseMs / 1000 + outcomes.reduce((acc, o) => acc + o.activeSec, 0);
    const totalWallSec = (performance.now() - tStart) / 1000;
    const noosferaCost = costForSeconds(totalActiveSec, RATE);
    const competitorActiveCost = costForSeconds(totalActiveSec, COMPETITOR_REF_USD_PER_HR);
    const competitorWallCost = costForSeconds(totalWallSec * WORKER_COUNT, COMPETITOR_REF_USD_PER_HR);

    const best = okRows
      .slice()
      .sort((a, b) => (b.speedupPct ?? -999) - (a.speedupPct ?? -999))[0];

    console.log(
      `[exec] ${okRows.length}/${WORKER_COUNT} succeeded in ${execAllMs}ms parallel wall (p50=${percentile(execLatencies, 50)}ms, p95=${percentile(execLatencies, 95)}ms)`,
    );
    if (best) {
      console.log(
        `[best] ${best.strategy} on ${best.sandboxId}: ${best.speedupPct}% vs baseline (${best.elapsedMs}ms)`,
      );
    }
    const failed = outcomes.filter((o) => !o.ok);
    if (failed.length > 0) {
      console.log("[failures]", failed.map((f) => `${f.strategy}: ${f.error}`));
    }

    console.log("\n--- Summary ---");
    console.log(
      JSON.stringify(
        {
          pattern: "dynamic-workflow-fork",
          preset: PRESET,
          rateUsdPerHour: RATE,
          workersRequested: WORKER_COUNT,
          workersSucceeded: okRows.length,
          baseBootMs: bootMs,
          basePauseMs,
          forkWallMs: forkAllMs,
          forkP50Ms: percentile(forkLatencies, 50),
          forkP95Ms: percentile(forkLatencies, 95),
          execWallMs: execAllMs,
          execP50Ms: percentile(execLatencies, 50),
          execP95Ms: percentile(execLatencies, 95),
          totalWallSec: Number(totalWallSec.toFixed(2)),
          totalActiveVmSec: Number(totalActiveSec.toFixed(2)),
          noosferaCostUsd: Number(noosferaCost.toFixed(6)),
          noosferaCostLabel: formatUsd(noosferaCost),
          competitorRefActiveCostUsd: Number(competitorActiveCost.toFixed(6)),
          competitorRefActiveCostLabel: formatUsd(competitorActiveCost),
          competitorRefWallCostUsd: Number(competitorWallCost.toFixed(6)),
          bestStrategy: best ? { name: best.strategy, speedupPct: best.speedupPct, elapsedMs: best.elapsedMs } : null,
          hostDuringPeak: healthDuring
            ? {
                running: healthDuring.counts?.running,
                paused: healthDuring.counts?.paused,
                liveMemAvailableMb: healthDuring.hostCapacity?.liveMemAvailableMb,
              }
            : null,
        },
        null,
        2,
      ),
    );
  } finally {
    const uniqueIds = [...new Set(createdIds)];
    console.log(`\n[cleanup] deleting ${uniqueIds.length} sandbox(es)...`);
    await runWithConcurrency(uniqueIds, 6, (id) => client.deleteSandbox(id));
    console.log("[cleanup] done.");
  }
}

await main();
