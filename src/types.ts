import type { Scoring } from "./attack";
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
  /**
   * "all": every position that a player can reach counts, as in version 1.1. A piece may stop on its way down and slide, and it starts
   * above the field. Without it a soft drop falls to rest and a piece starts inside the field, as in version 1.
   */
  readonly moves?: "all";
  /** Explicit opt-in. Omitting this preserves the chaining bonus of 1 and 1.1. */
  readonly scoring?: Scoring;
}

export type { ClearName, Mino, RowCode };
