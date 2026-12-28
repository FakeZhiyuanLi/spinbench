/**
 * The runner that other people download (docs/RUNNING.md): one file, no packages, for Node, Bun or
 * Deno. It sends each prompt once to the model the user names, keeps the replies in a folder, scores
 * the puzzles here with the same engine as the server, and enters them on the public leaderboard when asked.
 *
 * scripts/build-runner.ts bundles it and puts the public puzzles in SPINBENCH_DATA. Nothing here may
 * import a module that reads the repository's data.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ask, checkLogin, FatalError, isLocal, NoReply, Transient, type Heard, type Reply, type Target } from "./providers";
import { shortId } from "../short-id";
import { MAX_TEXT, scoreReply, type RunnerPuzzle } from "./score";

export interface RunnerData {
  /** The day this file was built. */
  readonly version: string;
  readonly site: string;
  /** The versions of the benchmark, the default first. */
  readonly sets: readonly RunnerSet[];
}
export interface RunnerSet {
  readonly id: "1.1" | "1";
  /** Which puzzles these are. An older set had others. */
  readonly set: string;
  /** The puzzles of up to this many pieces are the short ones, which take fewer tokens. */
  readonly short: number;
  /** What every prompt starts with; a puzzle's own `prompt` is the rest. */
  readonly head: string;
  readonly puzzles: readonly RunnerPuzzle[];
  /** The website's rows, on the same puzzles; on version 1.1 the attack on the held-out ones, which is what it ranks by. */
  readonly leaderboard: readonly { readonly name: string; readonly attack: number; /** Output tokens, thinking included; none for a program. */ readonly tokens?: number }[];
}
declare const SPINBENCH_DATA: RunnerData;
const DATA = SPINBENCH_DATA;
const SITE = (process.env.SPINBENCH_URL || DATA.site).replace(/\/$/, "");
/** The version in use, its puzzles, and how many of them are short and long. A folder or a file of answers brings its own version. */
let SET: RunnerSet = DATA.sets[0]!, PUZZLES: RunnerPuzzle[] = [], FEW = 0, MANY = 0;
function use(set: RunnerSet): void {
  SET = set;
  PUZZLES = set.puzzles.map((p) => ({ ...p, prompt: set.head + p.prompt }));
  FEW = PUZZLES.filter((p) => p.pieces <= set.short).length;
  MANY = PUZZLES.length - FEW;
}
use(SET);
/** The version that --set names, or none. */
const asked = (opt: Map<string, string>): RunnerSet | undefined => {
  const v = opt.get("set");
  return v === undefined ? undefined : DATA.sets.find((s) => s.id === v) ?? (() => { throw new Stop(`--set is ${DATA.sets.map((s) => s.id).join(" or ")}: the version of the benchmark`); })();
};
/** The most the server takes in one file. */
const MAX_BODY = 6 * 1024 * 1024;
const JOBS = 4;

const HELP = `SpinBench runner ${DATA.version}: can a language model plan a Tetris attack?
Instructions for people and agents: ${DATA.site}/agent.txt

1. The ${PUZZLES.length} puzzles of SpinBench ${SET.id}, scored on this computer. Nothing is sent to SpinBench.

   node spinbench.mjs run --api openai --model MODEL            OPENAI_API_KEY
   node spinbench.mjs run --api anthropic --model MODEL         ANTHROPIC_API_KEY
   node spinbench.mjs run --api chat --base-url URL --key-env NAME --model MODEL
                                                                any OpenAI-compatible server
   node spinbench.mjs run --api claude-code --model MODEL       your Claude Code login, tools off
   node spinbench.mjs run --cmd "COMMAND" --model NAME          prompt on stdin, reply on stdout

   --set 1          version 1 of the benchmark. Without it, version ${DATA.sets[0]!.id}. A folder keeps its version, so
                    the other commands need it only for "prompts"
   --limit N        stop at N puzzles in all; a later run continues from there
   --effort LEVEL   reasoning effort, passed on as it is (default: the provider's)
   --max-tokens N   the most a reply may write, thinking included (default: the provider's;
                    many local servers cut replies at a small one). SpinBench sets no limit:
                    the tokens used are shown beside the score
   --jobs N         prompts at a time (default ${JOBS})
   --timeout MIN    minutes for one reply (default 60)
   --out DIR        folder for the results
   Never write a key in a command: name its variable with --key-env, or use $NAME inside --cmd.

   node spinbench.mjs score DIR                                 show the results again

2. The public leaderboard. Anyone can enter, and any method counts: a model alone, tools, code, many
   tries, or a program without a model. SpinBench replays the answers and lists the entry at once.

   node spinbench.mjs enter DIR-or-FILE --name YOU
        --model NAME     the model or program to show (default for a folder: the model of the run)
        --method TEXT    what you used, in up to 120 characters, such as "Opus 5.6 in Claude Code, wrote
                         a beam search" (default for a folder: no tools, with the effort of the run)
        --github USER  --social URL  --website URL  --email ADDRESS
                         take credit: each is optional and shown to everyone with the entry
        --no-llm         no language model had a part in it: a program that people wrote. Shown with *
        --final          enter. Without it the answers are only checked. The name, the model, the method
                         and the score are then public, and anyone can replay the moves;
                         the text around the moves is not shown
        --incomplete     enter although some puzzles have no answer; they score 0
   node spinbench.mjs update DIR-or-FILE         change your entry: send better answers from the same file, or give any
        of the options above; what you leave out stays. --email " " takes one away, --llm takes the * away.
        Without --final it only checks
   node spinbench.mjs entry DIR-or-FILE          show the entry
   node spinbench.mjs withdraw DIR-or-FILE --yes  take it off, with its answers
   The key in DIR/entry-key.txt or FILE.key is what lets you update or withdraw. Up to ten new entries a day.

3. Your own harness

   node spinbench.mjs prompts               the prompts, one JSON object per line: {id, prompt},
                                            and split: "training" or "held-out"
        --open                              with pieces, board, hold and queue as data too
   node spinbench.mjs score FILE            score lines of {id, text, tokensOut}
                                            FILE can enter the leaderboard too (2.)
`;

