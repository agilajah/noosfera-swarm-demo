export const PRESET_RATES_USD_PER_HR: Record<string, number> = {
  "agent-pico": 0.0057,
  "agent-micro": 0.0059,
  "agent-nano": 0.0063,
  "agent-lite": 0.007,
  "agent-std": 0.014,
  "agent-pro": 0.028,
};

export const COMPETITOR_REF_USD_PER_HR = 0.33;

export interface SandboxView {
  sandboxID: string;
  templateID?: string;
  preset?: string;
  cpuCount?: number;
  memoryMB?: number;
  state?: string;
  startedAt?: string;
  metadata?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface HealthSnapshot {
  ok: boolean;
  counts?: {
    running?: number;
    paused?: number;
    totalActive?: number;
  };
  hostCapacity?: {
    totalMemoryMb?: number;
    liveMemAvailableMb?: number;
    utilizationPct?: number;
    estimatedRemainingMicroAgents?: number;
    estimatedRemainingLiteAgents?: number;
    memoryPressureState?: string;
  };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx]!);
}

export function parseArg(name: string, fallback: string): string {
  const args = process.argv.slice(2);
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] !== undefined) return args[idx + 1]!;
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return fallback;
}

export function formatUsd(amount: number): string {
  if (amount === 0) return "$0.0000";
  if (amount < 0.01) return `$${amount.toFixed(6)}`;
  return `$${amount.toFixed(4)}`;
}

export function costForSeconds(seconds: number, rateUsdPerHour: number): number {
  return (Math.max(0, seconds) / 3600) * rateUsdPerHour;
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await worker(items[idx]!, idx);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

export class NoosferaClient {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts?: { domain?: string; apiKey?: string }) {
    const rawDomain = opts?.domain ?? process.env.E2B_DOMAIN ?? "cloud.noosfera.si";
    this.baseUrl = rawDomain.startsWith("http")
      ? rawDomain.replace(/\/+$/, "")
      : `https://api.${rawDomain}`;
    this.apiKey = opts?.apiKey ?? process.env.E2B_API_KEY ?? process.env.NOOSFERA_API_KEY ?? "";
    if (!this.apiKey) {
      throw new Error(
        "Missing E2B_API_KEY. Set E2B_DOMAIN=cloud.noosfera.si and E2B_API_KEY=nsk_... in your environment.",
      );
    }
  }

  private async request<T>(
    method: string,
    path: string,
    opts?: {
      body?: unknown;
      timeoutMs?: number;
      idempotencyKey?: string;
      retries?: number;
    },
  ): Promise<T> {
    const maxRetries = opts?.retries ?? 2;
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const backoffs = [400, 1200, 2500];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers: Record<string, string> = {
        "X-API-Key": this.apiKey,
      };
      if (opts?.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      if (opts?.idempotencyKey) {
        headers["Idempotency-Key"] = opts.idempotencyKey;
      }

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: ac.signal,
        });
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        if (res.ok) {
          return (text ? JSON.parse(text) : undefined) as T;
        }
        const retryable = res.status === 502 || res.status === 503 || res.status === 504;
        if (retryable && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, backoffs[attempt] ?? 1500));
          continue;
        }
        throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const transient =
          /ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|socket closed|abort/i.test(msg);
        if (transient && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, backoffs[attempt] ?? 1500));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`Exhausted retries for ${method} ${path}`);
  }

  async createSandbox(params: {
    templateID?: string;
    preset?: string;
    idleTimeoutSec?: number;
    timeoutSec?: number;
    metadata?: Record<string, string>;
  }): Promise<SandboxView> {
    return await this.request<SandboxView>("POST", "/v2/sandboxes", {
      body: {
        templateID: params.templateID ?? "coding",
        preset: params.preset ?? "agent-micro",
        idleTimeoutSec: params.idleTimeoutSec ?? 120,
        ...(params.timeoutSec ? { timeout: params.timeoutSec } : {}),
        ...(params.metadata ? { metadata: params.metadata } : {}),
      },
      idempotencyKey: `swarm-create-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    });
  }

  async forkSandbox(
    sourceId: string,
    params?: {
      idleTimeoutSec?: number;
      metadata?: Record<string, string>;
    },
  ): Promise<SandboxView> {
    return await this.request<SandboxView>(
      "POST",
      `/sandboxes/${encodeURIComponent(sourceId)}/fork`,
      {
        body: {
          idleTimeoutSec: params?.idleTimeoutSec ?? 120,
          ...(params?.metadata ? { metadata: params.metadata } : {}),
        },
        idempotencyKey: `swarm-fork-${sourceId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      },
    );
  }

  async exec(sandboxId: string, cmd: string, timeoutMs = 45_000): Promise<ExecResult> {
    return await this.request<ExecResult>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      {
        body: { cmd, timeoutMs },
        timeoutMs: timeoutMs + 10_000,
        retries: 1,
      },
    );
  }

  async pauseSandbox(sandboxId: string): Promise<void> {
    await this.request<void>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/pause`,
      {
        body: { memory: true },
        timeoutMs: 90_000,
        retries: 1,
      },
    );
  }

  async resumeSandbox(sandboxId: string): Promise<SandboxView> {
    return await this.request<SandboxView>(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/resume`,
      {
        body: { memory: true },
        timeoutMs: 45_000,
        retries: 1,
      },
    );
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    try {
      await this.request<void>("DELETE", `/sandboxes/${encodeURIComponent(sandboxId)}`, {
        timeoutMs: 20_000,
        retries: 1,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("HTTP 404")) throw err;
    }
  }

  async getHealth(): Promise<HealthSnapshot> {
    const res = await fetch(`${this.baseUrl}/health`);
    if (!res.ok) throw new Error(`HTTP ${res.status} GET /health`);
    return (await res.json()) as HealthSnapshot;
  }
}
