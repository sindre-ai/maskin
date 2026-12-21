# Model replay test

One command that tests any model on any Anthropic-format URL. It drives the Claude CLI the way a session does, so the model is judged through the same harness the product uses.

```
MODEL_API_KEY=... node scripts/model-replay/run.mjs \
  --base-url http://localhost:11434 --model qwen3.6:35b-a3b \
  --context-tokens 65536 [--loader] [--out result.json]
```

Needs `node` 20 or later and the `claude` CLI on the PATH. `--loader` runs everything through the on-demand tool loader (device sessions never see the full tool list). `node scripts/model-replay/run.mjs --help` lists every option.

## What it runs

1. **Tool-list probe.** Serves all 126 Maskin tool definitions plus one last tool and asks the model to use the last tool of its list. A server with too little context cuts the list and fails here, so a silent cut shows before any replay counts.
2. **Tool checks.** Against the Maskin API of a **test workspace** (`MASKIN_API_URL`, `MASKIN_API_KEY`, `MASKIN_WORKSPACE_ID`): ten chained search calls, an actor round trip, three reply-language checks, and a nested write. The nested write sends an object inside an object and an array of objects through `create_objects` (its node metadata is free-form), reads it back, and always deletes what it created. The two checks that write need `--allow-writes` and `--actor-id`; without them they are skipped and the bar cannot pass. Never point this at a real workspace.
3. **Replays.** 8 inputs in `replays/`, 30 runs: 3 old judgement inputs (triage, small-fix classify, queue sweep) times 5, and 5 mention replies times 3. Each run is answered by a stub tool server from recorded, scrubbed results. Reads come from the recording, every write is acknowledged and recorded, never applied. No Maskin service is needed for them.

Each replay holds the prompt, the recorded tool results (`tape`), and what the strong model did (`expect`), which a run must also do: writes it must make, writes it must not make, reads it must make, text it must or must not say. `onlyWriteTools` limits which tools may write at all, and `everyWrite` says which fields every write of a tool must carry. `{{now-2h}}` in a recorded result becomes that long before the run.

The 5 mention inputs are real internal mentions of 21 Dec 2026 (our own people and agents only, no customer). Past sessions keep no tool calls, so there is nothing recorded to replay: the tool results are the live objects frozen into the file when the input was captured, and the expected behaviour comes from 3 fresh Claude runs per input, not from a recorded session. A replay has no agent persona, so it measures the model, not the agent. When the 3 fresh runs disagree with each other, the input has `reference.agree: false`, its `expect` holds only what all three did, and the result file flags it. Nobody picks one run as the reference.

A replay run misses for one or more reasons: `wrong_fields` (a call breaks the tool's own schema), `empty_fields` (a required field is empty), `fake_call` (tool-call text in the reply), `repetition_loop` (the reply repeats itself), `no_tool_effect` (the run ends clean and made no tool call the job needed), `expectation_mismatch` (it did something other than the strong model), `cli_error`, `timeout`. Nothing is repaired: counts are before any repair.

## The result file

One JSON file per run: the model and URL, the context the server reports (read from Ollama `/api/ps`, llama.cpp `/props` or `/v1/models`) next to the context you declared, the probe, each check, and for each replay run whether it matched, the reasons, wrong and empty fields, fake calls, tool calls, write attempts with their input, time per reply and tokens. The key is never written. `summary.missesByInput` lists the misses input by input (one bad input costs all its runs) and `summary.inputsWithDisagreeingReference` names the flagged inputs. The `bar` block says whether the pass bar held:

- at least 28 of the 30 replay runs match, and the full set of 30 was run
- every check passes and the probe passes
- zero fake tool calls anywhere

The exit code is 0 when the bar holds and 1 otherwise. `--only`, `--runs` and `--replays-only` make partial runs, which never pass the bar.

## Data rule

Replays go to whatever host serves the model. They hold our own people's and agents' work only: no customer personal data and no customer quotes. A test checks that no replay holds an email address. When you add a replay, read the recorded results and scrub or swap anything about a customer. The mention inputs were scrubbed this way: customer mentions were left out, the recorded results are trimmed to the object, its comments up to the mention, and its non-session links, and the one agent record is cut to name, type and description (the full record holds the agent's prompt and credential names).

## Tests

`node --test scripts/model-replay/model-replay.test.mjs` (the tests that start the Claude CLI skip themselves without it). CI does not run them yet: workflow files are protected paths, so a person adds the step after the register-oauth-client one in `.github/workflows/ci.yml`.

## Strong-model reference

`--base-url claude` runs the same replays on the Claude CLI's own login. Use it to confirm that a new replay's `expect` is what the strong model does, and run it more than once.

## Files

`run.mjs` the command. `checks.mjs` the probe and tool checks. `replays.mjs` the replay runner and judge. `detect.mjs` fake calls, repetition, schema checks. `stub-mcp.mjs` the tool server for replays and the probe. `cli-runner.mjs` the Claude CLI runner and the loader proxy (the real `docker/agent-base` code). `tools.json` a snapshot of the Maskin tool list. `mock-model.mjs` a scripted model for the tests. `scripts/openrouter-conformance.mjs` is the older OpenRouter-only script this replaces.
