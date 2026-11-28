# Design: t3-mammoth-router

## Goal

Provide a durable Local ACP agent executable for T3 Code that routes every user turn across the user's favorited `(providerInstanceId, model, effort)` choices using NeuralWatt `mammoth-1`, enriched with `models.dev` capability/pricing data and Artificial Analysis benchmark ratings.

## Architecture (Design 2: T3-backed ACP relay)

The router stays selected on the user's **Main thread** and never spawns downstream provider CLIs itself. Instead, it drives one persistent **Backing worker thread** inside T3 Code through **T3 MCP**:

1. **Config (`src/config.ts`)**: Loads API keys (direct env or file paths), endpoints, cache/state paths, and polling intervals.
2. **Catalogs (`src/catalog.ts`)**: Caches `models.dev/api.json` and Artificial Analysis `/api/v2/language/models/free` (paginated across all pages, or `/api/v2/language/models` on Pro) with stale-while-revalidate refresh on disk. Matches T3 `(providerInstanceId, driverKind, modelId, effort)` pairs to `models.dev` records and Artificial Analysis effort variants.
3. **Candidates & Session Costing (`src/candidates.ts`)**: Filters `orchestrator_capabilities` to `canRunCrossProviderChildTask === true` and `favorite === true`, expands each model across its advertised reasoning/effort option values, enforces capability and context-length constraints (requiring tool use and image support plus prompt modalities on turn 1, or all modalities seen in the session on turn 2+), computes uncached session read cost and session output cost using `models.dev` tiered pricing, and formats compact candidate cards for `mammoth-1`.
4. **Decision Engine (`src/mammoth.ts`)**: Calls `POST https://api.neuralwatt.com/v1/systemone` with `model: "mammoth-1"`, a token-bounded `state` summary (fitting within the 16,384-token window), and a `choice` question whose `criteria` map each candidate key to its compact card.
5. **Session Store (`src/sessionStore.ts`)**: Persists `(acpSessionId -> SessionRecord)` atomically on disk so `loadSession` survives T3 Code restarts and tracks `backingWorkerThreadId`, `lastWorkerModelSelection`, `lastReadPosition`, `turnCount`, `usedModalities`, `estimatedInputTokens`, `estimatedOutputTokens`, and compact rolling history.
6. **T3 MCP Client (`src/t3McpClient.ts`)**: Wraps `@modelcontextprotocol/sdk` (`Client` + `StreamableHTTPClientTransport`) over `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION` for `orchestrator_capabilities`, `delegate_task`, `t3_thread_configure`, `t3_thread_send`, attachment upload/send, `t3_thread_read`, and `task_cancel`.
7. **ACP Agent (`src/acpAgent.ts` + `src/index.ts`)**: Wraps `@agentclientprotocol/sdk` (`AgentSideConnection`, `ndJsonStream`) over stdio, advertises routing profiles (`auto`, `fast`, `deep`), handles `initialize`, `newSession`, `loadSession`, `setSessionModel`, `prompt`, and `cancel`, and relays worker activity updates as ACP `session/update` notifications.

## Artificial Analysis Free-tier metric mapping

| Desired metric | Free API source | Pro API upgrade |
|---|---|---|
| Cost per task | `artificial_analysis_intelligence_index_cost.cost_per_task.total_cost` | Same |
| Time per task | `performance.median_end_to_end_response_time_seconds` + `median_output_tokens_per_second` | `performance_v3.time_per_task_seconds` when present |
| Intelligence Index | `evaluations.artificial_analysis_intelligence_index` | Same |
| Coding Agent Index | `evaluations.artificial_analysis_engineering_index` (when `coding_index` is null) | `artificial_analysis_coding_index` when present |
| AA-Omniscience v1.1 Accuracy | Omitted when absent on Free tier | Included automatically if present |
