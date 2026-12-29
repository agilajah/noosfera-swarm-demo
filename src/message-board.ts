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

const WORKER_COUNT = Math.max(2, Number(parseArg("workers", "6")));
const ROUNDS = Math.max(2, Number(parseArg("rounds", "2")));
const PRESET = parseArg("preset", "agent-micro");
const THINK_MS = Math.max(0, Number(parseArg("think-ms", "3000")));
const RATE = PRESET_RATES_USD_PER_HR[PRESET] ?? PRESET_RATES_USD_PER_HR["agent-micro"]!;

interface BoardPost {
  round: number;
  from: string;
  to: string;
  text: string;
  atMs: number;
}

interface WorkerState {
  id: string;
  sandboxId: string;
  name: string;
  activeSec: number;
  bootMs: number;
  pauseMs: number[];
  wakeMs: number[];
  stateIntactChecks: boolean[];
}

async function main() {
  const client = new NoosferaClient();
  const workers: WorkerState[] = [];
  const board: BoardPost[] = [];
  const tStart = performance.now();

  try {
    console.log(
      `\n=== Message Board ($0/hr pause/wake) ===\nWorkers: ${WORKER_COUNT} | Rounds: ${ROUNDS} | Preset: ${PRESET} ($${RATE}/hr, $0/hr paused) | Peer wait: ${THINK_MS}ms\n`,
    );

    const tBoot0 = performance.now();
    const spawned = await runWithConcurrency(
      Array.from({ length: WORKER_COUNT }, (_, i) => i),
      4,
      async (i) => {
        const name = `worker-${i + 1}`;
        const b0 = performance.now();
        const sbx = await client.createSandbox({
          templateID: "coding",
          preset: PRESET,
          idleTimeoutSec: 180,
          metadata: { demo: "letta-message-board", worker: name },
        });
        const bootMs = Math.round(performance.now() - b0);
        const activeStart = performance.now();
        const marker = JSON.stringify({ worker: name, nonce: `${i + 1}-${Date.now()}`, round: 0 });
        await client.exec(
          sbx.sandboxID,
          `printf '%s' '${marker}' > /tmp/worker-state.json`,
        );
        return {
          id: name,
          sandboxId: sbx.sandboxID,
          name,
          activeSec: (performance.now() - activeStart) / 1000 + bootMs / 1000,
          bootMs,
          pauseMs: [] as number[],
          wakeMs: [] as number[],
          stateIntactChecks: [] as boolean[],
        };
      },
    );
    workers.push(...spawned);
    console.log(`[boot] ${workers.length}/${WORKER_COUNT} workers ready in ${Math.round(performance.now() - tBoot0)}ms`);

    for (let round = 1; round <= ROUNDS; round++) {
      console.log(`\n[round ${round}/${ROUNDS}]`);
      if (round > 1) {
        console.log(`[idle] simulating ${THINK_MS}ms peer/LLM wait (all VMs paused at $0/hr)...`);
        await new Promise((r) => setTimeout(r, THINK_MS));

        await Promise.all(
          workers.map(async (w) => {
            const w0 = performance.now();
            await client.resumeSandbox(w.sandboxId);
            const wMs = Math.round(performance.now() - w0);
            w.wakeMs.push(wMs);
            w.activeSec += wMs / 1000;
          }),
        );
      }

      const roundActiveStart = performance.now();
      await Promise.all(
        workers.map(async (w, idx) => {
          const peer = workers[(idx + 1) % workers.length]!;
          const inbox = board.filter((p) => p.round === round - 1 && p.to === w.name);
          const note = inbox.length > 0 ? inbox[0]!.text : `init-finding-${w.name}`;

          const res = await client.exec(
            w.sandboxId,
            `node -e '
              const fs = require("node:fs");
              const st = JSON.parse(fs.readFileSync("/tmp/worker-state.json", "utf8"));
              const intact = st.worker === "${w.name}" && typeof st.nonce === "string";
              st.round = ${round};
              st.lastPeerNote = ${JSON.stringify(note)};
              fs.writeFileSync("/tmp/worker-state.json", JSON.stringify(st));
              const score = Math.round((${idx + 1} * 7 + ${round} * 13) % 41 + 10);
              console.log(JSON.stringify({ intact, worker: st.worker, score }));
            '`,
          );
          const line = res.stdout.trim().split("\n").pop() ?? "{}";
          const parsed = JSON.parse(line) as { intact?: boolean; score?: number };
          if (round > 1) {
            w.stateIntactChecks.push(Boolean(parsed.intact));
          }
          board.push({
            round,
            from: w.name,
            to: peer.name,
            text: `@${peer.name} try tile=${parsed.score ?? 16}`,
            atMs: Math.round(performance.now() - tStart),
          });
        }),
      );
      const execRoundSec = (performance.now() - roundActiveStart) / 1000;
      for (const w of workers) w.activeSec += execRoundSec;

      const tPause0 = performance.now();
      await Promise.all(
        workers.map(async (w) => {
          const p0 = performance.now();
          await client.pauseSandbox(w.sandboxId);
          w.pauseMs.push(Math.round(performance.now() - p0));
        }),
      );
      console.log(
        `[round ${round}] ${workers.length} posts written; all paused in ${Math.round(performance.now() - tPause0)}ms wall ($0/hr)`,
      );
    }

    const totalWallSec = (performance.now() - tStart) / 1000;
    const totalWallVmSec = totalWallSec * WORKER_COUNT;
    const totalActiveVmSec = workers.reduce((acc, w) => acc + w.activeSec, 0);
    const totalIdleSavedVmSec = Math.max(0, totalWallVmSec - totalActiveVmSec);

    const allPauses = workers.flatMap((w) => w.pauseMs);
    const allWakes = workers.flatMap((w) => w.wakeMs);
    const allChecks = workers.flatMap((w) => w.stateIntactChecks);
    const intactCount = allChecks.filter(Boolean).length;

    const noosferaCost = costForSeconds(totalActiveVmSec, RATE);
    const flatCompetitorCost = costForSeconds(totalWallVmSec, COMPETITOR_REF_USD_PER_HR);

    console.log("\n--- Summary ---");
    console.log(
      JSON.stringify(
        {
          pattern: "message-board-pause-wake",
          preset: PRESET,
          rateUsdPerHour: RATE,
          workers: WORKER_COUNT,
          rounds: ROUNDS,
          thinkMs: THINK_MS,
          postsTotal: board.length,
          pauseP50Ms: percentile(allPauses, 50),
          pauseP95Ms: percentile(allPauses, 95),
          wakeP50Ms: percentile(allWakes, 50),
          wakeP95Ms: percentile(allWakes, 95),
          stateIntact: `${intactCount}/${allChecks.length}`,
          totalWallSec: Number(totalWallSec.toFixed(2)),
          totalWallVmSec: Number(totalWallVmSec.toFixed(2)),
          totalActiveVmSec: Number(totalActiveVmSec.toFixed(2)),
          idleNotBilledVmSec: Number(totalIdleSavedVmSec.toFixed(2)),
          noosferaCostUsd: Number(noosferaCost.toFixed(6)),
          noosferaCostLabel: formatUsd(noosferaCost),
          flatCompetitorCostUsd: Number(flatCompetitorCost.toFixed(6)),
          flatCompetitorCostLabel: formatUsd(flatCompetitorCost),
        },
        null,
        2,
      ),
    );
  } finally {
    console.log(`\n[cleanup] deleting ${workers.length} sandbox(es)...`);
    await runWithConcurrency(
      workers.map((w) => w.sandboxId),
      6,
      (id) => client.deleteSandbox(id),
    );
    console.log("[cleanup] done.");
  }
}

await main();
