/**
 * The benchmark's game environment: one puzzle, played one placement at a time,
 * on the engine (src/engine) with the piece ledger enforced.
 *
 * Differences from the engine's own `replayPlacements`, on purpose:
 * - every lock is spent from the PieceLedger, so the engine's filler I pieces
 *   can never be played (replayPlacements does not check this);
 * - a top-out ends the run;
 * - failures carry a class, so a scorer can say *why* a line stopped.
 */
import type { Engine, LockRes } from "@haelp/teto/engine";
import {
  createPuzzleEngine, decodeBoard, DEFAULT_HANDLING, createPuzzleEngine11, RoutePlanner11, SDF_ONE_ROW, encodeBoard, ENGINE_ROWS, nameClear,
  readBoard, RoutePlanner, ticksForRoute, toLetter,
  type ClearName, type Handling, type Mino, type PieceLedger, type RowCode, type TargetCells,
} from "./engine";
import type { Spin } from "./attack";
import type { BenchPuzzle } from "./types";

export type FailureClass =
  | "parse" | "wrong-piece" | "over-budget" | "bad-shape" | "occupied"
  | "unreachable" | "topout" | "truncated";

export class PlaceError extends Error {
  constructor(readonly failure: FailureClass, message: string) {
    super(message);
    this.name = "PlaceError";
  }
}

export type Cell = readonly [number, number];

export interface StepResult {
  readonly piece: Mino;
  readonly cells: readonly Cell[];
  readonly viaHold: boolean;
  readonly lines: number;
  readonly spin: Spin;
  readonly clear: ClearName | null;
  readonly attack: number;
  /** Combo/B2B values the attack used: count of qualifying clears in a row BEFORE this one (0 = none). */
  readonly comboUsed: number;
  readonly b2bUsed: number;
  readonly perfectClear: boolean;
  /** Board after the lock, bottom-up, trailing empty rows dropped. */
  readonly board: readonly RowCode[];
  readonly topout: boolean;
}

export interface LegalMove {
  readonly piece: Mino;
  readonly cells: readonly Cell[];
  readonly viaHold: boolean;
}

