import type { ClearName, Mino, RowCode } from "./engine";

/**
 * What a model is allowed to know about a puzzle. No title, author, goal text
 * or answer: titles name the trick and goal prose is sometimes wrong.
 */
export interface BenchPuzzle {
  /** Stable benchmark id, e.g. "gen2-T3-NNN". */
  readonly id: string;
  readonly archiveId: number;
  /** Private; no public file has one. */
  readonly contentHash?: string;
  /** For report tables only. */
  readonly difficulty: number;
  /** Rows bottom-up, 10 chars each: piece letter or G = filled, "." = empty. */
  readonly board: readonly RowCode[];
  readonly queue: readonly Mino[];
  readonly hold: Mino | null;
  /** queue.length + (hold ? 1 : 0). */
  readonly pieces: number;
}

export type { ClearName, Mino, RowCode };
