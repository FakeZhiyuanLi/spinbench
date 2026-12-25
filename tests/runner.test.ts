/** The built runner, as people run it: under Node, with a stand-in for the model. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunner, PUBLIC_DATA, runnerDataFrom } from "../scripts/build-runner";
import { scoreReply } from "../src/runner/score";

const data = runnerDataFrom(PUBLIC_DATA);
const dir = mkdtempSync(join(tmpdir(), "spinbench-test-"));
const file = join(dir, "spinbench.mjs");
beforeAll(async () => writeFileSync(file, await buildRunner(data)));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cli = (...args: string[]) => {
  const r = Bun.spawnSync(["node", file, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: dir } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** A legal answer to T1-016 that sends 4. */
const LINE = [
  { piece: "Z", cells: [[8, 3], [9, 3], [7, 4], [8, 4]] },
  { piece: "L", cells: [[1, 3], [2, 3], [1, 4], [1, 5]] },
  { piece: "I", cells: [[0, 0], [0, 1], [0, 2], [0, 3]] },
];
const reply = (placements: unknown) => `My plan:\n\n\`\`\`json\n${JSON.stringify({ placements })}\n\`\`\``;
const puzzle = data.puzzles.find((p) => p.id === "T1-016")!;

test("holds 50 puzzles, each with its own prompt", () => {
  expect(new Set(data.puzzles.map((p) => p.id)).size).toBe(50);
  expect(new Set(data.puzzles.map((p) => p.prompt)).size).toBe(50);
});

test("counts the attack of a legal line, and only the legal start of an illegal one", () => {
  expect(scoreReply(puzzle, reply(LINE))).toEqual({ attack: 4, placed: 3, problem: null });
  const cut = scoreReply(puzzle, reply([LINE[0], { piece: "L", cells: [[4, 9], [5, 9], [6, 9], [6, 10]] }]));
  expect([cut.attack, cut.placed]).toEqual([0, 1]);
  expect(cut.problem).toStartWith("placement 2:");
  expect(scoreReply(puzzle, "no idea").attack).toBe(0);
});

test("the built file gives the prompts and scores a file of answers", () => {
  const prompts = cli("prompts").out.trim().split("\n").map((l) => JSON.parse(l));
  expect(prompts).toHaveLength(50);
  expect(prompts.find((p) => p.id === puzzle.id).prompt).toBe(puzzle.prompt);
  writeFileSync(join(dir, "answers.jsonl"), JSON.stringify({ id: puzzle.id, text: reply(LINE), tokensOut: 900 }) + "\n");
  const s = cli("score", "answers.jsonl");
  expect(s.code).toBe(0);
  expect(s.out).toContain("Attack sent so far: 4 on 1 of the 50 puzzles");
});

test("runs a model once per puzzle and keeps its replies", () => {
  writeFileSync(join(dir, "reply.txt"), "I give up.");
  const r = cli("run", "--cmd", `cat ${join(dir, "reply.txt")}`, "--model", "stand-in", "--limit", "2", "--out", "try");
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, "try/answers.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
});
