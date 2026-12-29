# Noosfera Swarm Demo

Runnable reference implementations of the two multi-agent swarm patterns studied in Letta AI's *"Studying Swarm Architectures"* blog post, executed on real **Noosfera Cloud** Firecracker microVMs:

1. **Dynamic Workflow (`/fork` fan-out)** — boot 1 base microVM, stage your workload once, pause it at `$0/hr`, then `POST /fork` into 20 parallel worker microVMs sharing the snapshot via Copy-on-Write.
2. **Message Board (`$0/hr` pause / wake)** — workers coordinate via `@mentions` on a shared message board, sleep at `$0/hr` whenever waiting for peers or LLM turns, and wake with RAM and `/tmp` state intact.

## Why This Matters for Swarms

Letta's study found that swarms unlock big gains over single agents (for example, 61 parallel workers in Dynamic Workflows or peer-to-peer Message Boards), but chatty coordination and waiting times make always-on compute expensive.

Noosfera Cloud pairs two primitives specifically for bursty, idle-heavy swarms:

- **`POST /sandboxes/:id/fork`** clones live processes, RAM, and disk so parallel workers skip redundant installs.
- **`POST /sandboxes/:id/pause` & `/resume`** stops billing completely (`$0/hr`) during peer/LLM wait time while keeping memory intact for sub-second wake.

## Quickstart

Requires [Bun](https://bun.sh) and a Noosfera Cloud API key (`nsk_...` from [console.noosfera.si](https://console.noosfera.si/login)).

```bash
export E2B_DOMAIN="cloud.noosfera.si"
export E2B_API_KEY="nsk_your_key"

# Pattern 1: 20 parallel forked workers
bun run workflow -- --workers 20 --preset agent-micro --concurrency 4

# Pattern 2: Message Board with $0/hr pause/wake between turns
bun run board -- --workers 6 --rounds 2 --preset agent-micro --think-ms 3000
```

## Measured Live Results (2026-12-29)

Both runs executed end-to-end from a remote client against `https://api.cloud.noosfera.si` on `agent-micro` (`$0.0059/hr` active, `$0/hr` paused; 32 GB bare-metal host). Latencies below are full client-to-host HTTP round-trips.

### 1. Dynamic Workflow (`--workers 20 --preset agent-micro --concurrency 4`)

| Metric | Measured Value |
| --- | --- |
| Base microVM boot | `4,179 ms` |
| Base pause (`$0/hr`) | `3,285 ms` |
| Workers forked & succeeded | **`20 / 20`** |
| Fork latency (wall / p50 / p95) | `9,531 ms` wall · `1,885 ms` p50 · `1,949 ms` p95 |
| Parallel exec (20 VMs) | `9,403 ms` wall · `9,159 ms` p50 · `9,400 ms` p95 |
| Host free RAM with 20 running VMs | **`30,474 MB`** (of `32,095 MB` total) |
| Total wall clock | `27.23 s` |
| Total active VM-seconds billed | `280.59 s` |
| **Noosfera total cost** | **`$0.000460`** |
| Reference flat `$0.33/hr` (same active / wall VM-s) | `$0.0257` active / `$0.0499` wall |

### 2. Message Board (`--workers 6 --rounds 2 --preset agent-micro --think-ms 3000`)

| Metric | Measured Value |
| --- | --- |
| Workers booted (6 parallel) | `6,164 ms` wall |
| Posts exchanged across 2 rounds | `12` |
| Pause latency (p50 diff / p95 first) | **`1,074 ms`** p50 · `5,265 ms` p95 |
| Wake latency over HTTP (p50 / p95) | **`791 ms`** p50 · `794 ms` p95 |
| `/tmp` state intact after sleep/wake | **`6 / 6`** |
| Total wall VM-seconds vs billed active | `115.85 s` wall · **`41.93 s` billed** |
| Idle VM-seconds **not billed (`$0/hr`)** | **`73.92 s`** (`63.8%` of run) |
| **Noosfera total cost** | **`$0.000069`** |
| Reference flat `$0.33/hr` (wall VM-s) | `$0.0106` |

## Cleanup Guarantee

Both scripts delete every base and forked sandbox inside a `finally` block. Post-run `/health` confirmed `running: 0`.

## Pricing Reference

| Preset | Spec | Active rate | Paused rate |
| --- | --- | --- | --- |
| `agent-pico` | 1 vCPU / 256 MB | `$0.0057/hr` | `$0/hr` |
| `agent-micro` | 1 vCPU / 512 MB | `$0.0059/hr` | `$0/hr` |
| `agent-nano` | 1 vCPU / 1 GB | `$0.0063/hr` | `$0/hr` |
| `agent-lite` | 1 vCPU / 2 GB | `$0.0070/hr` | `$0/hr` |
| `agent-std` | 2 vCPU / 4 GB | `$0.014/hr` | `$0/hr` |
| `agent-pro` | 4 vCPU / 8 GB | `$0.028/hr` | `$0/hr` |

## Links

- [noosfera.si](https://noosfera.si/) — Agent Cloud Sandboxes & Model Factory
- [console.noosfera.si](https://console.noosfera.si/login) — Launch sandboxes & grab an `nsk_` key
