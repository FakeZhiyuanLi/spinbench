/** Scores one reply exactly as the server does (src/submit.ts scoreAnswers): the attack of its legal placements. */
import { playLine } from "../env";
import { parseSingleShot } from "../parse";
import type { BenchPuzzle } from "../types";

export interface RunnerPuzzle {
  /** The short id used on the website, e.g. "T1-008". */
  readonly id: string;
  readonly pieces: number;
  readonly board: BenchPuzzle["board"];
  readonly hold: BenchPuzzle["hold"];
  readonly queue: BenchPuzzle["queue"];
  readonly prompt: string;
  /** 1.1 and later: every legal move (src/types.ts BenchPuzzle). */
  readonly moves?: "all";
  readonly scoring?: BenchPuzzle["scoring"];
  /** Versions 1.1 and 1.2, training or evaluation (src/versions.ts). */
  readonly split?: "training" | "held-out";
}
export interface ReplyScore {
  readonly attack: number;
  /** Placements the engine accepted. */
  readonly placed: number;
  /** Why the line ended early, or null when at least one piece was placed and every placement was legal. */
  readonly problem: string | null;
}

/** The longest reply the server takes (src/submit.ts). */
export const MAX_TEXT = 64 * 1024;

export function scoreReply(p: RunnerPuzzle, text: string): ReplyScore {
  if (text.length > MAX_TEXT) return { attack: 0, placed: 0, problem: "reply over 64 KB, which the server does not take: is the thinking in it?" };
  if (!text.trim()) return { attack: 0, placed: 0, problem: "no reply text" };
  const read = parseSingleShot(text);
  if (!read.ok) return { attack: 0, placed: 0, problem: `no readable answer: ${read.error}` };
  const line = playLine(p as unknown as BenchPuzzle, read.placements);
  // A lock that tops out ends the game and sends nothing.
  const good = line.steps.filter((s) => !s.topout);
  const attack = good.reduce((n, s) => n + s.attack, 0);
  const f = line.failure;
  if (f) return { attack, placed: good.length, problem: `placement ${f.stepIndex + 1}: ${f.message}` };
  return { attack, placed: good.length, problem: good.length ? null : "no placement was made" };
}
