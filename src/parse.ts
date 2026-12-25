/**
 * Reading a model's answer. Deliberately strict JSON (no trailing commas, no
 * comments): the contract is stated in the prompt, and a lenient parser would
 * make scores depend on how forgiving we happened to be. Shape errors become
 * the "parse" failure class; legality (shape, reachability) is env.ts's job.
 */
import type { Mino } from "./engine";
import type { Cell } from "./env";

export interface ParsedPlacement {
  readonly piece: Mino;
  readonly cells: readonly Cell[];
}

export interface ParseFailure {
  readonly ok: false;
  readonly failure: "parse";
  readonly error: string;
}

export type SingleShotParse = { readonly ok: true; readonly placements: ParsedPlacement[] } | ParseFailure;
export type MenuChoiceParse = { readonly ok: true; readonly id: number } | ParseFailure;

const PIECES: ReadonlySet<string> = new Set(["I", "J", "L", "O", "S", "T", "Z"]);

/** Fenced code blocks in order of appearance, with their language tag (lowercased, "" if none). */
function fencedBlocks(text: string): { lang: string; body: string }[] {
  const re = /```[ \t]*([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/g;
  return [...text.matchAll(re)].map((m) => ({ lang: (m[1] ?? "").toLowerCase(), body: m[2] ?? "" }));
}

/** Top-level balanced {...} spans, skipping braces inside JSON strings. */
function bareObjects(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "{") {
      i++;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (c === "\\") j++;
        else if (c === "\"") inStr = false;
      } else if (c === "\"") inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        end = j;
        break;
      }
    }
    // An unclosed "{" (stray prose such as "fill the {left well") must not hide
    // a real object after it, so try the next "{" instead of giving up.
    if (end < 0) {
      i++;
      continue;
    }
    out.push(text.slice(i, end + 1));
    i = end + 1;
  }
  return out;
}

function fail(error: string): ParseFailure {
  return { ok: false, failure: "parse", error };
}

function asObject(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The answer object, matching the prompt's promise that "only the last json
 * block in your reply is read":
 * 1. the LAST block tagged json, if any (a malformed last json block is an
 *    error, not a reason to fall back: the model said that block is its answer);
 * 2. otherwise the last UNTAGGED block that parses as an object with `key`
 *    (models sometimes drop the tag; other untagged fences such as a board
 *    sketch are skipped, never fatal);
 * 3. otherwise the last bare top-level object that parses and has `key`.
 * Fences tagged with any other language (text, python, ...) are never read.
 */
function answerObject(text: string, key: string): { ok: true; value: Record<string, unknown> } | ParseFailure {
  const blocks = fencedBlocks(text);
  const tagged = blocks.filter((b) => b.lang === "json");
  if (tagged.length > 0) {
    const body = tagged[tagged.length - 1]!.body;
    try {
      JSON.parse(body);
    } catch (e) {
      return fail(`last json block is not valid JSON: ${(e as Error).message}`);
    }
    const v = asObject(body);
    if (!v) return fail("last json block is not an object");
    return { ok: true, value: v };
  }
  const untagged = blocks.filter((b) => b.lang === "");
  for (let i = untagged.length - 1; i >= 0; i--) {
    const v = asObject(untagged[i]!.body);
    if (v && key in v) return { ok: true, value: v };
  }
  const objs = bareObjects(text);
  for (let i = objs.length - 1; i >= 0; i--) {
    const v = asObject(objs[i]!);
    if (v && key in v) return { ok: true, value: v };
  }
  return fail(`no json block and no JSON object with "${key}" found`);
}

function isCell(c: unknown): c is [number, number] {
  return Array.isArray(c) && c.length === 2 && Number.isInteger(c[0]) && Number.isInteger(c[1]);
}

export function parseSingleShot(text: string): SingleShotParse {
  const got = answerObject(text, "placements");
  if (!got.ok) return got;
  const list = got.value.placements;
  if (!Array.isArray(list)) return fail("\"placements\" must be an array");
  const placements: ParsedPlacement[] = [];
  for (let i = 0; i < list.length; i++) {
    const p: unknown = list[i];
    if (typeof p !== "object" || p === null || Array.isArray(p)) return fail(`placement ${i} is not an object`);
    const { piece, cells } = p as { piece?: unknown; cells?: unknown };
    if (typeof piece !== "string" || !PIECES.has(piece)) {
      return fail(`placement ${i}: "piece" must be one of I J L O S T Z`);
    }
    if (!Array.isArray(cells) || cells.length !== 4 || !cells.every(isCell)) {
      return fail(`placement ${i}: "cells" must be 4 [x, y] integer pairs`);
    }
    placements.push({ piece: piece as Mino, cells: cells.map(([x, y]) => [x, y] as const) });
  }
  return { ok: true, placements };
}

export function parseMenuChoice(text: string): MenuChoiceParse {
  const got = answerObject(text, "choose");
  if (!got.ok) return got;
  const id = got.value.choose;
  if (typeof id !== "number" || !Number.isInteger(id)) return fail("\"choose\" must be an integer menu id");
  return { ok: true, id };
}
