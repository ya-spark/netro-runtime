# Long tasks

A job asks its model again after every step, and sends all the earlier steps with it. So a long job grows until the model can no longer read it, and each step costs more than the last. Two things keep that in hand. Both work with every framework and need no setting.

## The steps are put in short

Before each question to the model, the runtime looks at how long the job has become. It acts when the job fills about 70% of what the model can read, or when its steps pass about 120,000 tokens.

1. The model writes a record of the steps so far: what was done, with exact names and ids, what went wrong, what the user decided, and what is left.
2. That record takes the place of the steps. The instructions, the chat and every message from the user stay word for word.
3. The job goes on from there. The record is saved with the job, so a restart does not lose it.

- **No step is kept as it was.** The newest Claude models refuse a conversation in which something before their own thinking has changed, so keeping only the last few steps would fail.
- **A record gives no permission.** It is marked as information. Every action still goes through the permission rules, and a yes from before is not used again.
- **If the model writes no record**, the runtime makes a plain list of the tools that were used and the start of what each gave back.
- **One very long result** reaches the model without its middle, with a line that says how much was left out. The most is a quarter of what the model can read, or 100,000 characters.
- **Lengths are estimates**, at three characters for a token.

## What repeats costs less

Claude can keep what it has read for five minutes, and reading that again costs between a tenth and a fortieth of the price. The runtime marks what to keep whenever an agent has tools, with a Claude key and on AWS Bedrock. The first reading costs a quarter more, so it pays off from the second question.

The start of the instructions is the same from one job to the next, so it is kept across jobs too. What changes, such as the date and what the agent remembers about the question, comes after it.

The costs on the screen count this. Where a provider gives a lower price by itself and the runtime does not know it, the full price is counted. A model plugin says what it costs with `cacheRead` and `cacheWrite` in its price, and how much was read that way with `cacheReadTokens` and `cacheWriteTokens`.

## For a framework plugin

Call `shortened(run, messages)` before `ask`, and save what it returns if it is not the same list. Turn what a tool gives back into text with `resultText(run, result)`. Both are in `@netro-runtime/plugin-sdk/agent`.
