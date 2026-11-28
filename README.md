# t3-mammoth-router

A durable Local ACP model router for T3 Code. It stays selected in the T3 Code **Model picker** across every turn and uses NeuralWatt `mammoth-1` (`POST /v1/systemone`) to choose the best `(provider, model, effort)` entry from your favorited T3 Code models, enriched with `models.dev` and Artificial Analysis v2 data.

## How it works

The binary speaks ACP v1 over stdio using `@agentclientprotocol/sdk` and talks back to T3 Code's thread-scoped MCP server (`T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`) using `@modelcontextprotocol/sdk`:

1. On every turn, the router reads your enabled favorited models from `orchestrator_capabilities` and expands each model across its advertised reasoning/effort levels (`reasoningEffort`, `effort`, `thought_level`, `variant`).
2. It filters candidates using `models.dev` so every option supports tool use, required input modalities (text plus image and any attachment types on turn 1, or every modality used so far on turn 2+), and the estimated session context length.
3. For each surviving candidate, it attaches the model name, description, context length, Artificial Analysis v2 ratings (Intelligence Index, Coding Agent or Engineering Index, Cost per task, Time per task or Median E2E latency plus speed, and AA-Omniscience when present on a Pro key), and estimated uncached session read cost and session output cost.
4. It sends one `choice` decision request to NeuralWatt `mammoth-1` and dispatches the turn to a single persistent **Backing worker thread** inside T3 Code (`delegate_task` on turn 1, then `t3_thread_configure` plus `t3_thread_send` or attachment upload on later turns). T3 Code owns all subscription auth, provider adapters, and cross-provider context handoffs.
5. It polls `t3_thread_read` incrementally, relays thoughts, tool calls, and assistant replies back onto **Main thread** over ACP, and maps ACP `session/cancel` to `task_cancel`.

## Build with Nix and Bun AOT

The Nix flake pins Bun `1.4.5` for ahead-of-time compilation (`bun build --compile --aot`):

```powershell
nix develop --command bash -c 'bun install && bun test && bun run typecheck && bun run build'
```

The standalone native executable is written to `dist/t3-mammoth-router`.

## Configuration

The router reads environment variables first, then key files (`*_FILE`), then `~/.config/t3-mammoth-router/config.json` (or `T3_ROUTER_CONFIG`):

| Environment variable | Config file key | Purpose |
|---|---|---|
| `NEURALWATT_API_KEY` | `neuralwattApiKey` | NeuralWatt API key for `mammoth-1` |
| `NEURALWATT_API_KEY_FILE` | `neuralwattApiKeyFile` | Path to a file holding the NeuralWatt API key |
| `ARTIFICIAL_ANALYSIS_API_KEY` | `artificialAnalysisApiKey` | Artificial Analysis v2 API key |
| `ARTIFICIAL_ANALYSIS_API_KEY_FILE` | `artificialAnalysisApiKeyFile` | Path to a file holding the Artificial Analysis API key |
| `ARTIFICIAL_ANALYSIS_TIER` | `artificialAnalysisTier` | `free` (default) or `pro` |
| `NEURALWATT_ENDPOINT` | `neuralwattEndpoint` | Defaults to `https://api.neuralwatt.com/v1/systemone` |
| `NEURALWATT_MODEL` | `neuralwattModel` | Defaults to `mammoth-1` |
| `T3_ROUTER_CACHE_DIR` | `cacheDir` | Defaults to `~/.cache/t3-mammoth-router` |
| `T3_ROUTER_STATE_DIR` | `stateDir` | Defaults to `~/.local/state/t3-mammoth-router` |

Example `~/.config/t3-mammoth-router/config.json`:

```json
{
  "neuralwattApiKeyFile": "/Users/you/.config/t3-mammoth-router/neuralwatt.key",
  "artificialAnalysisApiKeyFile": "/Users/you/.config/t3-mammoth-router/aa.key",
  "artificialAnalysisTier": "free"
}
```

## Register in T3 Code

1. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set the executable path to `/path/to/t3-mammoth-router/dist/t3-mammoth-router`.
3. Optionally pass `NEURALWATT_API_KEY` and `ARTIFICIAL_ANALYSIS_API_KEY` in the provider environment variables, or store key file paths in `~/.config/t3-mammoth-router/config.json`.
4. Star the subscription and API models you want the router to choose among in T3 Code.
5. Select **T3 Mammoth Router** (`Auto`, `Fast`, or `Deep`) in the **Model picker** on any thread.
