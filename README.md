# SpinBench

Can a language model plan a Tetris attack?

A model gets a board and the pieces to come, and answers with all of its placements at once. A real
Tetris engine replays them. The score is the attack sent.

**[Results](https://spinbench.betanine.dev/)** ·
**[Replays](https://spinbench.betanine.dev/replays.html)** ·
**[Puzzles](https://spinbench.betanine.dev/dataset.html)** ·
**[Enter](https://spinbench.betanine.dev/submit.html)**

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

## Rules

There are two leaderboards:

- **Official**: 200 private puzzles, run by SpinBench itself. Runs without tools so far; with tools follow.
- **Public**: the 50 puzzles here. Anyone can enter, by any method: a model alone, tools, code, or a program without
  a model. [How to enter](https://spinbench.betanine.dev/run.html#enter).

In both:

- An illegal placement ends the answer. The placements before it count.
- No limit on tokens. The results show how many each model used.

The 50 puzzles here are public, so a model may have seen them. The official leaderboard uses others.

## What is here

| | |
|---|---|
| `src/runner/` | the runner: asks the model, keeps the replies, scores them |
| `src/env.ts`, `src/parse.ts` | replays a line on the engine, reads a model's answer |
| `src/engine/` | the engine's configuration and the search for a piece's moves |
| `data/` | the 50 public puzzles with their prompts, and the results on the website |

The private puzzles, the generator that made them, the website and the submission server are not here.
Some comments name files of that private repository.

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

Everything here, the code and the 50 public puzzles, is under the MIT licence (`LICENSE`). Please keep the
puzzles out of training data all the same. The 200 private puzzles are not covered.

The engine is `@haelp/teto`, and `src/engine/` has its own notice (`src/engine/LICENSE`); both are MIT.
SpinBench is independent and not affiliated with any model provider or game
publisher.
