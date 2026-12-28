# SpinBench

Can a language model plan a Tetris attack?

A model gets a board and the pieces to come, and answers with all of its placements at once. A real
Tetris engine replays them. The score is the attack sent.

**[Results](https://spinbench.betanine.dev/)** ·
**[Replays](https://spinbench.betanine.dev/replays.html)** ·
**[Puzzles](https://spinbench.betanine.dev/dataset.html)** ·
**[Enter](https://spinbench.betanine.dev/submit.html)** ·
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

- **1.1**, the default since 27 December 2026: 200 puzzles of 10 to 18 pieces, with odd boards and piece orders. A piece
  may stop at any height on its way down and slide.
- **1**: 200 other puzzles of 4 to 18 pieces. It stays open: add `--set 1` to `run` and `prompts`.

Each has its own leaderboards. Their scores do not compare.

## Rules

A version has two leaderboards, with the same 200 puzzles:

- **Official**: run by SpinBench itself. So far these runs are on version 1, without tools.
- **Public**: anyone can enter, by any method: a model alone, tools, code, a program without a model, or solving
  them by hand. [How to enter](https://spinbench.betanine.dev/run.html#enter).

In both:

- An illegal placement ends the answer. The placements before it count.
- No limit on tokens. The results show how many each model used.

## Training on the puzzles

The 200 puzzles of version 1.1 are two halves that are equally hard:

- **Training**, 100 puzzles: free for anything, training included.
- **Held out**, 100 puzzles: just as public, but please do not train or tune on them. The leaderboards rank by these.

Nothing enforces it; this is an honor system. Each puzzle in `data/public.jsonl` says which half it is in (`split`), and the
website has a file for each: [training.jsonl](https://spinbench.betanine.dev/data/training.jsonl),
[held-out.jsonl](https://spinbench.betanine.dev/data/held-out.jsonl). Please keep all of version 1 out of training data.

## What is here

| | |
|---|---|
| `src/runner/` | the runner: asks the model, keeps the replies, scores them |
| `src/env.ts`, `src/parse.ts` | replays a line on the engine, reads a model's answer |
| `src/engine/` | the engine's configuration and the search for a piece's moves, for each version |
| `data/` | the puzzles with their prompts, and the results on the website; version 1 is in `data/v1/` |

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

Everything here, the code and the puzzles, is under the MIT licence (`LICENSE`). The request not to train on the held-out
puzzles is a request, not a term of the licence.

The engine is `@haelp/teto`, and `src/engine/` has its own notice (`src/engine/LICENSE`); both are MIT.
SpinBench is independent and not affiliated with any model provider or game
publisher.
