/**
 * The engine that every score comes from: @haelp/teto with one configuration, and the search that turns final cells
 * into key presses. The files in tetris/ are copies of a pinned source (LICENSE here) and are not edited, so that
 * scores stay the same. Everything else in this repository imports the engine from this file.
 */
export * from "./puzzle";
export { createPuzzleEngine, readBoard, toLetter, toMino, type PuzzleSetup } from "./tetris/engine";
export { RoutePlanner, ticksForRoute, type MoveKey, type TargetCells } from "./tetris/pathfinder";
export { nameClear } from "./tetris/replay";
export { DEFAULT_HANDLING, SDF_INSTANT, type Handling } from "./tetris/handling";
export { PieceLedger } from "./tetris/ledger";
