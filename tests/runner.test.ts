/** The built runner, as people run it: under Node, with a stand-in for the model. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunner, PUBLIC_DATA, runnerDataFrom } from "../scripts/build-runner";
import { scoreReply } from "../src/runner/score";

const both = runnerDataFrom(PUBLIC_DATA);
const eleven = both.sets.find(s=>s.id==="1.1")!, data = both.sets.find(s=>s.id==="1")!, twelve = both.sets.find(s=>s.id==="1.2")!;
const dir = mkdtempSync(join(tmpdir(), "spinbench-test-"));
const file = join(dir, "spinbench.mjs");
beforeAll(async () => writeFileSync(file, await buildRunner(both)));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cli = (...args: string[]) => {
  const r = Bun.spawnSync(["node", file, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: dir } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** A legal answer to T1-008 that sends 4. */
const LINE = [
  { piece: "J", cells: [[6, 3], [7, 3], [8, 3], [6, 4]] },
  { piece: "Z", cells: [[1, 3], [1, 4], [2, 4], [2, 5]] },
  { piece: "I", cells: [[0, 0], [0, 1], [0, 2], [0, 3]] },
];
const reply = (placements: unknown) => `My plan:\n\n\`\`\`json\n${JSON.stringify({ placements })}\n\`\`\``;
const puzzle = data.puzzles.find((p) => p.id === "T1-008")!;

test("holds 200 puzzles for each version, each with its own prompt", () => {
  for (const set of [eleven, data, twelve]) {
    expect(new Set(set.puzzles.map((p) => p.id)).size).toBe(200);
    expect(new Set(set.puzzles.map((p) => p.prompt)).size).toBe(200);
  }
  expect(twelve.puzzles.filter(p=>p.split==="training")).toHaveLength(100);
  expect(twelve.puzzles.every(p=>p.moves==="all" && p.scoring==="flat-b2b" && p.prompt.includes("rules v1.2"))).toBe(true);
  expect(eleven.puzzles.every((p) => p.moves === "all" && p.prompt.includes("rules v1.1"))).toBe(true);
});

test("training labels do not change the scores in the runner", () => {
  expect(eleven.puzzles.filter((p) => p.split === "training")).toHaveLength(100);
  expect(eleven.puzzles.filter((p) => p.split === "held-out")).toHaveLength(100);
  const summary = JSON.parse(readFileSync(join(PUBLIC_DATA, "v1.1", "summary.json"), "utf8"));
  const totals = summary.leaderboard.map((r: { attack: number }) => r.attack);
  expect(eleven.leaderboard.map((r) => r.attack)).toEqual(totals);
});

test("in version 1.1 a piece stops on its way down and slides under a roof", () => {
  const board = ["GGG..GGGGG", "GGG..GGGGG", "GGG..GGGGG", "..........", "..........", "GGG..GGGGG"];
  const p = { ...eleven.puzzles[0]!, board, queue: ["O", "I"] as const, pieces: 2 };
  const line = reply([{ piece: "O", cells: [[1, 3], [2, 3], [1, 4], [2, 4]] }]);
  expect(scoreReply(p, line).placed).toBe(1);
  expect(scoreReply({ ...p, moves: undefined }, line).placed).toBe(0);
});

test("counts the attack of a legal line, and only the legal start of an illegal one", () => {
  expect(scoreReply(puzzle, reply(LINE))).toEqual({ attack: 4, placed: 3, problem: null });
  const cut = scoreReply(puzzle, reply([LINE[0], { piece: "L", cells: [[4, 9], [5, 9], [6, 9], [6, 10]] }]));
  expect([cut.attack, cut.placed]).toEqual([0, 1]);
  expect(cut.problem).toStartWith("placement 2:");
  expect(scoreReply(puzzle, "no idea").attack).toBe(0);
});

test("the built file gives the prompts and scores a file of answers", () => {
  expect(cli("prompts").out.trim().split("\n").every((l) => JSON.parse(l).id.startsWith("v12-"))).toBe(true);
  const prompts = cli("prompts", "--set", "1").out.trim().split("\n").map((l) => JSON.parse(l));
  expect(prompts).toHaveLength(200);
  expect(prompts.find((p) => p.id === puzzle.id).prompt).toBe(puzzle.prompt);
  writeFileSync(join(dir, "answers.jsonl"), JSON.stringify({ id: puzzle.id, text: reply(LINE), tokensOut: 900 }) + "\n");
  const s = cli("score", "answers.jsonl");
  expect(s.code).toBe(0);
  expect(s.out).toContain("Attack sent so far: 4 on 1 of the 200 puzzles of SpinBench 1.");
});

test("runs a model once per puzzle and keeps its replies", () => {
  writeFileSync(join(dir, "reply.txt"), "I give up.");
  const r = cli("run", "--cmd", `cat ${join(dir, "reply.txt")}`, "--model", "stand-in", "--limit", "2", "--out", "try");
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, "try/answers.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
});
