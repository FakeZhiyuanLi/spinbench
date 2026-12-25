/** The pieces, the board and its row codes, as the engine files beside this one use them. */

/** Piece letters, uppercase everywhere outside the engine. */
export type Mino = "I" | "J" | "L" | "O" | "S" | "T" | "Z";

/** `G` is a filled square of no piece. */
export type BoardCell = Mino | "G" | null;

export const BOARD_WIDTH = 10;
/** Visible rows. Twenty, as on every other Tetris board. */
export const BOARD_HEIGHT = 20;
/**
 * Rows a decoded board is expanded to. Comfortably above `BOARD_HEIGHT` plus
 * the engine's spawn buffer, so a board is never truncated on its way in.
 */
export const ENGINE_ROWS = 40;

/** A named line clear, matching how players talk about them. */
export type ClearName =
  | "single" | "double" | "triple" | "quad"
  | "tss" | "tsd" | "tst" | "tsmini"
  | "spin" | "spin (no lines)" | "perfect clear";

/** A board row as ten characters: piece letters, `G` for garbage, `.` for empty. */
export type RowCode = string;

const EMPTY_CELL = ".";

export function encodeRow(cells: readonly BoardCell[]): RowCode {
  return cells.map((cell) => cell ?? EMPTY_CELL).join("");
}

export function decodeRow(row: RowCode): BoardCell[] {
  return Array.from(row, (char) => (char === EMPTY_CELL ? null : (char as BoardCell)));
}

/** Trailing empty rows are dropped; `decodeBoard` pads them back. */
export function encodeBoard(board: readonly (readonly BoardCell[])[]): RowCode[] {
  const rows = board.map(encodeRow);
  while (rows.length > 0 && rows[rows.length - 1] === EMPTY_CELL.repeat(BOARD_WIDTH)) rows.pop();
  return rows;
}

export function decodeBoard(rows: readonly RowCode[], height: number): BoardCell[][] {
  return Array.from({ length: height }, (_, y) =>
    y < rows.length ? decodeRow(rows[y]!) : Array<BoardCell>(BOARD_WIDTH).fill(null),
  );
}

export interface SolutionStep {
  readonly piece: Mino;
  /** The four squares the piece occupies, `[x, y]` with `y = 0` at the floor. */
  readonly cells: readonly (readonly [number, number])[];
  readonly clear: ClearName | null;
  readonly attack: number;
}