/** Canonical order for a cell set: bottom row first, then left to right. */
export function sortCells(cells: readonly Cell[]): Cell[] {
  return [...cells].map(([x, y]) => [x, y] as const).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

export function cellsKey(cells: readonly Cell[]): string {
  return sortCells(cells).map(([x, y]) => `${x},${y}`).join(" ");
}

/** The four rotation states of each piece, as cell offsets; used only to classify bad shapes. */
const SHAPES: Record<Mino, Cell[][]> = (() => {
  const base: Record<Mino, Cell[]> = {
    I: [[0, 0], [1, 0], [2, 0], [3, 0]],
    O: [[0, 0], [1, 0], [0, 1], [1, 1]],
    T: [[0, 0], [1, 0], [2, 0], [1, 1]],
    S: [[0, 0], [1, 0], [1, 1], [2, 1]],
    Z: [[1, 0], [2, 0], [0, 1], [1, 1]],
    J: [[0, 0], [1, 0], [2, 0], [0, 1]],
    L: [[0, 0], [1, 0], [2, 0], [2, 1]],
  };
  const out = {} as Record<Mino, Cell[][]>;
  for (const [piece, cells] of Object.entries(base) as [Mino, Cell[]][]) {
    const rots: Cell[][] = [];
    let cur = cells;
    for (let r = 0; r < 4; r++) {
      rots.push(normalize(cur));
      cur = cur.map(([x, y]) => [y, -x] as const);
    }
    out[piece] = rots;
  }
  return out;
})();

function normalize(cells: readonly Cell[]): Cell[] {
  const mx = Math.min(...cells.map((c) => c[0]));
  const my = Math.min(...cells.map((c) => c[1]));
  return sortCells(cells.map(([x, y]) => [x - mx, y - my] as const));
}

export function isPieceShape(piece: Mino, cells: readonly Cell[]): boolean {
  if (cells.length !== 4) return false;
  const key = cellsKey(normalize(cells));
  return SHAPES[piece].some((r) => cellsKey(r) === key);
}

export class Session {
  readonly engine: Engine;
  readonly ledger: PieceLedger;
  readonly steps: StepResult[] = [];
  private lastLock: LockRes | null = null;
  private ended: FailureClass | null = null;
  private b2bChain = 0; // difficult clears in a row
  private comboChain = 0; // clearing placements in a row

  /** Whether every reachable position counts (BenchPuzzle.moves). */
  private readonly all: boolean;
  readonly handling: Handling;

  constructor(readonly puzzle: BenchPuzzle, handling: Handling = DEFAULT_HANDLING) {
    this.all = puzzle.moves === "all";
    this.handling = this.all ? { ...handling, sdf: SDF_ONE_ROW } : handling;
    const made = (this.all ? createPuzzleEngine11 : createPuzzleEngine)(
      { board: decodeBoard(puzzle.board, ENGINE_ROWS), queue: puzzle.queue, hold: puzzle.hold },
      this.handling,
    );
    this.engine = made.engine;
    // Apply the rule before any route is tried. The planner compares garbage
    // sent along alternative paths to the same four cells, including spins.
    if (puzzle.scoring !== undefined) {
      if (puzzle.scoring !== "flat-b2b" || !this.all) throw new Error("Invalid puzzle rules");
      this.engine.b2b = { chaining: false, charging: false };
    }
    this.ledger = made.ledger;
    this.engine.events.on("falling.lock", (lock) => {
      this.lastLock = lock;
    });
  }

  get totalAttack(): number {
    return this.steps.reduce((s, x) => s + x.attack, 0);
  }

  /** Pieces the puzzle still owes. */
  get remaining(): number {
    return this.ledger.remaining;
  }

  get endedBy(): FailureClass | null {
    return this.ended;
  }

  get done(): boolean {
    return this.ended !== null || this.ledger.remaining === 0;
  }

  /** The piece in play now, or null when nothing owed is in play. */
  get current(): Mino | null {
    const p = toLetter(this.engine.falling.symbol);
    return p && p !== "G" && this.ledger.owes(p) ? p : null;
  }

  /**
   * How many of `piece` the puzzle still owes. PieceLedger keeps its counts
   * private, so this recounts from the puzzle and the steps played (every
   * step was spent from the ledger, so the two always agree).
   */
  owedCount(piece: Mino): number {
    const start = this.puzzle.queue.filter((p) => p === piece).length + (this.puzzle.hold === piece ? 1 : 0);
    return start - this.steps.filter((s) => s.piece === piece).length;
  }

  /**
   * The held piece, or null when the engine holds nothing the puzzle still
   * owes. Late in a line the engine's hold slot can contain a piece that was
   * already spent (the puzzle's last owed piece was taken from the queue, and
   * the engine's filler sits beside it); showing it would tell the model it
   * has a piece it cannot play. It is shown only if the ledger owes one more
   * of it than the current piece accounts for.
   */
  get held(): Mino | null {
    const p = toLetter(this.engine.held);
    if (!p || p === "G") return null;
    return this.owedCount(p) > (this.current === p ? 1 : 0) ? p : null;
  }

  /** Owed pieces still in the queue after the current one, in order. */
  get upcoming(): Mino[] {
    const owedLeft = this.ledger.remaining - (this.current ? 1 : 0) - (this.held ? 1 : 0);
    const q = (this.engine.queue as unknown as { value?: unknown[] } & unknown[]);
    const list: unknown[] = Array.isArray(q) ? q : ((q as { value?: unknown[] }).value ?? []);
    return list
      .slice(0, Math.max(0, owedLeft))
      .map((m) => toLetter(m as string))
      .filter((x): x is Mino => x !== null && x !== "G");
  }

  /** The current combo/B2B chain lengths (what the NEXT clear would use as combo/b2b). */
  get chains(): { combo: number; b2b: number } {
    return { combo: this.comboChain, b2b: this.b2bChain };
  }

  board(): RowCode[] {
    return encodeBoard(readBoard(this.engine));
  }

  /** The piece a hold would bring into play right now, if it is owed and different. */
  private pieceAfterHold(): Mino | null {
    const before = this.engine.snapshot();
    try {
      this.engine.hold(false, true);
      const p = toLetter(this.engine.falling.symbol);
      return p && p !== "G" && this.ledger.owes(p) ? p : null;
    } catch {
      return null;
    } finally {
      this.engine.fromSnapshot(before);
    }
  }

  /** Pieces that may be placed now: the current one, and what hold would give. */
  playable(): Mino[] {
    if (this.done) return [];
    const out: Mino[] = [];
    const cur = this.current;
    if (cur) out.push(cur);
    const alt = this.pieceAfterHold();
    if (alt && !out.includes(alt)) out.push(alt);
    return out;
  }

  /**
   * Every placement the engine can land now, for the current piece and for the
   * piece a hold would give. Each is one the scorer will accept (filtered by
   * placementAt), deduplicated by final cells.
   *
   * Seats whose cells are already filled are skipped. Near the top a piece
   * brought in by hold can spawn overlapping the stack (a hold spawn is never
   * blocked out, and is clutched upward only after a clearing lock); the
   * planner then counts that spawn as a resting seat, but place() refuses it
   * as "occupied", so it is not a legal placement.
   */
  legal(): LegalMove[] {
    if (this.done) return [];
    const out: LegalMove[] = [];
    const seen = new Set<string>();
    for (const viaHold of [false, true]) {
      const before = this.engine.snapshot();
      try {
        if (viaHold) this.engine.hold(false, true);
        const piece = toLetter(this.engine.falling.symbol);
        if (piece === null || piece === "G" || !this.ledger.owes(piece)) continue;
        if (viaHold && out.some((m) => m.piece === piece)) continue;
        const planner = new (this.all ? RoutePlanner11 : RoutePlanner)(this.engine);
        for (const cells of planner.restingPlacements()) {
          const key = `${piece}:${cellsKey(cells as Cell[])}`;
          if (seen.has(key)) continue;
          if ((cells as Cell[]).some(([x, y]) => this.engine.board.occupied(x, y))) continue;
          if (!planner.placementAt(cells)) continue;
          seen.add(key);
          out.push({ piece, cells: sortCells(cells as Cell[]), viaHold });
        }
      } finally {
        this.engine.fromSnapshot(before);
      }
    }
    return out;
  }

  /** Ends the run with a failure class (used by scorers for parse/truncation). */
  fail(failure: FailureClass): void {
    if (!this.ended) this.ended = failure;
  }

  /**
   * Places `piece` on exactly `cells`, holding first if `piece` is not the one
   * in play. Throws PlaceError (and ends the session) on any illegal request.
   */
  place(piece: Mino, cells: readonly Cell[]): StepResult {
    const fail = (c: FailureClass, m: string): never => {
      this.ended = c;
      throw new PlaceError(c, m);
    };
    if (this.ended) fail(this.ended, "session already ended");
    if (this.ledger.remaining === 0) fail("over-budget", "no pieces left");
    if (!["I", "J", "L", "O", "S", "T", "Z"].includes(piece)) fail("bad-shape", `unknown piece ${piece}`);
    const ok = Array.isArray(cells) && cells.length === 4 && cells.every(
      (c) => Array.isArray(c) && c.length === 2 && Number.isInteger(c[0]) && Number.isInteger(c[1]) &&
        c[0] >= 0 && c[0] < 10 && c[1] >= 0 && c[1] < ENGINE_ROWS,
    ) && new Set(cells.map((c) => `${c[0]},${c[1]}`)).size === 4;
    if (!ok) fail("bad-shape", "cells must be 4 distinct [x,y] with 0<=x<=9, y>=0");
    if (!isPieceShape(piece, cells)) fail("bad-shape", `cells are not a ${piece} shape`);
    if (cells.some(([x, y]) => this.engine.board.occupied(x, y))) fail("occupied", "a cell is already filled");

    const before = this.engine.snapshot();
    let viaHold = false;
    if (toLetter(this.engine.falling.symbol) !== piece) {
      this.engine.hold(false, true);
      viaHold = true;
    }
    const now = toLetter(this.engine.falling.symbol);
    if (now !== piece || !this.ledger.owes(piece)) {
      this.engine.fromSnapshot(before);
      fail(this.ledger.owes(piece) ? "wrong-piece" : "over-budget", `${piece} is not playable now`);
    }
    const planner = new (this.all ? RoutePlanner11 : RoutePlanner)(this.engine);
    const committed = planner.placementAt(cells as TargetCells);
    if (!committed) {
      this.engine.fromSnapshot(before);
      fail("unreachable", `${piece} cannot reach ${cellsKey(cells)}`);
    }
    this.lastLock = null;
    for (const batch of ticksForRoute(committed!.route, this.engine.frame, this.handling.sdf, committed!.softDrops)) {
      this.engine.tick(batch as never);
    }
    const lock = this.lastLock as LockRes | null;
    if (!lock) fail("unreachable", "the route did not lock a piece");
    if (!this.ledger.spend(piece)) fail("over-budget", `${piece} was not owed`);

    const l = lock!;
    const spin: Spin = l.spin;
    const perfectClear = this.engine.board.perfectClear;
    const comboUsed = l.lines > 0 ? this.comboChain : 0;
    const b2bUsed = l.lines > 0 && (l.lines >= 4 || spin !== "none") ? this.b2bChain : 0;
    if (l.lines > 0) {
      this.comboChain += 1;
      if (l.lines >= 4 || spin !== "none") this.b2bChain += 1;
      else this.b2bChain = 0;
    } else {
      this.comboChain = 0;
    }
    const step: StepResult = {
      piece, cells: sortCells(cells), viaHold, lines: l.lines, spin,
      clear: nameClear(l, perfectClear),
      attack: l.garbage.reduce((s, v) => s + v, 0),
      comboUsed, b2bUsed, perfectClear, board: this.board(), topout: l.topout,
    };
    this.steps.push(step);
    if (l.topout) this.ended = "topout";
    return step;
  }
}

/** Result of scoring a whole line: the legal prefix counts, the first failure ends it. */
export interface LineResult {
  readonly steps: readonly StepResult[];
  readonly totalAttack: number;
  readonly clears: readonly ClearName[];
  readonly failure: { readonly class: FailureClass; readonly stepIndex: number; readonly message: string } | null;
  /** Pieces the puzzle offered that the line did not place. */
  readonly unused: number;
}

export function playLine(
  puzzle: BenchPuzzle,
  placements: readonly { readonly piece: Mino; readonly cells: readonly Cell[] }[],
): LineResult {
  const s = new Session(puzzle);
  let failure: LineResult["failure"] = null;
  for (let i = 0; i < placements.length; i++) {
    try {
      s.place(placements[i]!.piece, placements[i]!.cells);
      if (s.endedBy === "topout") {
        failure = { class: "topout", stepIndex: i, message: "topped out" };
        break;
      }
    } catch (e) {
      if (e instanceof PlaceError) {
        failure = { class: e.failure, stepIndex: i, message: e.message };
        break;
      }
      throw e;
    }
  }
  return {
    steps: s.steps,
    totalAttack: s.totalAttack,
    clears: s.steps.flatMap((x) => (x.clear ? [x.clear] : [])),
    failure,
    unused: s.remaining,
  };
}