class Stop extends Error {}
/** No answer came back: what was sent may have arrived. */
class Lost extends Stop {}
const say = (s = "") => process.stdout.write(`${s}\n`);
const note = (s: string) => process.stderr.write(`${s}\n`);

// ------------------------------------------------------------------ arguments

const FLAGS = new Set(["final", "incomplete", "yes", "help", "open", "no-llm", "llm"]);
const OPTIONS = new Set(["api", "model", "cmd", "base-url", "key-env", "effort", "max-tokens", "jobs", "timeout", "limit", "out", "set", "name", "method", "github", "social", "website", "email"]);
function parseArgs(argv: string[]): { words: string[]; opt: Map<string, string> } {
  const words: string[] = [], opt = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { words.push(a); continue; }
    const eq = a.indexOf("="), k = a.slice(2, eq < 0 ? undefined : eq);
    if (FLAGS.has(k) && eq < 0) { opt.set(k, "1"); continue; }
    if (!OPTIONS.has(k)) throw new Stop(`unknown option --${k}; see --help`);
    const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (v === undefined || v === "" || (eq < 0 && v.startsWith("--"))) throw new Stop(`--${k} needs a value`);
    if (opt.has(k)) throw new Stop(`--${k} is given twice`);
    opt.set(k, v);
  }
  return { words, opt };
}
function whole(opt: Map<string, string>, k: string, max: number): number | undefined {
  const v = opt.get(k);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > max) throw new Stop(`--${k} must be a whole number from 1 to ${max}`);
  return Number(v);
}
const maxTokens = (opt: Map<string, string>): number | undefined => whole(opt, "max-tokens", Number.MAX_SAFE_INTEGER);

// ------------------------------------------------------------------ files

interface AnswerLine { readonly id: string; readonly text: string; readonly stop?: string | null; readonly tokensIn?: number | null; readonly tokensOut?: number | null; readonly seconds?: number; readonly model?: string | null; /** Its thinking ended in the same few lines again and again. */ readonly circles?: boolean; /** How many replies at a time to reckon with in the time estimates. */ readonly jobs?: number }
interface Settings { readonly runner: string; /** RunnerData.set. */ readonly set?: string; readonly model: string; readonly api: string; readonly baseUrl?: string; readonly cmdSha?: string; readonly effort?: string; readonly maxTokens?: number; readonly started: string }

