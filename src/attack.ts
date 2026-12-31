/**
 * The attack rules, written out so they can be shown to a model and checked
 * against the engine. Mirrors @haelp/teto 4.2.7 `garbageCalcV2` under
 * the config in src/engine (spinBonuses all-mini+, comboTable multiplier,
 * B2B chaining in 1 and 1.1, flat +1 in 1.2, charging off in all three,
 * no target bonus, perfect clear +10, round
 * down). scripts/gate.ts proves it equals the engine on every reference step.
 */

export type Scoring = "flat-b2b";
export type Spin = "none" | "mini" | "normal";

/** Base attack before bonuses. All non-T spins are minis under all-mini+. */
export function baseAttack(lines: number, spin: Spin): number {
  const s = spin === "none" ? null : spin;
  switch (lines) {
    case 0: return 0;
    case 1: return s === "mini" ? 0 : s === "normal" ? 2 : 0;
    case 2: return s === "mini" ? 1 : s === "normal" ? 4 : 1;
    case 3: return s === "mini" ? 2 : s === "normal" ? 6 : 2;
    case 4: return s ? 10 : 4;
    default: return s ? 12 + 2 * (lines - 5) : 5 + (lines - 5);
  }
}

/** Bonus added for a B2B chain value k >= 1 (k = difficult clears in a row before this one). */
export function b2bBonus(k: number, scoring?: Scoring): number {
  if (k <= 0) return 0;
  if (scoring === "flat-b2b") return 1;
  const l = Math.log1p(0.8 * k);
  return Math.floor(1 + l) + (k === 1 ? 0 : (1 + (l % 1)) / 3);
}

/** Combo multiplier for combo value c >= 1 (c = clearing placements in a row before this one). */
export function comboMultiplier(c: number): number {
  return c > 0 ? 1 + 0.25 * c : 1;
}

/** Minimum attack once combo c >= 2 (before rounding). */
export function comboFloor(c: number): number {
  return c > 1 ? Math.log1p(1.25 * c) : 0;
}

export interface LockFacts {
  readonly lines: number;
  readonly spin: Spin;
  /** B2B value used for this lock: difficult clears in a row BEFORE this one (0 if none). */
  readonly b2b: number;
  /** Combo value used for this lock: clearing placements in a row BEFORE this one (0 if none). */
  readonly combo: number;
  readonly perfectClear: boolean;
}

/** Attack sent by one lock. */
export function attackOf(f: LockFacts, scoring?: Scoring): number {
  if (f.lines === 0) return 0;
  let g = baseAttack(f.lines, f.spin);
  if (f.b2b > 0 && (!scoring || isDifficult(f.lines, f.spin))) g += b2bBonus(f.b2b, scoring);
  if (f.combo > 0) {
    g *= comboMultiplier(f.combo);
    if (f.combo > 1) g = Math.max(comboFloor(f.combo), g);
  }
  return Math.floor(g) + (f.perfectClear ? 10 : 0);
}

/** Whether a clear keeps (and extends) a B2B chain. */
export function isDifficult(lines: number, spin: Spin): boolean {
  return lines > 0 && (lines >= 4 || spin !== "none");
}
