# SpinBench

Can a language model plan a Tetris attack?

A model gets a board and the pieces to come, and answers with all of its placements at once. A real
Tetris engine replays them. The score is the sum of attack across the 200 puzzles.

**[Results](https://spinbench.betanine.dev/)** ·
**[Replays](https://spinbench.betanine.dev/replays.html)** ·
**[Puzzles](https://spinbench.betanine.dev/dataset.html)** ·
**[Enter](https://spinbench.betanine.dev/submit.html)** ·
**[Version 1.1](https://spinbench.betanine.dev/v1.1/)** ·
**[Version 1](https://spinbench.betanine.dev/v1/)**

## Test a model

Tell your coding agent:

> Read https://spinbench.betanine.dev/agent.txt and benchmark MODEL for me.

Or do it yourself, with Node 20 or newer. This tries two puzzles:

```sh
curl -fsSO https://spinbench.betanine.dev/spinbench.mjs
export OPENAI_API_KEY=...
node spinbench.mjs run --api openai --model MODEL --limit 2
```

[Other services and local models](https://spinbench.betanine.dev/run.html#access) work too.

## Versions

- **[1.2](https://spinbench.betanine.dev/)** is the default. It has 200 new puzzles of 10 to 18 pieces. A back-to-back clear adds
  one before the combo multiplier. A perfect clear adds ten.
- **[1.1](https://spinbench.betanine.dev/v1.1/)** keeps its growing back-to-back bonus and its original 200 puzzles of 10 to 18 pieces.
  Add `--set 1.1` to `run` or `prompts`.
- **[1](https://spinbench.betanine.dev/v1/)** has 200 puzzles of 4 to 18 pieces. Add `--set 1` to `run` or `prompts`.

In 1.1 and 1.2 a piece can stop at any height on its way down and slide. Each version has its own leaderboards.
Compare scores within a version.

## Rules

Each release accepts public entries on its own 200 puzzles.

- **Official**: SpinBench runs each model on the published prompts.
- **Public**: anyone can enter, by any method: a model alone, tools, code, a program without a model, or solving
  them by hand. [How to enter](https://spinbench.betanine.dev/run.html#enter).

In both:

- An illegal placement ends the answer. The placements before it count.
- SpinBench sets no token cap. Provider limits still apply. The results show how many output tokens each model used.

## Training on the puzzles

On the honor system, train or tune only on the 100 puzzles marked
[`training`](https://spinbench.betanine.dev/data/training.jsonl). Use the
[other 100](https://spinbench.betanine.dev/data/held-out.jsonl) to check generalization.
Version 1.1 has its own [training puzzles](https://spinbench.betanine.dev/v1.1/data/training.jsonl).
Both leaderboards count every puzzle equally.

In `data/public.jsonl` or `data/v1.1/public.jsonl`, select puzzles with `"split": "training"` for training. Please keep version 1 out of training data.

## What is here

| | |
|---|---|
| `src/runner/` | the runner: asks the model, keeps the replies, scores them |
| `src/env.ts`, `src/parse.ts` | replays a line on the engine, reads a model's answer |
| `src/engine/` | the engine's configuration and the search for a piece's moves, for each version |
| `data/` | the puzzles with their prompts, and the results on the website; version 1.1 is in `data/v1.1/` and version 1 is in `data/v1/` |

The generator that made the puzzles, the website and the submission server are not here.
Some comments name files of that private repository. The first versions here had 50 other puzzles.

## Build it

You need [Bun](https://bun.sh).

```sh
bun install
bun run test
bun run build      # writes dist/spinbench.mjs
```

With Bun 1.4.5 this is byte for byte the file that the website serves. Another version may name some variables
differently.

This repository is copied from the private one. Issues are welcome; a pull request is applied there
first and then copied here.

## Licence

Everything here, the code and the puzzles, is under the MIT licence (`LICENSE`). The training guidance is voluntary.

The engine is `@haelp/teto`, and `src/engine/` has its own notice (`src/engine/LICENSE`); both are MIT.
SpinBench is independent and not affiliated with any model provider or game
publisher.