/** With `own`, a file the runner wrote: a repeated id keeps its first reply, and half a last line is left out, instead of being a fault. */
function readLines(file: string, own = false): AnswerLine[] {
  if (!existsSync(file)) return [];
  const rows = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split("\n");
  const out = new Map<string, AnswerLine>();
  rows.forEach((raw, i) => {
    if (!raw.trim()) return;
    let v: any;
    try { v = JSON.parse(raw); } catch {
      // A run that was killed can leave half a line at the end; that puzzle is asked again.
      if (own && i === rows.length - 1) return;
      throw new Stop(`${file}, line ${i + 1}: not JSON`);
    }
    if (typeof v?.id !== "string" || typeof v?.text !== "string") throw new Stop(`${file}, line ${i + 1}: needs "id" and "text"`);
    // The dataset files name the puzzles in full.
    v.id = shortId(v.id);
    if (out.has(v.id) && own) return;
    if (out.has(v.id)) throw new Stop(`${file}: ${v.id} appears twice`);
    out.set(v.id, v);
  });
  return [...out.values()];
}
/** Takes the version that a folder was made with. Answers to other puzzles must not be scored or continued. A folder of the old private puzzles has no set. */
function useSetOf(dir: string, s: Settings | null): void {
  const own = DATA.sets.find((x) => x.set === s?.set);
  if (own) use(own); else throw new Stop(`${dir} holds answers to older puzzles: the puzzles changed after that run. Start a new run in a new folder (--out NEW)`);
}
/** Takes the version whose puzzles a file of answers names. */
function useSetFor(ids: readonly string[]): void {
  // Ids of version 1, also those that its set no longer has.
  const own = DATA.sets.find((s) => s.puzzles.some((p) => p.id === ids[0])) ?? (/^(?:T\d|OPEN|LONG|gen|long)/.test(ids[0] ?? "") ? DATA.sets.find((s) => s.id === "1") : undefined);
  if (own) use(own);
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "model";
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
/** Whole or not at all, so an interrupted write never leaves half a file. */
function writeWhole(file: string, text: string, mode = 0o644): void {
  writeFileSync(`${file}.part`, text, { mode });
  renameSync(`${file}.part`, file);
}
/** One run at a time in a folder: two would pay twice and mix their answers. A run touches its lock every 30 s, so an old one is left over from a crash. */
function lock(dir: string): void {
  const file = join(dir, "run.lock");
  for (let again = false; ; again = true) {
    try { writeFileSync(file, String(process.pid), { flag: "wx" }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (again) throw new Stop("another run has just started in this folder");
      const pid = Number(readFileSync(file, "utf8"));
      let alive = false;
      try { if (pid > 0 && pid !== process.pid && Date.now() - statSync(file).mtimeMs < 180_000) { process.kill(pid, 0); alive = true; } } catch (x) { alive = (x as NodeJS.ErrnoException).code === "EPERM"; }
      if (alive) throw new Stop(`a run is already working in this folder (process ${pid}). Wait for it. If that process is not the runner, delete ${file}`);
      rmSync(file, { force: true });
    }
  }
  setInterval(() => { try { utimesSync(file, new Date(), new Date()); } catch { /* the folder is gone; the next answer will say so */ } }, 30_000).unref();
  process.on("exit", () => rmSync(file, { force: true }));
}

/** Does a text end in the same few lines again and again? Only the plain case: near-repeats are not seen. */
export function inCircles(text: string): boolean {
  // Sentences only: a model that draws one board after another repeats most rows without going in circles.
  const words = (s: string) => s.match(/[a-z]{3,}/gi)?.length ?? 0;
  const lines = text.slice(-20_000).split("\n").map((l) => l.trim()).filter((l) => words(l) >= 3);
  if (lines.length >= 60 && new Set(lines).size < lines.length / 4) return true;
  const end = text.trimEnd().slice(-150);
  return words(end) >= 10 && text.slice(-20_000).split(end).length > 4;
}

// ------------------------------------------------------------------ run

function target(opt: Map<string, string>): Target {
  const cmd = opt.get("cmd"), api = opt.get("api");
  if (!cmd === !api) throw new Stop("say how to reach the model: --api openai, anthropic, chat or claude-code, or --cmd \"COMMAND\"");
  const timeoutMs = (whole(opt, "timeout", 1440) ?? 60) * 60_000;
  if (cmd) {
    if (opt.has("key-env")) throw new Stop("--key-env does not go with --cmd: the command sees your environment variables already, so use $NAME in it, never the key itself");
    for (const k of ["base-url", "effort", "max-tokens"]) if (opt.has(k)) throw new Stop(`--${k} does not go with --cmd: put it in the command itself`);
    return { api: "cmd", cmd, timeoutMs };
  }
  const model = opt.get("model");
  if (!model) throw new Stop("--model is missing: the model's id as the provider names it");
  if (api === "claude-code") {
    for (const k of ["base-url", "key-env"]) if (opt.has(k)) throw new Stop(`--${k} does not go with claude-code, which uses the login it already has`);
    if (opt.has("effort") && /haiku-4-5/.test(model)) throw new Stop("this model has no effort setting");
    if (opt.has("effort") && !/^(?:low|medium|high|xhigh|max)$/.test(opt.get("effort")!)) throw new Stop("Claude Code takes --effort low, medium, high, xhigh or max");
    return { api, model, effort: opt.get("effort"), maxTokens: maxTokens(opt), timeoutMs };
  }
  if (api !== "openai" && api !== "anthropic" && api !== "chat") throw new Stop("--api must be openai, anthropic, chat or claude-code");
  const home = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1", chat: undefined }[api];
  const baseUrl = (opt.get("base-url") ?? home)?.replace(/\/+$/, "");
  if (!baseUrl) throw new Stop("--api chat needs --base-url, such as https://openrouter.ai/api/v1");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Stop("--base-url is not a web address"); }
  if (!/^https?:$/.test(url.protocol)) throw new Stop("--base-url must start with https:// or http://");
  if (url.username || url.password || url.search || url.hash) throw new Stop("--base-url must be a plain address: no key, password, ? or # in it. Give a key with --key-env");
  // A provider's own key goes only to that provider, never to another address by accident.
  const keyEnv = opt.get("key-env") ?? (baseUrl === home ? { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" }[api as "openai" | "anthropic"] : undefined);
  const key = keyEnv ? process.env[keyEnv]?.trim() : undefined;
  if (keyEnv && !key && !/^[A-Z][A-Z0-9_]*$/.test(keyEnv)) throw new Stop("--key-env takes the NAME of the environment variable that holds the key, such as OPENROUTER_API_KEY, and no variable has the name you gave. If that was the key itself, replace the key");
  if (keyEnv && !key) throw new Stop(`the environment variable ${keyEnv} is empty: put the API key there (never on the command line)`);
  if (key && !/^[\x21-\x7e]+$/.test(key)) throw new Stop(`the key in ${keyEnv} has a character that cannot be in a key: copy it again`);
  if (key && url.protocol === "http:" && !isLocal(url.hostname)) throw new Stop("this would send your key over the internet unencrypted: use https://");
  return { api, model, baseUrl, key, effort: opt.get("effort"), maxTokens: maxTokens(opt), timeoutMs };
}

async function run(opt: Map<string, string>): Promise<void> {
  const t = target(opt);
  const effort = t.api === "cmd" ? undefined : t.effort;
  const model = opt.get("model");
  if (!model) throw new Stop("--model is missing: with --cmd it is only the name for the results");
  const want = asked(opt);
  if (want) use(want);
  // Version 1 keeps the folder names it had when it was the only one, so that an old run is found again.
  const dir = resolve(opt.get("out") ?? `spinbench-${SET.id === "1" ? "" : `${SET.id}-`}${slug([model, effort].filter(Boolean).join("-"))}`);
  const jobsAsked = whole(opt, "jobs", 64) ?? JOBS, limit = whole(opt, "limit", 1000) ?? Infinity;
  try {
    mkdirSync(dir, { recursive: true });
    lock(dir);
  } catch (e) { throw e instanceof Stop ? e : new Stop(`cannot write to ${dir}: ${(e as Error).message}`); }

  const setFile = join(dir, "run.json"), ansFile = join(dir, "answers.jsonl");
  const answers = new Map(readLines(ansFile, true).map((a) => [a.id, a]));
  const was = existsSync(setFile) ? readJson<Settings>(setFile) : null;
  if (was && answers.size) {
    useSetOf(dir, was);
    if (want && SET !== want) throw new Stop(`${dir} holds a run on version ${SET.id}. For version ${want.id} use another folder (--out NEW)`);
  }
  const settings: Settings = {
    runner: DATA.version, set: SET.set, model, api: t.api, ...(t.api === "cmd" ? { cmdSha: createHash("sha256").update(t.cmd).digest("hex").slice(0, 16) } : { ...(t.api === "claude-code" ? {} : { baseUrl: t.baseUrl }), effort: t.effort ?? "default", ...(t.maxTokens ? { maxTokens: t.maxTokens } : {}) }),
    started: new Date().toISOString(),
  };
  if (was) {
    const same = (s: Settings) => JSON.stringify([s.model, s.api, s.cmdSha ?? s.baseUrl, s.effort ?? null, s.maxTokens ?? null]);
    if (answers.size && same(was) !== same(settings)) throw new Stop(`${dir} holds answers made with other settings (see run.json). One run is one model with one setting: use the same ones, or another --out`);
    if (!answers.size) writeWhole(setFile, JSON.stringify(settings, null, 1) + "\n");
  } else {
    if (answers.size) throw new Stop(`${dir} has answers but no run.json: use another folder`);
    writeWhole(setFile, JSON.stringify(settings, null, 1) + "\n");
  }

  const todo = PUZZLES.slice(0, limit).filter((p) => !answers.has(p.id)), jobs = Math.min(jobsAsked, Math.max(1, todo.length));
  // A model can think for an hour: show now and then that it still does.
  const now = new Map<string, { t0: number; heard: Heard }>();
  const tick = setInterval(() => {
    const xs = [...now].map(([id, x]) => `${id} ${Math.round((Date.now() - x.t0) / 60_000)} min${x.heard.chars ? `, about ${big(x.heard.chars / 2.7)} tokens so far` : ""}`);
    if (xs.length) note(`  working: ${xs.join("; ")}`);
  }, Number(process.env.SPINBENCH_TICK_MS) || 300_000);
  tick.unref();
  if (todo.length) {
    if (t.api === "claude-code") await checkLogin(note);
    if (!answers.size) {
      // One tiny question first, so a wrong key, name or command fails in seconds and uses up no puzzle.
      note(`${model}: one test question first`);
      const heard: Heard = { thinking: "", chars: 0 };
      now.set("test question", { t0: Date.now(), heard });
      const r = await ask(t, "Reply with the single word: ready", (m) => note(`  ${m}`), heard);
      now.clear();
      if (!r.text.trim()) throw new Stop(`the test question got an empty reply (stop reason: ${r.stop ?? "none"}). Nothing was used up`);
      note("  the model answers");
    }
    note(`SpinBench ${SET.id}: ${todo.length} prompt${todo.length === 1 ? "" : "s"}, ${jobs} at a time${answers.size ? `, ${answers.size} already answered` : ""}. Results go to ${dir}`);
    note("Safe to stop: the same command continues.");
  }
  // Half a line from a killed run would run into the next one.
  if (existsSync(ansFile)) writeWhole(ansFile, [...answers.values()].map((a) => JSON.stringify(a) + "\n").join(""));

  let next = 0, done = 0, failed = 0, stuck = 0, stop: Error | null = null;
  // More jobs than prompts do not run, and a local server has one computer for all of them.
  const rate = "baseUrl" in t && isLocal(new URL(t.baseUrl).hostname) ? jobs : jobsAsked;
  const worker = async () => {
    while (!stop && next < todo.length) {
      const p = todo[next++]!;
      const t0 = Date.now(), heard: Heard = { thinking: "", chars: 0, lost: () => keep(false) };
      // For the user to read when there is no answer.
      const keep = (whole: boolean) => { if (heard.thinking) appendFileSync(join(dir, "thinking.jsonl"), JSON.stringify({ id: p.id, whole, ...(inCircles(heard.thinking) ? { circles: true } : {}), thinking: heard.thinking }) + "\n"); };
      now.set(p.id, { t0, heard });
      let r: Reply;
      try {
        r = await ask(t, p.prompt, (m) => note(`  ${p.id}: ${m}`), heard);
      } catch (e) {
        if (!(e instanceof NoReply)) throw e;
        failed++;
        if (!(e instanceof Transient) && !(e instanceof FatalError)) stuck++;
        note(`  ${p.id}: no reply: ${(e as Error).message}${inCircles(heard.thinking) ? ". Its thinking was going in circles" : ""}`);
        // A refused key, or nothing but failures, will not get better by going on.
        if (e instanceof FatalError || (!done && failed >= 3)) stop = e as Error;
        continue;
      } finally { now.delete(p.id); }
      const seconds = Math.round((Date.now() - t0) / 1000);
      const a: AnswerLine = { id: p.id, text: r.text, stop: r.stop, tokensIn: r.tokensIn, tokensOut: r.tokensOut, seconds, model: r.model, jobs: rate, ...(!r.text.trim() && inCircles(heard.thinking) ? { circles: true } : {}) };
      appendFileSync(ansFile, JSON.stringify(a) + "\n");
      keep(true);
      answers.set(p.id, a);
      done++;
      note(`  ${p.id}: ${r.text.trim() ? "answered" : `empty reply (${r.stop ?? "no reason given"})`} in ${seconds} s${r.tokensOut ? `, ${r.tokensOut} output tokens` : ""} (${done + failed} of ${todo.length})`);
      if (r.text.length > MAX_TEXT) note(`  ${p.id}: this reply is over 64 KB and scores 0. If the server puts the model's thinking into the reply, turn on its reasoning parser and start again in a new folder.`);
    }
  };
  try { await Promise.all(Array.from({ length: jobs }, worker)); } finally { clearInterval(tick); }
  report(dir, answers, readJson<Settings>(setFile));
  if (failed) {
    note(`${failed === 1 ? "1 prompt got no reply. It does not count as an answer of the model" : `${failed} prompts got no reply. They do not count as the model's answers`}.`);
    if ((stop as Error | null) instanceof FatalError) note("Fix the cause below, or wait until a usage limit resets. Then run the same command again: it continues.");
    else if (failed > stuck) note("Run the same command again for the ones with a network or server fault.");
    if (stuck) note(`${stuck} ran into the time limit or were rejected: asking again in the same way will probably not help.`);
    process.exitCode = 1;
  }
  if (stop) throw stop;
}
const quote = (s: string) => (/^[\w./-]+$/.test(s) ? s : JSON.stringify(s));

// ------------------------------------------------------------------ results

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const big = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));

const span = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} minutes` : s < 172_800 ? `${Math.round(s / 3600)} hours` : `${Math.round(s / 86_400)} days`);

function report(where: string | null, answers: ReadonlyMap<string, AnswerLine>, s: Settings | null): void {
  const jobs = [...answers.values()].pop()?.jobs ?? 1;
  const limit = s?.maxTokens;
  const rows = PUZZLES.filter((p) => answers.has(p.id)).map((p) => {
    const a = answers.get(p.id)!;
    const r = scoreReply(p, a.text);
    // A cut-off reply without an answer is the model running out of room, not a format slip.
    // Over 64 KB the thinking is in the reply, and more room would not help.
    const room = Math.min(a.tokensOut || Infinity, limit ?? Infinity);
    const problem = r.problem && !r.placed && a.text.length <= MAX_TEXT && /length|max_tokens|max_output/i.test(a.stop ?? "") ? `hit the output limit${room < Infinity ? ` of ${big(room)} tokens` : ""} before answering${a.circles ? ", its thinking going in circles" : ""}` : r.problem;
    return { id: p.id, pieces: p.pieces, attack: r.attack, placed: r.placed, problem, cut: problem !== r.problem };
  }).sort((a, b) => a.pieces - b.pieces || a.id.localeCompare(b.id));
  if (!rows.length) { say("No answers yet."); return; }
  const wide = Math.max(...rows.map((r) => r.id.length));
  say();
  say(`${"Puzzle".padEnd(wide)}  Pieces  Attack`);
  for (const r of rows) say(`${r.id.padEnd(wide)}  ${String(r.pieces).padStart(6)}  ${String(r.attack).padStart(6)}  ${r.problem ?? ""}`.trimEnd());
  say();
  const name = s?.model ?? "Your model";
  const half = new Map(PUZZLES.map((p) => [p.id, p.split])), held = PUZZLES.some((p) => p.split);
  const attack = sum(rows.map((r) => r.attack)), full = rows.length === PUZZLES.length;
  if (full) {
    const ours = SET.leaderboard.length > 0;
    say(`Attack sent on the ${held ? "100 held-out" : PUZZLES.length} puzzles of SpinBench ${SET.id}, ${s ? "one reply each, " : ""}and the output tokens it took${held ? " on all 200" : ""}.${ours ? " SpinBench's own runs used no tools:" : ""}`);
    // A total with replies left out would look cheaper than it was.
    const counts = rows.map((r) => tokensOf(answers.get(r.id)!)), tokens = counts.includes(null) ? undefined : sum(counts as number[]);
    const score = held ? sum(rows.filter((r) => half.get(r.id) === "held-out").map((r) => r.attack)) : attack;
    const table = [...SET.leaderboard, { name, attack: score, tokens, me: true }].sort((a, b) => b.attack - a.attack || Number("me" in b) - Number("me" in a));
    for (const r of table) say(`  ${String(r.attack).padStart(4)}  ${(r.tokens ? big(r.tokens) : "-").padStart(5)}  ${r.name}${"me" in r ? "  <- this run" : ""}`);
    if (held) say(`Held out: ${score}. Training puzzles: ${attack - score}. All: ${attack}. The leaderboard ranks by the held-out ones, which nobody should train on.`);
    if (ours) say(s ? "  One try per puzzle, so small gaps mean little." : "  SpinBench's own runs had one try per puzzle, so small gaps mean little.");
  } else say(`Attack sent so far: ${attack} on ${rows.length} of the ${PUZZLES.length} puzzles of SpinBench ${SET.id}. Not comparable until all are answered.`);
  say(`Legal to the end: ${rows.filter((r) => !r.problem).length} of ${rows.length}.`);

  const cut = rows.filter((r) => r.cut).length;
  if (cut && cut * 2 >= rows.length) {
    // Long puzzles need the most room: when only they were cut off, the rest can still go well.
    const short = rows.some((r) => r.cut && r.pieces <= SET.short), most = !full && cut * 2 > rows.length && short;
    say(`${cut} of ${rows.length} replies used all their room without an answer.${most ? " The rest would probably go the same way." : short ? "" : cut === 1 ? " That was a long puzzle, which needs the most." : " Those were long puzzles, which need the most."} What can help, each in a new folder (--out NEW):`);
    // Without --max-tokens these two gave the model all the room it has.
    if (limit || (s?.api !== "claude-code" && s?.api !== "anthropic")) say("  more room: a larger --max-tokens if the model allows it, and on a local server a larger context. Many local servers cut replies at a small default");
    if (!/^(?:none|off|minimal|low)$/.test(s?.effort ?? "")) say("  less thinking: a lower --effort, by a name the model has. Some local servers ignore it or take another level instead: it worked only if the tokens go down");
    if (where && existsSync(join(where, "thinking.jsonl"))) say(`  what it was thinking: ${join(where, "thinking.jsonl")}`);
  }

  const over = rows.filter((r) => answers.get(r.id)!.text.length > MAX_TEXT).length;
  if (over) say(`${over === 1 ? "1 reply is" : `${over} replies are`} over 64 KB, probably with the thinking in ${over === 1 ? "it, and scores" : "them, and score"} 0. Turn on the server's reasoning parser and use a new folder.`);

  const uncounted = rows.filter((r) => !tokensOf(answers.get(r.id)!)).length;
  if (uncounted) say(uncountedWords(uncounted));

  const by = [...new Set(rows.map((r) => answers.get(r.id)!.model).filter((m): m is string => !!m && m !== s?.model))];
  if (by.length) say(`The provider names the model: ${by.join("; ")}.`);

  const used = rows.map((r) => ({ k: r.pieces, a: answers.get(r.id)! })).filter((x) => x.a.tokensOut);
  const all = PUZZLES.length, left = all - rows.length;
  {
    type Row = (typeof used)[number];
    /** The total over n shorter and m longer puzzles, at the average of the answers so far. */
    const est = (rs: readonly Row[], n: number, m: number, f: (a: AnswerLine) => number) => {
      const mean = (xs: readonly Row[]) => (xs.length ? sum(xs.map((x) => f(x.a))) / xs.length : null);
      const few = mean(rs.filter((x) => x.k <= SET.short)), many = mean(rs.filter((x) => x.k > SET.short));
      return n * (few ?? many!) + m * (many ?? few!);
    };
    const out = (a: AnswerLine) => a.tokensOut!, inn = (a: AnswerLine) => a.tokensIn ?? 0, secs = (a: AnswerLine) => a.seconds ?? 0;
    // An answers file and some servers give no input count: then only the output is shown, because a part of the input would mislead.
    const known = used.every((x) => x.a.tokensIn);
    const both = (f: (count: (a: AnswerLine) => number) => number, sep: string) => `${known ? `${big(f(inn))} in${sep} ` : ""}${big(f(out))} out`;
    if (used.length) say(`Tokens${uncounted ? `, for the ${used.length} with a count` : ""}: ${both((c) => sum(used.map((x) => c(x.a))), ",")}.`);
    else if (where) say("Tokens: not reported by this command or server.");
    if (used.length && left) say(`All ${all} puzzles: very roughly ${both((c) => est(used, FEW, MANY, c), " and")}, judging by ${used.length === 1 ? "this one" : `these ${used.length}`}.`);
    const timed = rows.map((r) => ({ k: r.pieces, a: answers.get(r.id)! })).filter((x) => x.a.seconds);
    if (left && timed.length) say(`Time for the ${left} left: very roughly ${span(est(timed, FEW, MANY, secs) * left / all / jobs)} at ${jobs} at a time.`);
  }
  if (where) {
    const file = join(where, "results.json");
    writeWhole(file, JSON.stringify({ model: name, version: SET.id, settings: s, attack: full ? attack : null, puzzles: rows.map(({ cut: _, ...r }) => r) }, null, 1) + "\n");
    say(`Results: ${file}`);
  }
}

