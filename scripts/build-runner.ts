/**
 * Builds spinbench.mjs, the one file that other people download to run the benchmark
 * (docs/RUNNING.md): src/runner with the engine and the public puzzles in it.
 *
 *   bun run scripts/build-runner.ts [OUT]          # default tmp/runner/spinbench.mjs
 *
 * The site build calls buildRunner with the same puzzles that it offers for download, so the file and the site
 * always agree. The public repository has the same data files, so it builds the same runner. Version 1.2 is in the
 * folder itself with the earlier versions in v1.1/ and v1/.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { shortId } from "../src/short-id";
import type { RunnerData, RunnerSet } from "../src/runner/main";
import type { RunnerPuzzle } from "../src/runner/score";

const ROOT = join(import.meta.dir, "..");
/** Where the public puzzles are: beside the site in the private repository, in data/ in the public one. */
export const PUBLIC_DATA = [join(ROOT, "site/data"), join(ROOT, "data")].find((d) => existsSync(join(d, "summary.json")))!;
const OWN_LICENCE = ["public/overlay/LICENSE", "LICENSE"].find((f) => existsSync(join(ROOT, f)))!;

/** One of each length in turn, so the first N puzzles are a fair sample; a middle one and a long one come first. */
const TURN: Record<Version, readonly (readonly [number, number])[]> = {
  "1": [[6, 6], [12, 14], [8, 8], [4, 4], [9, 11], [7, 7], [16, 18], [5, 5]],
  "1.2": [[12, 12], [16, 16], [14, 14], [18, 18], [10, 10]],
  "1.1": [[12, 12], [16, 16], [14, 14], [18, 18], [10, 10]],
};
/** Of the two parts that a total and an estimate are made of, the first has the puzzles up to this many pieces. */
const SHORT: Record<Version, number> = { "1": 8, "1.1": 14, "1.2": 14 };
type Version = RunnerSet["id"];
export function runnerOrder<T extends { readonly pieces: number }>(puzzles: readonly T[], version: Version): T[] {
  const groups = TURN[version].map(([lo, hi]) => puzzles.filter((p) => p.pieces >= lo && p.pieces <= hi));
  const out = Array.from({ length: Math.max(...groups.map((g) => g.length)) }, (_, i) => groups.flatMap((g) => g[i] ?? [])).flat();
  if (out.length !== puzzles.length) throw new Error("runner: a puzzle of an unknown length");
  return out;
}

const licence = (file: string): string => readFileSync(join(ROOT, file), "utf8").trim().split("\n").map((l) => ` * ${l}`.trimEnd()).join("\n");

export type RunnerInput = Omit<RunnerData, "sets"> & { readonly sets: readonly Omit<RunnerSet, "head">[] };
export async function buildRunner(d: RunnerInput): Promise<string> {
  const sets = d.sets.map((set): RunnerSet => {
    if (set.puzzles.some(p => set.id === "1.2" ? p.scoring !== "flat-b2b" || p.moves !== "all" || !/^v12-\d{3}$/.test(p.id) : p.scoring !== undefined || p.id.startsWith("v12-"))) throw new Error("runner: unsupported rule override in a live set");
    // Every prompt starts with the same rules: kept once.
    const texts = set.puzzles.map((p) => p.prompt);
    let n = 0;
    while (n < texts[0]!.length && texts.every((t) => t[n] === texts[0]![n])) n++;
    return { ...set, head: texts[0]!.slice(0, n), puzzles: runnerOrder(set.puzzles, set.id).map(({ id, pieces, board, hold, queue, prompt, moves, scoring, split }) => ({ id, pieces, board, hold, queue, prompt: prompt.slice(n), ...(moves ? { moves } : {}), ...(scoring ? { scoring } : {}), ...(split ? { split } : {}) })) };
  });
  const data: RunnerData = { ...d, sets };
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
 * SpinBench; only "enter", "update", "entry" and "withdraw" talk to ${d.site}.
 *
 * SpinBench's own code, and the ${d.sets.reduce((n, s) => n + s.puzzles.length, 0)} puzzles in this file (MIT):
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
export function runnerDataFrom(dir: string): RunnerInput {
  const parts = (["1.2", "1.1", "1"] as const).map((id) => {
    const at = id === "1.2" ? dir : join(dir, "v" + id);
    const puzzles = readFileSync(join(at, "public.jsonl"), "utf8").trim().split("\n").map((l): RunnerPuzzle => {
      const r = JSON.parse(l);
      if (id === "1.2" ? r.scoring !== "flat-b2b" || r.moves !== "all" : r.scoring !== undefined) throw new Error("runner: unexpected scoring override in live data");
      return { id: shortId(r.id), pieces: r.pieces, board: r.board, hold: r.hold, queue: r.queue, prompt: r.prompt, ...(r.moves ? { moves: r.moves } : {}), ...(r.scoring ? { scoring: r.scoring } : {}), ...(r.split ? { split: r.split } : {}) };
    });
    const s = JSON.parse(readFileSync(join(at, "summary.json"), "utf8"));
    if (s.version !== id) throw new Error(`runner: ${at} holds version ${s.version}, not ${id}`);
    const leaderboard = [...s.leaderboard, ...(s.atMedium ?? []), ...(s.more ?? []), ...(s.greedy ? [{ name: "Greedy play (a simple bot)", ...s.greedy }] : [])].map((r: any) => {
      if (r.puzzles !== puzzles.length) throw new Error("runner: a leaderboard row over other puzzles");
      return { name: r.effort ? `${r.name}, ${r.effort}` : r.name, attack: r.attack, ...(r.tokens ? { tokens: r.tokens } : {}) };
    });
    return { s, set: { id, set: s.set as string, short: SHORT[id], puzzles, leaderboard } };
  });
  return { version: parts[0]!.s.built, site: `https://${parts[0]!.s.site}`, sets: parts.map((p) => p.set) };
}

if (import.meta.main) {
  const out = process.argv[2] ?? join(ROOT, "tmp/runner/spinbench.mjs");
  mkdirSync(dirname(out), { recursive: true });
  const text = await buildRunner(runnerDataFrom(PUBLIC_DATA));
  writeFileSync(out, text, { mode: 0o755 });
  console.log(`wrote ${out}: ${(text.length / 1024).toFixed(0)} KB`);
}
