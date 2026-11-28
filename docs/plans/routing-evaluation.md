# Evaluate Mammoth routing

Use twelve fictional sessions to measure how often Mammoth chooses the model and thinking level that Alexis would choose. Collect Alexis's rankings before showing or measuring Mammoth's choices.

## Sessions and labels

The session set crosses four task types with three difficulty levels. Each session contains three preceding exchanges and a final user request. An exchange consists of one user message and one assistant reply. The final user request is the routing decision to score. Keep the transcripts similar in length. Give the sessions realistic requests, constraints and previous attempts. Use fictional data and projects.

Ask the user for a short ranked list of three provider, model and thinking level combinations for each session. Show a summary that preserves what the user must know to make that choice. Freeze the transcripts and rankings before scoring.

## Scoring

Score the current Auto profile first. Use the current T3 Code favorites and their advertised thinking level options. Record the exact candidate set. For each transcript, build the same decision state and candidate descriptions that the router sends to Mammoth during a normal turn. Record Mammoth's choice without running the selected worker. Record fallback decisions separately so that a failed API call cannot count as a Mammoth choice.

Report the number of exact first-choice matches, the number of choices within the user's top three, and the user's rank for each choice. A match requires the provider, model, and thinking level to match. Compare variants by changing one group of inputs at a time. Reuse the same cases and labels. Twelve cases can show where to investigate. A separate set of labeled cases is needed to verify that a change generalizes.