function score(what: string): void {
  const isDir = existsSync(join(what, "answers.jsonl"));
  if (!isDir && !existsSync(what)) throw new Stop(`${what} does not exist`);
  if (!isDir && statSync(what).isDirectory()) throw new Stop(`no answers in ${what} yet: use the "run" command first`);
  const set = isDir && existsSync(join(what, "run.json")) ? readJson<Settings>(join(what, "run.json")) : null;
  if (isDir) useSetOf(what, set);
  const answers = new Map(readLines(isDir ? join(what, "answers.jsonl") : what, isDir).map((a) => [a.id, a]));
  if (!isDir) useSetFor([...answers.keys()]);
  const known = new Set(PUZZLES.map((p) => p.id));
  const odd = [...answers.keys()].filter((id) => !known.has(id));
  if (odd.length) throw new Stop(`not puzzle ids of version ${SET.id}: ${odd.slice(0, 5).join(", ")}${odd.length > 5 ? " ..." : ""}. ${SET.id === "1" ? "The puzzles changed on 26 December 2026" : "One file is for one version"}: for the ones in use, see "node spinbench.mjs prompts${SET.id === "1" ? " --set 1" : ""}"`);
  report(isDir ? resolve(what) : null, answers, set);
}

// ------------------------------------------------------------------ the public leaderboard

