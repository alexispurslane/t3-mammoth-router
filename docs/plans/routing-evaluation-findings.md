# Mammoth Auto evaluation findings

Mammoth matched none of the user's first choices and chose one of the user's ranked options on 3 of 11 labeled sessions. It chose Codex on all 12 sessions. The repeated baseline chose the same model and effort in all 12 cases.

| Run | First choices matched, out of 11 | Any ranked choice matched, out of 11 | Codex picks, out of 12 |
|---|---:|---:|---:|
| Baseline | 0 | 3 | 12 |
| Without quality scores | 0 | 2 | 12 |
| Without Artificial Analysis data | 0 | 2 | 12 |
| Baseline repeated | 0 | 3 | 12 |
| Baseline with candidate order reversed | 1 | 2 | 7 |

Removing quality scores kept the benchmark cost and latency data. Removing all Artificial Analysis data also removed benchmark cost and latency. Both variants kept the estimated session costs from models.dev. Neither improved agreement. Reversing the candidate order changed 7 of 12 choices. It added four Claude picks and one Gemini pick. These runs show that order affects choices with this candidate set. They do not establish which order is best.

## Method

Mammoth received each synthetic session at its fourth user request, using the router's candidate construction, context and decision code. The replay used the 38 eligible configurations from the last captured T3 Code favorites, with Codex first. The fictional sessions had no assigned incumbent worker. Token counts came from the transcript text. No chosen coding model was invoked. All 60 decision calls returned Mammoth choices.

Extra was mapped to the configured xhigh effort. Either Opus effort counted as rank two for A3. D1 had two ranked choices and D3 had no ranking. DeepSeek V4.1 Flash Medium was not in the captured candidate set. Its position in A1 and A2 was preserved, and both cases still had two eligible ranked choices.

The survey measures agreement with one user's stated preferences. It cannot measure coding success, factual accuracy, or how a model's Low setting affects factual errors. The candidate order result gives a reason to test multiple balanced orders before deciding whether to add scores.

## Provider order follow-up

Mammoth chose Codex in 86 of 96 calls. Rotating providers through the list changed at least one pick in 9 of 12 sessions. For each of the four provider rotations, I submitted the candidates twice. The second call reversed the order of the candidates within each provider. Each candidate appeared in every call with the same description, scores, and session costs.

| Selection method | First choices matched, out of 11 | Any ranked choice matched, out of 11 | Codex picks, out of 12 |
|---|---:|---:|---:|
| Original candidate order | 0 | 3 | 12 |
| Best single order on these cases | 2 | 5 | 7 |
| Highest mean probability across all eight orders | 0 | 3 | 12 |
| Most wins across all eight orders | 0 | 3 | 12 |

Codex won at least six of the eight orders on every session. Averaging the probabilities and counting wins both left the first-choice agreement at zero. The best single order led with Claude, followed by NeuralWatt, Antigravity, and Codex. It is the best order on these cases because we picked it after seeing the results. Its performance on another set is unknown.

The follow-up kept the benchmark inputs fixed. The results give no basis to attribute the remaining Codex preference to any one input field. [Per-order decisions and probabilities](routing-evaluation-order-results.json)

## What drives Codex selections

Two follow-up experiments kept the conversation, candidate set, and two candidate orders fixed. One order began with Codex and the other began with Claude. They measured the provider on the winning option and the sum of the probabilities that Mammoth assigned to the 12 Codex options.

On four sessions in both orders, the original choice stayed the same in all eight decisions when the opening instruction referred to a user request instead of a coding assistant turn. Removing model descriptions, replacing the candidate IDs with numbered IDs, and masking the names of models and providers each reproduced seven of eight original choices. Masking names also removed descriptions, used numbered IDs, and standardized the effort option name.

The numerical inputs still mattered with names masked. On six sessions in both orders, Codex received 69.5% of the total probability on average with the full set of numbers. Removing Artificial Analysis scores, costs, and times lowered that average to 46.7%. Codex still won ten of those twelve decisions because its alternatives split the remaining probability. Removing only the session cost estimates did not reduce Codex's share. Those estimates use models.dev API prices, so they are a different input from the price a user pays for a subscription turn.

