/**
 * Builds spinbench.mjs, the one file that other people download to run the benchmark
 * (docs/RUNNING.md): src/runner with the engine and the public puzzles in it.
 *
 *   bun run scripts/build-runner.ts [OUT]          # default tmp/runner/spinbench.mjs
 *
 * The site build calls buildRunner with the same puzzles that it offers for download, so the file and the site
 * always agree. The public repository has the same data files, so it builds the same runner.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { shortId } from "../src/short-id";
import type { RunnerData } from "../src/runner/main";
import type { RunnerPuzzle } from "../src/runner/score";

const ROOT = join(import.meta.dir, "..");
/** Where the public puzzles are: beside the site in the private repository, in data/ in the public one. */
export const PUBLIC_DATA = [join(ROOT, "site/data"), join(ROOT, "data")].find((d) => existsSync(join(d, "summary.json")))!;
const OWN_LICENCE = ["public/overlay/LICENSE", "LICENSE"].find((f) => existsSync(join(ROOT, f)))!;

/** One of each length in turn, so the first N puzzles are a fair sample; a middle one and a long one come first. */
const TURN = [[6, 6], [12, 14], [8, 8], [4, 4], [9, 11], [7, 7], [16, 18], [5, 5]] as const;
export function runnerOrder<T extends { readonly pieces: number }>(puzzles: readonly T[]): T[] {
  const groups = TURN.map(([lo, hi]) => puzzles.filter((p) => p.pieces >= lo && p.pieces <= hi));
  const out = Array.from({ length: Math.max(...groups.map((g) => g.length)) }, (_, i) => groups.flatMap((g) => g[i] ?? [])).flat();
  if (out.length !== puzzles.length) throw new Error("runner: a puzzle of an unknown length");
  return out;
}

const licence = (file: string): string => readFileSync(join(ROOT, file), "utf8").trim().split("\n").map((l) => ` * ${l}`.trimEnd()).join("\n");

export async function buildRunner(d: Omit<RunnerData, "head">): Promise<string> {
  // Every prompt starts with the same rules: kept once.
  const texts = d.puzzles.map((p) => p.prompt);
  let n = 0;
  while (n < texts[0]!.length && texts.every((t) => t[n] === texts[0]![n])) n++;
  const data: RunnerData = {
    ...d, head: texts[0]!.slice(0, n),
    puzzles: runnerOrder(d.puzzles).map(({ id, pieces, board, hold, queue, prompt }: RunnerPuzzle) => ({ id, pieces, board, hold, queue, prompt: prompt.slice(n) })),
  };
  const built = await Bun.build({ entrypoints: [join(ROOT, "src/runner/main.ts")], target: "node", format: "esm", define: { SPINBENCH_DATA: JSON.stringify(data) } });
  if (!built.success) throw new Error(`runner: ${built.logs.join("\n")}`);
  // The bundler names each source file in a comment; those paths mean nothing to a reader, and with linked packages
  // they hold the builder's own folders.
  const code = (await built.outputs[0]!.text()).replace(/^\/\/ (?:\S*\/)?(?:src|vendor|node_modules)\/.+\n/gm, "");
  const banner = `#!/usr/bin/env node
/*
 * SpinBench runner ${d.version}. ${d.site}
 * One file, no packages. Needs Node 20 or newer. Start with: node spinbench.mjs --help
 *
 * It sends each prompt to the model you name, and nowhere else. Practice runs send nothing to
 * SpinBench; only "key", "run --private", "prompts --private", "submit", "status" and "delete" talk to ${d.site}.
 *
 * SpinBench's own code, and the 50 public puzzles in this file (MIT):
${licence(OWN_LICENCE)}
 *
 * The Tetris engine in it, @haelp/teto 4.2.7 (MIT):
${licence("node_modules/@haelp/teto/LICENSE.md")}
 *
 * The engine's configuration and move search (MIT):
${licence("src/engine/LICENSE")}
 */
`;
  return banner + code.replace(/^#!.*\n/, "");
}

/** The runner's data from the site's own files, as the site build makes them. */
export function runnerDataFrom(dir: string): Omit<RunnerData, "head"> {
  const puzzles = readFileSync(join(dir, "public.jsonl"), "utf8").trim().split("\n").map((l): RunnerPuzzle => {
    const r = JSON.parse(l);
    return { id: shortId(r.id), pieces: r.pieces, board: r.board, hold: r.hold, queue: r.queue, prompt: r.prompt };
  });
  const s = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const rows = [...s.leaderboard, ...s.atMedium, { name: "Greedy play (a simple bot)", ...s.greedy }].map((r: any) => {
    if (r.puzzles !== puzzles.length) throw new Error("runner: a leaderboard row over other puzzles");
    return { name: r.effort ? `${r.name}, ${r.effort}` : r.name, attack: r.attack, ...(r.tokens ? { tokens: r.tokens } : {}) };
  });
  const privateRuns = s.privateRuns.map((r: any) => ({ name: r.name, effort: r.effort, attack: r.attack, puzzles: r.puzzles }));
  return { version: s.built, set: s.set, site: `https://${s.site}`, puzzles, leaderboard: rows, privateRuns };
}

if (import.meta.main) {
  const out = process.argv[2] ?? join(ROOT, "tmp/runner/spinbench.mjs");
  mkdirSync(dirname(out), { recursive: true });
  const text = await buildRunner(runnerDataFrom(PUBLIC_DATA));
  writeFileSync(out, text, { mode: 0o755 });
  console.log(`wrote ${out}: ${(text.length / 1024).toFixed(0)} KB`);
}