async function api(path: string, o: { key?: string; method?: string; body?: string; json?: boolean } = {}): Promise<unknown> {
  let r: Response, text: string;
  try {
    r = await fetch(`${SITE}/api/${path}`, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"), body: o.body, redirect: "error",
      headers: { ...(o.key ? { Authorization: `Bearer ${o.key}` } : {}), ...(o.body === undefined ? {} : { "Content-Type": o.json ? "application/json" : "application/x-ndjson" }) },
    });
    text = await r.text();
  } catch { throw new Lost(`could not reach ${SITE}; try again, that is safe${process.env.HTTPS_PROXY || process.env.https_proxy ? ". Behind a proxy, set NODE_USE_ENV_PROXY=1 (Node 24 or newer)" : ""}`); }
  let v: any = null;
  try { v = JSON.parse(text); } catch { /* not from this server: the status says enough */ }
  if (!r.ok) throw new Stop([`the server says: ${v?.error ?? `HTTP ${r.status}`}`, ...(v?.errors ?? [])].join("\n  "));
  return v;
}

interface Row { readonly id: number; readonly model: string; readonly method: string; readonly name: string; readonly date: string; readonly attack: number; readonly puzzles: number; readonly answered: number; readonly version?: string; readonly heldOut?: number }
/** Where the keys of an entry are kept: in the run's folder, or beside the answers file. One line for each time it was entered, the key and what was sent. */
const entryKey = (what: string): string => (existsSync(join(what, "answers.jsonl")) ? join(what, "entry-key.txt") : `${what}.key`);
const savedKey = (what: string): { key: string; sent: string } | null => {
  const f = entryKey(what), l = existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").at(-1)! : "";
  return l ? { key: l.split(" ")[0]!, sent: l.split(" ")[1] ?? "" } : null;
};
const keyFor = (what: string): string => savedKey(what)?.key ?? (() => { throw new Stop(`${what} has no entry on the leaderboard (no ${entryKey(what)})`); })();
/** Whether the server has an entry for this key: not when an earlier try never arrived. */
const known = async (key: string): Promise<boolean> => {
  try { await api("entry", { key }); return true; } catch (e) { if (/unknown key/.test((e as Error).message)) return false; throw e; }
};
const creditIn = (opt: Map<string, string>) => Object.fromEntries(["github", "social", "website", "email"].flatMap((k) => (opt.has(k) ? [[k, opt.get(k)!.trim()]] : [])));
const tooLong = (answers: readonly AnswerLine[]): void => {
  const n = answers.filter((a) => a.text.length > MAX_TEXT).length;
  if (n) say(n === 1 ? "1 reply is over 64 KB. The server does not take it, so it scores 0." : `${n} replies are over 64 KB. The server does not take them, so they score 0.`);
};
/**
 * The answers as the server takes them. When all together are over its limit, long replies go without their beginning, but
 * only where the end alone gives the same score.
 */
