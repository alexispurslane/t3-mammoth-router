# t3-mammoth-router

A durable Local ACP model router for T3 Code. It stays selected in the T3 Code **Model picker** across every turn and uses NeuralWatt `mammoth-1` (`POST /v1/systemone`) to choose the best `(provider, model, effort)` entry from your favorited T3 Code models, enriched with `models.dev` and Artificial Analysis v2 data.

## How it works

The binary speaks ACP v1 over stdio using `@agentclientprotocol/sdk` and talks back to T3 Code's thread-scoped MCP server (`T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`) using `@modelcontextprotocol/sdk`:

1. On every turn, the router reads your enabled favorited models from `orchestrator_capabilities` and expands each model across its advertised reasoning/effort levels (`reasoningEffort`, `effort`, `thought_level`, `variant`).
2. It filters candidates using `models.dev` so every option supports tool use, required input modalities (text plus image and any attachment types on turn 1, or every modality used so far on turn 2+), and the estimated session context length.
3. For each surviving candidate, it attaches an anonymous choice ID, weekly allowances, context length, Artificial Analysis v2 ratings (Intelligence Index, Coding Agent Index when non-null, Cost per task, time per task or median end-to-end latency rounded to whole minutes), and estimated switching cost and session output cost.
   The executable embeds 174 AA-Omniscience v1.1 measurements from Artificial Analysis (November 28, 2026). Exact release and effort matches add net score and hallucination rate. Mammoth uses net score as a user-selected proxy for design judgment and discounts hallucination risk only for claims covered by a repeatable machine check or an objective metric with a relevant acceptance condition. Benchmark times round to the nearest tenth of a minute (six seconds).
   Choices omit ultra-prefixed efforts. The request identifies the current tuple by its anonymous option ID and labels shared weekly allowances with a common pool ID.
4. It sends one `choice` decision request to NeuralWatt `mammoth-1` and dispatches the turn to a single persistent **Backing worker thread** inside T3 Code (`delegate_task` on turn 1, then `t3_thread_configure` plus `t3_thread_send` or attachment upload on later turns). T3 Code owns all subscription auth, provider adapters, and cross-provider context handoffs.
5. It polls `t3_thread_read` incrementally, relays thoughts, tool calls, and assistant replies back onto **Main thread** over ACP, and maps ACP `session/cancel` to `task_cancel`.

## Build with Nix and Bun AOT

The Nix flake pins Bun `1.4.5` for ahead-of-time compilation (`bun build --compile --aot`):

```powershell
nix develop --command bash -c 'bun install && bun test && bun run typecheck && bun run build'
```

The standalone native executable is written to `dist/t3-mammoth-router`.

## Verify the worker relay

Run the relay regression tests from the repository root:

```powershell
nix develop --command bun test tests/acpAgent.test.ts tests/t3McpClient.test.ts
```

The ACP tests check the order of parent notifications, delivery of an in-progress call before the worker finishes, duplicate polls, command output, PNG preview results, and HTML attachment references. The HTTP test splits an item across text offsets and puts a later item on a second page of an already completed run.

For a live check, start a fresh Mammoth session and ask the worker to send a short commentary message, print a known string with a command, run `html_preview` and `html_render` on a small page, and send a final reply. Compare the worker and parent using `t3_thread_read` with `view: "activity"`. Match message text, command output, tool names, arguments, and results in order. The parent's render should reference the worker's attachment ID and dimensions. Subtract each matched worker item's final `updatedAt` from its parent item's final `updatedAt` to measure projection delay. This measures publication to the parent timeline; browser paint has its own timing.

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

## Subscription quota and model preferences

The router can read native provider quota snapshots from T3's existing WebSocket API. It matches each snapshot to the provider instance that would handle the turn. The router skips models with an applicable exhausted quota and sends two weekly readings to Mammoth for each eligible effort level. One covers the provider and one covers the model or model family. Each reading gives the remaining percentage and time to reset when available. A missing reading is `unknown`. Only windows marked weekly or lasting 10,080 minutes qualify. It treats snapshots older than 15 minutes, windows past their reset time, and unavailable responses as unknown. Managed ChatGPT connections can return a link to account usage in place of quota numbers.

Add these keys to the router config if you want to use the same preferences as this example:

```json
{
  "t3UsageServerOrigin": "http://127.0.0.1:3773",
  "t3UsageTokenFile": "/Users/you/.config/t3-mammoth-router/t3-usage.key",
  "routingPreferences": {
    "conserveQuotaFor": [
      { "providerInstanceId": "antigravity", "modelId": "gemini-4-neon" }
    ]
  }
}
```

Auto and Fast reserve the models in `conserveQuotaFor` when their quota is unknown or their remaining share is at most 10%. Deep can select a reserved model. Auto and Fast can also select a reserved model if every other eligible choice is unavailable. An exhausted quota excludes the model in all profiles.

On macOS or Linux, issue the read-scoped T3 credential and write it to the configured token file:

```powershell
bash -c 'umask 077; t3 auth session issue --scope orchestration:read --ttl 30d --label "Mammoth quota reader" --token-only > "$HOME/.config/t3-mammoth-router/t3-usage.key"'
```

The router loads the credential when it starts. Renew it and restart the router when it expires. `T3_USAGE_TOKEN_FILE` or `T3_USAGE_TOKEN` can supply the credential. `T3_USAGE_SERVER_ORIGIN` can supply the origin. The router can infer an origin from a loopback MCP endpoint. A non-loopback origin requires HTTPS.

### Custom model directions

The server accepts a top-level `modelDirections` array. In this example Mammoth sees the sentence on each Sol option whenever at least one Opus effort is eligible:

```json
{
  "modelDirections": [
    {
      "whenAvailable": ["claudeAgent|claude-opus-5-5"],
      "applyTo": ["codex|gpt-6.2-sol"],
      "text": "The user prefers to save this option for a different turn. Choose another eligible option."
    }
  ]
}
```

Use `providerInstanceId|modelId` for all efforts, or append a comma-separated effort list, e.g. `codex|gpt-6.2-astra|low,medium`. All selectors in `whenAvailable` must match an eligible option. Omit that field for unconditional directions. Each option matching any selector in `applyTo` receives the text once. Matching directions appear in configuration order. Only the text reaches Mammoth, so use “this option” in place of model names to preserve anonymity. All three profiles include the directions. They express preferences and leave the options selectable. The deterministic fallback does not interpret prose. Restart the router process after changing its configuration.

## Register in T3 Code

1. Open **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set the executable path to `/path/to/t3-mammoth-router/dist/t3-mammoth-router`.
3. Optionally pass `NEURALWATT_API_KEY` and `ARTIFICIAL_ANALYSIS_API_KEY` in the provider environment variables, or store key file paths in `~/.config/t3-mammoth-router/config.json`.
4. Star the subscription and API models you want the router to choose among in T3 Code.
5. Select **T3 Mammoth Router** (`Auto`, `Fast`, or `Deep`) in the **Model picker** on any thread.
