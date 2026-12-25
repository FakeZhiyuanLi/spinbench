import { describe, expect, test } from "bun:test";
import { parseMenuChoice, parseSingleShot } from "../src/parse";

const line = '{"placements":[{"piece":"T","cells":[[4,0],[5,0],[6,0],[5,1]]},{"piece":"I","cells":[[0,0],[0,1],[0,2],[0,3]]}]}';

describe("parseSingleShot", () => {
  test("fenced block with prose before and after", () => {
    const r = parseSingleShot(`I think a TSD works.\n\n\`\`\`json\n${line}\n\`\`\`\nGood luck!`);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.placements).toHaveLength(2);
      expect(r.placements[0]).toEqual({ piece: "T", cells: [[4, 0], [5, 0], [6, 0], [5, 1]] });
    }
  });

  test("last fenced block wins", () => {
    const early = '{"placements":[{"piece":"O","cells":[[0,0],[1,0],[0,1],[1,1]]}]}';
    const r = parseSingleShot(`Draft:\n\`\`\`json\n${early}\n\`\`\`\nFinal:\n\`\`\`json\n${line}\n\`\`\``);
    expect(r.ok && r.placements.length).toBe(2);
  });

  test("non-json fences (a board picture) are ignored", () => {
    const r = parseSingleShot(`\`\`\`json\n${line}\n\`\`\`\n\`\`\`text\ny 0 |#.........|\n\`\`\``);
    expect(r.ok).toBe(true);
  });

  test("an untagged fence after the json block does not hide the answer (regression)", () => {
    // The prompt says only the last *json* block is read; a closing sketch in a bare fence is not one.
    const r = parseSingleShot(`\`\`\`json\n${line}\n\`\`\`\n\`\`\`\nfinal board\n\`\`\``);
    expect(r.ok && r.placements.length).toBe(2);
    const m = parseMenuChoice('```json\n{"choose": 4}\n```\n```\ny 0 |#...|\n```');
    expect(m).toEqual({ ok: true, id: 4 });
  });

  test("with no json-tagged block, the last untagged block holding the key is read", () => {
    const r = parseSingleShot(`\`\`\`\n${line}\n\`\`\`\n\`\`\`\nnot json\n\`\`\``);
    expect(r.ok && r.placements.length).toBe(2);
  });

  test("a stray unclosed { in prose does not hide a later bare answer (regression)", () => {
    const r = parseSingleShot(`Plan: fill the {left well first. ${line}`);
    expect(r.ok && r.placements.length).toBe(2);
    expect(parseMenuChoice('I like {this one. {"choose": 9}')).toEqual({ ok: true, id: 9 });
  });

  test("bare object without a fence", () => {
    const r = parseSingleShot(`My answer is ${line} and that's it. {"note": "x"}`);
    expect(r.ok && r.placements.length).toBe(2);
  });

  test("empty placement list is a valid (zero-attack) answer", () => {
    const r = parseSingleShot('```json\n{"placements":[]}\n```');
    expect(r).toEqual({ ok: true, placements: [] });
  });

  test("malformed answers are parse failures", () => {
    const bad = [
      "no json here",
      "```json\n{\"placements\":[{\"piece\":\"T\",\"cells\":[[4,0],[5,0],[6,0],[5,1]]},]}\n```",
      "```json\n{\"placements\":[{\"piece\":\"X\",\"cells\":[[4,0],[5,0],[6,0],[5,1]]}]}\n```",
      "```json\n{\"placements\":[{\"piece\":\"T\",\"cells\":[[4,0],[5,0],[6,0]]}]}\n```",
      "```json\n{\"placements\":[{\"piece\":\"T\",\"cells\":[[4,0],[5,0],[6,0],[5.5,1]]}]}\n```",
      "```json\n{\"placements\":{\"piece\":\"T\"}}\n```",
      "```json\n[1,2]\n```",
      // a valid block followed by a broken last block: last wins, so it fails
      `\`\`\`json\n${line}\n\`\`\`\n\`\`\`json\n{"placements":\n\`\`\``,
    ];
    for (const text of bad) {
      const r = parseSingleShot(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.failure).toBe("parse");
    }
  });
});

describe("parseMenuChoice", () => {
  test("fenced, bare, last wins", () => {
    expect(parseMenuChoice('I pick 3.\n```json\n{"choose": 3}\n```')).toEqual({ ok: true, id: 3 });
    expect(parseMenuChoice('```json\n{"choose": 3}\n```\nActually:\n```json\n{"choose": 12}\n```')).toEqual({ ok: true, id: 12 });
    expect(parseMenuChoice('Going with {"choose": 7}.')).toEqual({ ok: true, id: 7 });
  });

  test("bad choices fail with class parse", () => {
    for (const text of ['```json\n{"choose": "3"}\n```', '```json\n{"choose": 2.5}\n```', "option 3", '```json\n{"pick": 3}\n```']) {
      const r = parseMenuChoice(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.failure).toBe("parse");
    }
  });
});