const asFile = (answers: readonly AnswerLine[]): string => {
  const all = answers.map((a) => (a.text.length > MAX_TEXT ? { ...a, text: "" } : a)), whole = all.map(line).join("");
  if (Buffer.byteLength(whole) <= MAX_BODY - 10_000) return whole;
  let cut = 0;
  const short = all.map((a) => {
    const p = PUZZLES.find((x) => x.id === a.id), end = a.text.slice(-8000);
    if (!p || end.length === a.text.length) return a;
    const was = scoreReply(p, a.text), now = scoreReply(p, end);
    if (was.attack !== now.attack || was.placed !== now.placed || (was.problem === null) !== (now.problem === null)) return a;
    cut++;
    return { ...a, text: end };
  });
  if (cut) say(`All replies together are too long for the server, so ${cut} go${cut === 1 ? "es" : ""} without the beginning. The scores stay the same.`);
  return short.map(line).join("");
};
const fits = (body: string): string => {
  const n = Buffer.byteLength(body);
  if (n > MAX_BODY) throw new Stop(`the answers are ${(n / 1024 / 1024).toFixed(1)} MB together and the server takes ${MAX_BODY / 1024 / 1024} MB. In a copy of the file, keep only the JSON object with the placements in each text, and enter that`);
  return body;
};
const sayCounts = (c: { answered: number; missing: number; listless: number }): void => {
  say(`${c.answered} answer${c.answered === 1 ? " is" : "s are"} ready.${c.missing ? ` ${c.missing} ${c.missing === 1 ? "is missing or empty: it scores" : "are missing or empty: they score"} 0.` : ""}`);
  if (c.listless) say(`${c.listless} ${c.listless === 1 ? "has" : "have"} no {"placements": ...} in the text and will score 0.`);
};
const sayRow = (e: Row) => say(`${e.version ? `SpinBench ${e.version}, ` : ""}#${e.id}: ${e.model}, ${e.method}, by ${e.name}: ${e.heldOut === undefined ? `${e.attack} attack` : `${e.heldOut} held-out attack, ${e.attack} on all`}, ${e.answered} of ${e.puzzles} answered, ${e.date}`);

