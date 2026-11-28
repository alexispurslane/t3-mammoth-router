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