The candidate layout mattered even with no numbers. On the same six sessions, Codex won all twelve decisions when cards contained only anonymous model and provider labels plus effort. With identical cards, the winning candidate came from the first provider in all twelve decisions. On the four-session control set, cards that showed only the effort and used the same generic name on every card selected Codex twice in eight calls. Changing the numbered IDs put Codex at three of eight. Adding anonymous model and provider labels with their letters rotated put Codex at six of eight.

The results support two factors. Benchmark data increases the probability that Mammoth gives Codex in these inputs. Candidate grouping and order can also favor Codex when Mammoth sees only effort. The tests do not identify Mammoth's internal rule or establish which candidates can perform these tasks best. The first exploratory run hit a rate limit on its last case. The completed control and numerical runs contain 124 decisions. [Decisions and probability totals](routing-evaluation-codex-inputs.json)

## Numbered candidate IDs without identity or effort

I replayed the twelve sessions in the original Codex-first order and the Claude-first order from the earlier rotation. Both runs gave each candidate a numbered ID and held the order, session text, and Auto instruction fixed. Each ID mapped back to the same provider, model, and effort in both orders.

In the numerical version, each criterion contained context size, available Artificial Analysis values, and estimated session costs. It contained no model name, provider name, model description, effort setting, or marker for scores borrowed from a nearby effort. In the ID-only version every criterion was an empty string, which the API accepted.

| Input | Provider listed first | Codex picks, out of 12 | Gemini picks, out of 12 | Claude picks, out of 12 | First choices matched, out of 11 | Any ranked choice matched, out of 11 |
|---|---|---:|---:|---:|---:|---:|
| Original | Codex | 12 | 0 | 0 | 0 | 3 |
| Numbers and numbered IDs | Codex | 7 | 5 | 0 | 3 | 5 |
| Numbered IDs only | Codex | 10 | 0 | 2 | 0 | 0 |
| Original | Claude | 7 | 5 | 0 | 2 | 5 |
| Numbers and numbered IDs | Claude | 2 | 10 | 0 | 2 | 4 |
| Numbered IDs only | Claude | 0 | 0 | 12 | 0 | 2 |

Both numerical runs chose Gemini 4 Neon High for the live index rebuild and Gemini 4 Neon Medium for stale search results. Both were first choices in the survey. With no data beside the IDs, the first provider still won 22 of 24 calls. The interpretation is limited to the two orders and twelve sessions tested. The numerical run removed identity and effort together, so it cannot attribute the change to either field alone. [Exact criteria, IDs, and probability vectors](routing-evaluation-opaque-ids.json)

## Explicit preference and quota instructions

The interrupted replay completed ten sessions in both candidate orders, with 60 Mammoth decisions across three instruction variants. Each run used the existing numerical criteria and the same numbered IDs. The added instructions named the IDs for Opus, Sol, and Gemini as needed. The Opus instruction said to prefer a suitable Opus option over Sol, even when scores or API costs favored Sol. The Gemini instruction said its subscription allowance was limited and to spend it only for a substantial benefit.

| Added instruction | Opus picks, out of 20 | Gemini picks, out of 20 | Sol picks, out of 20 | Astra picks, out of 20 |
|---|---:|---:|---:|---:|
| None (saved baseline) | 0 | 14 | 4 | 2 |
| Opus over Sol | 20 | 0 | 0 | 0 |
| Conserve Gemini | 0 | 0 | 13 | 7 |
| Both instructions | 20 | 0 | 0 | 0 |

The Opus instruction changed decisions even where the original winner was Gemini or Astra. A rule that only removes Sol when a suitable Opus is available would preserve other models as options. The Gemini instruction reduced use to zero in this sample. It had no current quota percentage or reset time to guide how much to conserve. [Completed replay decisions](routing-evaluation-preferences.json)