/** Checks the answers, or enters them. */
async function enter(what: string, opt: Map<string, string>): Promise<void> {
  const isDir = existsSync(join(what, "answers.jsonl")), file = isDir ? join(what, "answers.jsonl") : what;
  if (!existsSync(file) || statSync(file).isDirectory()) throw new Stop(`${what} has no answers: give the folder of a run, or a file of answers`);
  const ran = isDir && existsSync(join(what, "run.json")) ? readJson<Settings>(join(what, "run.json")) : null;
  if (ran) useSetOf(what, ran);
  const answers = readLines(file, !!ran);
  if (!ran) useSetFor(answers.map((a) => a.id));
  const have = new Set(answers.map((a) => a.id));
  // "opus" does not say which model ran; the answers do.
  const ids = new Set(answers.map((a) => a.model).filter(Boolean));
  const model = opt.get("model") ?? (!ran ? "" : ran.api === "claude-code" && !/\d/.test(ran.model) ? (ids.size === 1 ? [...ids][0]! : "") : ran.model);
  if (!model || (!opt.has("model") && (model.length > 60 || /^[/~.]|\\|^[a-z]:/i.test(model)))) throw new Stop(`--model is missing: the name to show, of the model or of the program${ran ? `. "${ran.model}" is no good name` : ""}`);
  // A run through an API had no tools; what is behind a command or a file only the user knows.
  const effort = ran?.effort && ran.effort !== "default" ? `effort ${ran.effort}` : "default effort";
  const method = opt.get("method") ?? (ran && ran.api !== "cmd" ? `No tools, ${effort}${ran.maxTokens ? `, at most ${big(ran.maxTokens)} tokens a reply` : ""}` : "");
  if (!method) throw new Stop("--method is missing: what you used, in up to 120 characters, such as \"Opus 5.6 in Claude Code, wrote a beam search\"");
  const name = opt.get("name");
  if (!name) throw new Stop("--name is missing: your name or nickname, shown with the score");
  tooLong(answers);
  const llm = !opt.has("no-llm");
  const credit = creditIn(opt);
  const body = fits(JSON.stringify({ model, method, name, llm, credit, answers: asFile(answers) }));
  const keyFile = entryKey(what), sent = createHash("sha256").update(body).digest("hex").slice(0, 16), was = savedKey(what), same = was?.sent === sent;
  if (was && !same && (await known(was.key))) throw new Stop(`${what} is on the leaderboard already. To change it: node spinbench.mjs update ${quote(what)} --final, with what should change`);
  sayCounts((await api(`answers?public=1&check=1&v=${SET.id}`, { body, json: true })) as Parameters<typeof sayCounts>[0]);
  say(`Version ${SET.id} of SpinBench. Shown to everyone: ${model}${llm ? "" : "* (no language model)"} | ${method} | by ${name}${Object.entries(credit).map(([k, v]) => ` | ${k} ${v}`).join("")} | the moves of the answers`);
  const open = PUZZLES.filter((p) => !have.has(p.id)).length;
  if (!opt.has("final")) { say(`Nothing is entered yet. To enter: the same command with --final${open ? " --incomplete" : ""}`); return; }
  if (open && !opt.has("incomplete")) throw new Stop(`${open === 1 ? "1 puzzle has" : `${open} puzzles have`} no answer yet and would score 0. To enter without, add --incomplete. Nothing was entered`);
  // The key is made here and saved first. When the reply is lost, the same command sends the same key, and the server knows the entry.
  const key = same ? was!.key : `sbe_${randomBytes(24).toString("base64url")}`;
  if (!same) try { writeWhole(keyFile, `${key} ${sent}\n`, 0o600); } catch (e) { throw new Stop(`cannot write ${keyFile}: ${(e as Error).message}`); }
  let got: { entry: Row };
  try { got = (await api(`answers?public=1&v=${SET.id}`, { key, body, json: true })) as typeof got; } catch (e) {
    if (e instanceof Lost) throw new Stop(`${e.message}. The entry may have arrived: the same command again will not enter it twice`);
    if (!same) rmSync(keyFile, { force: true });
    throw e;
  }
  sayRow(got.entry);
  say(`Listed at ${DATA.site}/${SET.id === "1" ? "v1/" : ""}#public. The key that can change or remove it is in ${keyFile}.`);
}

/** Changes the entry of a folder or file: its answers as they are now, and what the options say. */
async function update(what: string, opt: Map<string, string>): Promise<void> {
  const key = keyFor(what), isDir = existsSync(join(what, "answers.jsonl")), file = isDir ? join(what, "answers.jsonl") : what;
  if (opt.has("llm") && opt.has("no-llm")) throw new Stop("--llm and --no-llm say the opposite");
  const change: Record<string, unknown> = Object.fromEntries(["model", "method", "name"].flatMap((k) => (opt.has(k) ? [[k, opt.get(k)!]] : [])));
  if (opt.has("llm") || opt.has("no-llm")) change.llm = opt.has("llm");
  const credit = creditIn(opt);
  if (Object.keys(credit).length) change.credit = credit;
  let open = 0;
  // Without the file only the words change.
  if (existsSync(file)) {
    const ran = isDir && existsSync(join(what, "run.json"));
    if (ran) useSetOf(what, readJson<Settings>(join(what, "run.json")));
    const answers = readLines(file, ran);
    if (!ran) useSetFor(answers.map((a) => a.id));
    const have = new Set(answers.map((a) => a.id));
    tooLong(answers);
    open = PUZZLES.filter((p) => !have.has(p.id)).length;
    change.answers = asFile(answers);
  }
  const body = fits(JSON.stringify(change));
  const was = (await api("entry", { key })) as Row;
  const c = (await api("answers?public=1&update=1&check=1", { key, body, json: true })) as Parameters<typeof sayCounts>[0];
  if ("answers" in change) sayCounts(c);
  say(`Now listed: ${was.model} | ${was.method} | by ${was.name}: ${was.attack} attack`);
  if (!opt.has("final")) { say(`Nothing is changed yet. To change it: the same command with --final${open ? " --incomplete" : ""}`); return; }
  if (open && !opt.has("incomplete")) throw new Stop(`${open === 1 ? "1 puzzle has" : `${open} puzzles have`} no answer and would score 0. To send it without, add --incomplete. Nothing was changed`);
  sayRow(((await api("answers?public=1&update=1", { key, body, json: true })) as { entry: Row }).entry);
}

/** Null when the provider gave no count, or nonsense such as 0. */
const tokensOf = (a: AnswerLine): number | null => (Number.isSafeInteger(a.tokensOut) && a.tokensOut! > 0 ? a.tokensOut! : null);
const line = (a: AnswerLine) => JSON.stringify({ id: a.id, text: a.text, tokensOut: tokensOf(a) }) + "\n";
const uncountedWords = (n: number) => `${n} ${n === 1 ? "reply has" : "replies have"} no token count, so the total is not known.`;

// ------------------------------------------------------------------ main

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || argv.includes("--help") || cmd === "-h") { say(HELP); return; }
  if (cmd === "--version" || cmd === "version") { say(DATA.version); return; }
  if (["key", "submit", "status", "delete"].includes(cmd)) throw new Stop(`"${cmd}" was for the private puzzles, and all puzzles are public now. Enter the public leaderboard instead: node spinbench.mjs enter DIR-or-FILE --name YOU`);
  const { words, opt } = parseArgs(rest);
  const only = (...ks: string[]) => { for (const k of opt.keys()) if (!ks.includes(k)) throw new Stop(`"${cmd}" does not take --${k}`); };
  const one = (what: string) => { if (words.length !== 1) throw new Stop(`usage: node spinbench.mjs ${cmd} ${what}`); return words[0]!; };
  const none = () => { if (words.length) throw new Stop(`"${words[0]}" is not expected here; see --help`); };
  switch (cmd) {
    case "run": none(); only("api", "model", "cmd", "base-url", "key-env", "effort", "max-tokens", "jobs", "timeout", "limit", "out", "set"); return run(opt);
    case "score": only(); return score(one("DIR or FILE"));
    case "prompts": {
      none(); only("open", "set");
      use(asked(opt) ?? SET);
      for (const p of PUZZLES) say(JSON.stringify({ id: p.id, ...(opt.has("open") ? { pieces: p.pieces, board: p.board.map((r) => r.replace(/[^.]/g, "#")), hold: p.hold, queue: p.queue } : {}), ...(p.split ? { split: p.split } : {}), prompt: p.prompt }));
      return;
    }
    case "enter": only("model", "method", "name", "final", "incomplete", "no-llm", "github", "social", "website", "email"); return await enter(one("DIR-or-FILE --name YOU"), opt);
    case "entry": only(); sayRow((await api("entry", { key: keyFor(one("DIR-or-FILE")) })) as Row); return;
    case "update": only("model", "method", "name", "final", "incomplete", "no-llm", "llm", "github", "social", "website", "email"); return await update(one("DIR-or-FILE"), opt);
    case "withdraw": {
      only("yes");
      const what = one("DIR-or-FILE --yes"), key = keyFor(what);
      if (!opt.has("yes")) throw new Stop("this takes the entry off the leaderboard and erases its answers on the server, for good. Add --yes to do it");
      if (await known(key)) await api("entry", { method: "DELETE", key });
      rmSync(entryKey(what), { force: true });
      say("Taken off the leaderboard. The files on this computer are still there.");
      return;
    }
    default: throw new Stop(`no command "${cmd}"; see --help`);
  }
}

// "| head" closes our output: a run goes on without it, anything else is finished.
for (const s of [process.stdout, process.stderr]) s.on("error", (e: NodeJS.ErrnoException) => { if (e.code === "EPIPE" && process.argv[2] !== "run") process.exit(0); });
main(process.argv.slice(2)).catch((e: Error) => {
  note(e instanceof Stop || e instanceof NoReply ? `spinbench: ${e.message}` : `spinbench: unexpected fault: ${e.stack ?? e}`);
  process.exitCode = 1;
});
