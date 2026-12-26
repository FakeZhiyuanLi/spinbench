/**
 * The runner that other people download (docs/RUNNING.md): one file, no packages, for Node, Bun or
 * Deno. It sends each prompt once to the model the user names, keeps the replies in a folder, scores
 * the public puzzles here with the same engine as the server, and hands in the private ones.
 *
 * scripts/build-runner.ts bundles it and puts the public puzzles in SPINBENCH_DATA. Nothing here may
 * import a module that reads the repository's data.
 */
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ask, checkLogin, FatalError, isLocal, NoReply, Transient, type Heard, type Reply, type Target } from "./providers";
import { MAX_TEXT, scoreReply, type RunnerPuzzle } from "./score";

export interface RunnerData {
  readonly version: string;
  /** Which puzzles these are, public and private. An older set had other puzzles under some of the same ids. */
  readonly set: string;
  readonly site: string;
  /** What every prompt starts with; a puzzle's own `prompt` is the rest. */
  readonly head: string;
  readonly puzzles: readonly RunnerPuzzle[];
  /** The website's rows, on the same puzzles. */
  readonly leaderboard: readonly { readonly name: string; readonly attack: number; /** Output tokens, thinking included; none for a program. */ readonly tokens?: number }[];
  /** The website's own runs on the private puzzles of the same set: totals only, most attack first. */
  readonly privateRuns: readonly { readonly name: string; readonly effort: string; readonly attack: number; readonly puzzles: number }[];
}
declare const SPINBENCH_DATA: RunnerData;
const DATA = SPINBENCH_DATA;
const SITE = (process.env.SPINBENCH_URL || DATA.site).replace(/\/$/, "");
const PUZZLES: RunnerPuzzle[] = DATA.puzzles.map((p) => ({ ...p, prompt: DATA.head + p.prompt }));
/** The public puzzles of up to 8 pieces, and the longer ones, which take more tokens. */
const FEW = PUZZLES.filter((p) => p.pieces <= 8).length, MANY = PUZZLES.length - FEW;
/** The private puzzles by length, for the estimates: up to 8 pieces, and longer. */
const PRIVATE = [120, 80] as const, PRIVATE_N = PRIVATE[0] + PRIVATE[1];
/** The most the server takes in one file. */
const MAX_BODY = 6 * 1024 * 1024;
const JOBS = 4;

const HELP = `SpinBench runner ${DATA.version}: can a language model plan a Tetris attack?
Instructions for people and agents: ${DATA.site}/agent.txt

1. Practice: ${PUZZLES.length} public puzzles, scored on this computer. Nothing is sent to SpinBench.

   node spinbench.mjs run --api openai --model MODEL            OPENAI_API_KEY
   node spinbench.mjs run --api anthropic --model MODEL         ANTHROPIC_API_KEY
   node spinbench.mjs run --api chat --base-url URL --key-env NAME --model MODEL
                                                                any OpenAI-compatible server
   node spinbench.mjs run --api claude-code --model MODEL       your Claude Code login, tools off
   node spinbench.mjs run --cmd "COMMAND" --model NAME          prompt on stdin, reply on stdout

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

2. The ${PRIVATE_N} private puzzles, for a score that can be listed. One try. First a public run (1.) with
   at least one real answer: the key takes the model and its settings from there.

   node spinbench.mjs key --run DIR --name YOU --contact YOU@EXAMPLE --agree
        --model NAME     the name to show, if not the model's id
        --build TEXT     for a local model: the exact build, such as "Q4_K_M, llama.cpp"
        --effort LEVEL   after a run with --cmd: what the command sets, or "default"; for a local
                         server that ignores --effort: the level it was started with, or "unknown"
        --max-tokens N   after a run with --cmd only: the same
   node spinbench.mjs run --private DIR --api ... --model MODEL
   node spinbench.mjs submit DIR            check the answers; nothing is used up
   node spinbench.mjs submit DIR --final    hand them in, once
   Open category (any method: tools, code, many tries, or a program without a model):
   node spinbench.mjs key --open --run DIR-or-FILE --model NAME --method "WHAT YOU USED"
                          --name YOU --contact YOU@EXAMPLE --agree
                                            FILE: your answers to the public puzzles, as for "score"
   node spinbench.mjs prompts --private DIR get the private puzzles; write DIR/answers.jsonl yourself,
                                            or use run --private DIR --cmd; then submit as above

   node spinbench.mjs status DIR            deadline and score
   node spinbench.mjs delete DIR --yes      erase the key, contact, answers and score on the server

   --agree means: I will not post, share or train on the puzzles.
   Use only a service that does not train on what you send.

3. Your own harness

   node spinbench.mjs prompts               the public prompts, one JSON object per line: {id, prompt}
        --open                              with pieces, board, hold and queue as data too
   node spinbench.mjs score FILE            score lines of {id, text, tokensOut}
`;

class Stop extends Error {}
const say = (s = "") => process.stdout.write(`${s}\n`);
const note = (s: string) => process.stderr.write(`${s}\n`);

// ------------------------------------------------------------------ arguments

const FLAGS = new Set(["agree", "final", "incomplete", "yes", "help", "open"]);
const OPTIONS = new Set(["api", "model", "cmd", "base-url", "key-env", "effort", "max-tokens", "jobs", "timeout", "limit", "out", "private", "name", "contact", "run", "build", "method"]);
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
/** What the key of an open entry was asked for with: it may have no run behind it. */
interface OpenEntry { readonly category: "open"; readonly model: string; readonly method: string }
interface Settings { readonly runner: string; /** RunnerData.set of a public run. */ readonly set?: string; readonly model: string; readonly api: string; readonly baseUrl?: string; readonly cmdSha?: string; readonly effort?: string; readonly maxTokens?: number; readonly private: boolean; readonly started: string }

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
    if (out.has(v.id) && own) return;
    if (out.has(v.id)) throw new Stop(`${file}: ${v.id} appears twice`);
    out.set(v.id, v);
  });
  return [...out.values()];
}
/** The same id can name another puzzle in an older run, so its answers must not be scored or continued here. */
function checkSet(dir: string, s: Settings | null): void {
  if (!s?.private && s?.set !== DATA.set) throw new Stop(`${dir} holds answers to older puzzles: the public puzzles changed after that run. Start a new run in a new folder (--out NEW)`);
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

const PRIVATE_NOTE = `These are SpinBench's private puzzles. You agreed not to post, share or train on them.
Do not commit this folder, and do not open prompts.jsonl or answers.jsonl in an AI assistant whose
chats are kept for training. key.txt is your key; it cannot be shown again.
Use only a service that does not train on what you send. The free Gemini tier does in most
countries, and a personal Claude account does if "Help improve Claude" is on in its privacy settings.
When you have your score, you can delete this folder.
`;

async function run(opt: Map<string, string>): Promise<void> {
  const t = target(opt);
  const effort = t.api === "cmd" ? undefined : t.effort;
  const model = opt.get("model");
  if (!model) throw new Stop("--model is missing: with --cmd it is only the name for the results");
  const priv = opt.get("private");
  if (priv && opt.has("out")) throw new Stop("--private already names the folder");
  const dir = resolve(priv ?? opt.get("out") ?? `spinbench-${slug([model, effort].filter(Boolean).join("-"))}`);
  const jobsAsked = whole(opt, "jobs", 64) ?? JOBS, limit = whole(opt, "limit", 1000) ?? Infinity;
  if (priv) keyOf(dir);
  try {
    mkdirSync(dir, { recursive: true });
    lock(dir);
  } catch (e) { throw e instanceof Stop ? e : new Stop(`cannot write to ${dir}: ${(e as Error).message}`); }

  const settings: Settings = {
    runner: DATA.version, ...(priv ? {} : { set: DATA.set }), model, api: t.api, ...(t.api === "cmd" ? { cmdSha: createHash("sha256").update(t.cmd).digest("hex").slice(0, 16) } : { ...(t.api === "claude-code" ? {} : { baseUrl: t.baseUrl }), effort: t.effort ?? "default", ...(t.maxTokens ? { maxTokens: t.maxTokens } : {}) }),
    private: !!priv, started: new Date().toISOString(),
  };
  // An open entry may do as it likes: another model or command for the rest, or a program of its own for a part.
  const free = !!priv && isOpen(dir);
  if (priv && !free && existsSync(join(dir, "declared.json"))) {
    // The score is listed with these settings, so the run must have them.
    const said = readJson<Settings>(join(dir, "declared.json"));
    const of = (s: Settings) => JSON.stringify([s.model, s.api, s.cmdSha ?? s.baseUrl ?? null, s.effort ?? null, s.maxTokens ?? null]);
    if (of(said) !== of(settings)) throw new Stop(`this key is for the model and settings of your public run (see declared.json in ${dir}): use the same options, or get another key`);
  }
  const setFile = join(dir, "run.json"), ansFile = join(dir, "answers.jsonl");
  const answers = new Map(readLines(ansFile, true).map((a) => [a.id, a]));
  if (existsSync(setFile) && !free) {
    const was = readJson<Settings>(setFile);
    const same = (s: Settings) => JSON.stringify([s.model, s.api, s.cmdSha ?? s.baseUrl, s.effort ?? null, s.maxTokens ?? null, s.private]);
    if (answers.size && !priv) checkSet(dir, was);
    if (answers.size && same(was) !== same(settings)) throw new Stop(`${dir} holds answers made with other settings (see run.json). One run is one model with one setting: use the same ones, or ${priv ? "ask for another key" : "another --out"}`);
    if (!answers.size) writeWhole(setFile, JSON.stringify(settings, null, 1) + "\n");
  } else {
    if (answers.size && !free) throw new Stop(`${dir} has answers but no run.json: use another folder`);
    writeWhole(setFile, JSON.stringify(settings, null, 1) + "\n");
  }

  const promptFile = join(dir, "prompts.jsonl");
  const load = () => (priv ? readFileSync(promptFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; prompt: string }) : PUZZLES);
  const left = () => load().slice(0, limit).filter((p) => !answers.has(p.id));
  const fresh = !!priv && !existsSync(promptFile);
  // A model can think for an hour: show now and then that it still does.
  const now = new Map<string, { t0: number; heard: Heard }>();
  const tick = setInterval(() => {
    const xs = [...now].map(([id, x]) => `${id} ${Math.round((Date.now() - x.t0) / 60_000)} min${x.heard.chars ? `, about ${big(x.heard.chars / 2.7)} tokens so far` : ""}`);
    if (xs.length) note(`  working: ${xs.join("; ")}`);
  }, Number(process.env.SPINBENCH_TICK_MS) || 300_000);
  tick.unref();
  if (fresh || left().length) {
    if (priv) {
      // Before anything is paid for: does the server still take answers from this key?
      const me = (await api("me", { key: keyOf(dir) })) as Mine;
      if (me.state !== "ready" && me.state !== "started") throw new Stop(`this key is ${WORDS[me.state] ?? me.state}: more answers would not count`);
      if (me.deadline) note(`This key is open until ${me.deadline}.`);
    }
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
  }
  if (fresh) {
    writeWhole(promptFile, (await api("puzzles", { key: keyOf(dir) })) as string, 0o600);
    note("Downloaded the private prompts. The key now works for 14 days.");
  }
  const puzzles = load(), todo = left(), jobs = Math.min(jobsAsked, Math.max(1, todo.length));
  if (todo.length) {
    note(`${todo.length} prompt${todo.length === 1 ? "" : "s"}, ${jobs} at a time${answers.size ? `, ${answers.size} already answered` : ""}. Results go to ${dir}`);
    note("Safe to stop: the same command continues.");
  }
  // Half a line from a killed run would run into the next one.
  if (existsSync(ansFile)) writeWhole(ansFile, [...answers.values()].map((a) => JSON.stringify(a) + "\n").join(""), priv ? 0o600 : 0o644);

  let next = 0, done = 0, failed = 0, stuck = 0, stop: Error | null = null, warned = false;
  // More jobs than prompts do not run, and a local server has one computer for all of them.
  const rate = "baseUrl" in t && isLocal(new URL(t.baseUrl).hostname) ? jobs : jobsAsked;
  const worker = async () => {
    while (!stop && next < todo.length) {
      const p = todo[next++]!;
      const t0 = Date.now(), heard: Heard = { thinking: "", chars: 0, lost: () => keep(false) };
      // For the user to read when there is no answer. Not for the private puzzles, which should leave few traces.
      const keep = (whole: boolean) => { if (!priv && heard.thinking) appendFileSync(join(dir, "thinking.jsonl"), JSON.stringify({ id: p.id, whole, ...(inCircles(heard.thinking) ? { circles: true } : {}), thinking: heard.thinking }) + "\n"); };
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
      if (!existsSync(ansFile)) writeFileSync(ansFile, "", { mode: priv ? 0o600 : 0o644 });
      appendFileSync(ansFile, JSON.stringify(a) + "\n");
      keep(true);
      answers.set(p.id, a);
      done++;
      note(`  ${p.id}: ${r.text.trim() ? "answered" : `empty reply (${r.stop ?? "no reason given"})`} in ${seconds} s${r.tokensOut ? `, ${r.tokensOut} output tokens` : ""} (${done + failed} of ${todo.length})`);
      if (r.text.length > MAX_TEXT) note(`  ${p.id}: this reply is over 64 KB and scores 0. If the server puts the model's thinking into the reply, turn on its reasoning parser and start again in a new folder.`);
      if (priv && !warned && sizeOf([...answers.values()]) / answers.size * puzzles.length > MAX_BODY) { warned = true; note("  These replies are so long that all of them together may pass the 6 MB the server takes."); }
    }
  };
  try { await Promise.all(Array.from({ length: jobs }, worker)); } finally { clearInterval(tick); }
  if (priv) {
    say(`${answers.size} of ${puzzles.length} answered. Answers: ${ansFile}`);
    say(answers.size === puzzles.length ? `Next: node spinbench.mjs submit ${quote(priv)}` : failed ? "Not all prompts are answered yet." : "Run it again without --limit for the rest.");
  } else report(dir, answers, readJson<Settings>(setFile));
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
  const attack = sum(rows.map((r) => r.attack)), full = rows.length === PUZZLES.length;
  if (full) {
    say(`Attack sent on the ${PUZZLES.length} public puzzles, ${s ? "one reply each, " : ""}and the output tokens it took. The website's rows used no tools:`);
    // A total with replies left out would look cheaper than it was.
    const counts = rows.map((r) => tokensOf(answers.get(r.id)!)), tokens = counts.includes(null) ? undefined : sum(counts as number[]);
    const table = [...DATA.leaderboard, { name, attack, tokens, me: true }].sort((a, b) => b.attack - a.attack || Number("me" in b) - Number("me" in a));
    for (const r of table) say(`  ${String(r.attack).padStart(4)}  ${(r.tokens ? big(r.tokens) : "-").padStart(5)}  ${r.name}${"me" in r ? "  <- this run" : ""}`);
    say(s ? "  One try per puzzle, so small gaps mean little." : "  The website's rows had one try per puzzle, so small gaps mean little.");
  } else say(`Attack sent so far: ${attack} on ${rows.length} of the ${PUZZLES.length} puzzles. Not comparable until all are answered.`);
  say(`Legal to the end: ${rows.filter((r) => !r.problem).length} of ${rows.length}.`);

  const cut = rows.filter((r) => r.cut).length;
  if (cut && cut * 2 >= rows.length) {
    // Long puzzles need the most room: when only they were cut off, the rest can still go well.
    const short = rows.some((r) => r.cut && r.pieces <= 8), most = !full && cut * 2 > rows.length && short;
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
      const few = mean(rs.filter((x) => x.k <= 8)), many = mean(rs.filter((x) => x.k > 8));
      return n * (few ?? many!) + m * (many ?? few!);
    };
    const out = (a: AnswerLine) => a.tokensOut!, inn = (a: AnswerLine) => a.tokensIn ?? 0, secs = (a: AnswerLine) => a.seconds ?? 0;
    // An answers file and some servers give no input count: then only the output is shown, because a part of the input would mislead.
    const known = used.every((x) => x.a.tokensIn);
    const both = (f: (count: (a: AnswerLine) => number) => number, sep: string) => `${known ? `${big(f(inn))} in${sep} ` : ""}${big(f(out))} out`;
    if (used.length) say(`Tokens${uncounted ? `, for the ${used.length} with a count` : ""}: ${both((c) => sum(used.map((x) => c(x.a))), ",")}.`);
    else if (where) say("Tokens: not reported by this command or server.");
    if (used.length && left) say(`All ${all} public puzzles: very roughly ${both((c) => est(used, FEW, MANY, c), " and")}, judging by ${used.length === 1 ? "this one" : `these ${used.length}`}.`);
    const timed = rows.map((r) => ({ k: r.pieces, a: answers.get(r.id)! })).filter((x) => x.a.seconds);
    if (left && timed.length) say(`Time for the ${left} left: very roughly ${span(est(timed, FEW, MANY, secs) * left / all / jobs)} at ${jobs} at a time.`);
    if (used.length) say(`For scale, the ${PRIVATE_N} private puzzles would take about ${both((c) => est(used, ...PRIVATE, c), " and")}${timed.length ? `, and ${span(est(timed, ...PRIVATE, secs) / jobs)} at ${jobs} at a time. A key is open for 14 days` : ""}.`);
  }
  if (where) {
    const file = join(where, "results.json");
    writeWhole(file, JSON.stringify({ model: name, settings: s, attack: full ? attack : null, puzzles: rows.map(({ cut: _, ...r }) => r) }, null, 1) + "\n");
    say(`Results: ${file}`);
  }
}

function score(what: string): void {
  const isDir = existsSync(join(what, "answers.jsonl"));
  if (!isDir && !existsSync(what)) throw new Stop(`${what} does not exist`);
  if (!isDir && statSync(what).isDirectory()) throw new Stop(`no answers in ${what} yet: use the "run" command first`);
  const set = isDir && existsSync(join(what, "run.json")) ? readJson<Settings>(join(what, "run.json")) : null;
  if (set?.private) throw new Stop("this folder holds the private puzzles: only the server scores them. Use submit");
  if (isDir) checkSet(what, set);
  const answers = new Map(readLines(isDir ? join(what, "answers.jsonl") : what, isDir).map((a) => [a.id, a]));
  const known = new Set(PUZZLES.map((p) => p.id));
  const odd = [...answers.keys()].filter((id) => !known.has(id));
  if (odd.length) throw new Stop(`not public puzzle ids: ${odd.slice(0, 5).join(", ")}${odd.length > 5 ? " ..." : ""}`);
  report(isDir ? resolve(what) : null, answers, set);
}

// ------------------------------------------------------------------ the private set

/** Whether the key of this folder is for the open category. */
const isOpen = (dir: string): boolean => existsSync(join(dir, "declared.json")) && "category" in readJson<object>(join(dir, "declared.json"));
const keyOf = (dir: string): string => {
  const f = join(dir, "key.txt");
  if (!existsSync(f)) throw new Stop(`${f} does not exist: make the folder with the "key" command first`);
  return readFileSync(f, "utf8").trim();
};
async function api(path: string, o: { key?: string; method?: string; body?: string; json?: boolean } = {}): Promise<unknown> {
  let r: Response, text: string;
  try {
    r = await fetch(`${SITE}/api/${path}`, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"), body: o.body, redirect: "error",
      headers: { ...(o.key ? { Authorization: `Bearer ${o.key}` } : {}), ...(o.body === undefined ? {} : { "Content-Type": o.json ? "application/json" : "application/x-ndjson" }) },
    });
    text = await r.text();
  } catch { throw new Stop(`could not reach ${SITE}; try again, that is safe${process.env.HTTPS_PROXY || process.env.https_proxy ? ". Behind a proxy, set NODE_USE_ENV_PROXY=1 (Node 24 or newer)" : ""}`); }
  let v: any = null;
  try { v = JSON.parse(text); } catch { /* the prompts are lines of JSON, not one value */ }
  if (!r.ok) throw new Stop([`the server says: ${v?.error ?? `HTTP ${r.status}`}`, ...(v?.errors ?? [])].join("\n  "));
  return path === "puzzles" ? text : v;
}

async function newKey(opt: Map<string, string>): Promise<void> {
  const need = (k: string, why: string) => opt.get(k) ?? (() => { throw new Stop(`--${k} is missing: ${why}`); })();
  const from = need("run", opt.has("open") ? "a file with your answers to the public puzzles, or the folder of a public run" : "the folder of your public run. Run the public puzzles first: the key takes the model and its settings from there");
  if (opt.has("open")) return openKey(opt, from);
  if (opt.has("method")) throw new Stop("--method goes with --open: it says what an entry in the open category used");
  if (!existsSync(join(from, "run.json")) || !existsSync(join(from, "answers.jsonl"))) throw new Stop(`${from} is not the folder of a run`);
  const ran = readJson<Settings>(join(from, "run.json"));
  if (ran.private) throw new Stop("--run takes the folder of a public run");
  checkSet(from, ran);
  if (!placedOne(readLines(join(from, "answers.jsonl"), true))) throw new Stop("that run has no answer with a legal placement yet, so the private puzzles would only cost you time. Get one real answer on the public ones first");
  // "opus" does not say which model ran; the answers do.
  const ids = new Set(readLines(join(from, "answers.jsonl"), true).map((a) => a.model).filter(Boolean));
  const model = opt.get("model") ?? (ran.api === "claude-code" && !/\d/.test(ran.model) ? (ids.size === 1 ? [...ids][0]! : "") : ran.model);
  if (!model || (!opt.has("model") && (model.length > 60 || /^[/~.]|\\|^[a-z]:/i.test(model)))) throw new Stop(`--model is missing: "${ran.model}" is no good name to show with the score. Give the full name of the model`);
  const { name, contact } = person(opt);
  // A command's settings are inside it, where the runner does not look.
  if (ran.api === "cmd" && (!opt.has("effort") || !opt.has("max-tokens"))) throw new Stop("your run used --cmd, so say what it sets: --effort and --max-tokens, each a value or \"default\"");
  // A local server may ignore the effort it is sent, so its own setting can be stated.
  const local = !!ran.baseUrl && isLocal(new URL(ran.baseUrl).hostname);
  for (const k of ["effort", "max-tokens"]) if (opt.has(k) && ran.api !== "cmd" && !(local && k === "effort")) throw new Stop(`--${k} comes from your public run`);
  const effort = opt.get("effort") ?? ran.effort ?? "default", maxTokens = opt.get("max-tokens") ?? String(ran.maxTokens ?? "default");
  if (local && !opt.has("build")) throw new Stop("--build is missing: the exact build of your local model, with its quantization, such as \"Q4_K_M, llama.cpp\"");
  const at = await saveKey(opt, model, ran, { model, name, contact, agree: true, effort, maxTokens, ...(opt.has("build") ? { build: opt.get("build") } : {}) });
  say(`Listed as: ${model}, effort ${effort}, output limit ${maxTokens}${opt.has("build") ? `, ${opt.get("build")}` : ""}.`);
  say(`Next, with the same options as your public run: node spinbench.mjs run --private ${at} --api ... --model ...`);
}

const placedOne = (answers: readonly AnswerLine[]): boolean => {
  const byId = new Map(PUZZLES.map((p) => [p.id, p]));
  return answers.some((a) => byId.has(a.id) && scoreReply(byId.get(a.id)!, a.text).placed);
};
function person(opt: Map<string, string>): { name: string; contact: string } {
  const name = opt.get("name"), contact = opt.get("contact");
  if (!name) throw new Stop("--name is missing: your name or nickname, shown with the score");
  if (!contact) throw new Stop("--contact is missing: an email address or handle, kept private");
  if (!opt.has("agree")) throw new Stop("--agree is missing. It means: I will not post, share or train on the puzzles. The person who runs this must decide that, not an agent");
  return { name, contact };
}

/** A key for the open category. `from` is a run's folder, or a file of answers to the public puzzles that were made in any way. */
async function openKey(opt: Map<string, string>, from: string): Promise<void> {
  for (const k of ["effort", "max-tokens", "build"]) if (opt.has(k)) throw new Stop(`--${k} does not go with --open: put what matters in --method`);
  const isDir = existsSync(join(from, "answers.jsonl")), file = isDir ? join(from, "answers.jsonl") : from;
  if (!existsSync(file) || statSync(file).isDirectory()) throw new Stop(`${from} has no answers: --run takes the folder of a public run, or a file of answers to the public puzzles`);
  if (isDir && existsSync(join(from, "run.json"))) {
    const ran = readJson<Settings>(join(from, "run.json"));
    if (ran.private) throw new Stop("--run takes answers to the public puzzles");
    checkSet(from, ran);
  }
  if (!placedOne(readLines(file, isDir))) throw new Stop("those answers have no legal placement yet, so the private puzzles would only cost you time. Get one real answer on the public ones first");
  const model = opt.get("model"), method = opt.get("method");
  if (!model) throw new Stop("--model is missing: the name to show, of the model or of the program");
  if (!method) throw new Stop("--method is missing: what you used, in up to 120 characters, such as \"Opus 5.6 in Claude Code, wrote a beam search\"");
  const at = await saveKey(opt, model, { category: "open", model, method }, { model, ...person(opt), agree: true, category: "open", method });
  say(`Listed as: ${model}, open category, ${method}.`);
  say(`Next: node spinbench.mjs prompts --private ${at}`);
}

/** Asks for the key and keeps it in a new folder, which it returns as it is written in a command. */
async function saveKey(opt: Map<string, string>, model: string, declared: Settings | OpenEntry, request: object): Promise<string> {
  const short = opt.get("out") ?? `spinbench-private-${slug(model)}`, dir = resolve(short);
  if (existsSync(dir)) throw new Stop(`${dir} exists already: use another --out`);
  // The folder first: a key that cannot be saved would be lost.
  const file = join(dir, "key.txt");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, "", { mode: 0o600 });
    chmodSync(file, 0o600);
    writeFileSync(join(dir, "PRIVATE.txt"), PRIVATE_NOTE);
    writeFileSync(join(dir, ".gitignore"), "*\n");
    writeFileSync(join(dir, "declared.json"), JSON.stringify(declared, null, 1) + "\n");
  } catch (e) { throw new Stop(`cannot write to ${dir}: ${(e as Error).message}`); }
  let key: string;
  try {
    key = ((await api("requests", { body: JSON.stringify(request), json: true })) as { key: string }).key;
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  try { writeFileSync(file, `${key}\n`); } catch { say(`Could not save the key. Put it in ${file} yourself: ${key}`); }
  say(`Your key is in ${join(dir, "key.txt")}. The 14 days start when the prompts are downloaded.`);
  say("Use only a service that does not train on what you send (see PRIVATE.txt in the folder).");
  return quote(short);
}

/** The private puzzles for a program or harness of the user's own, which writes answers.jsonl beside them. */
async function fetchPrompts(dir: string): Promise<void> {
  const file = join(dir, "prompts.jsonl"), key = keyOf(dir);
  if (!existsSync(file)) {
    writeWhole(file, (await api("puzzles", { key })) as string, 0o600);
    say("Downloaded the private puzzles. The key now works for 14 days.");
  }
  say(`Puzzles: ${file}`);
  say(`Write ${join(dir, "answers.jsonl")}, one line per puzzle: {"id":"q001","text":"...","tokensOut":null}. "text" holds the JSON object that the prompt describes: {"placements":[...]}.`);
  say(`Then: node spinbench.mjs submit ${quote(dir)}`);
}

interface Mine { state: string; /** None from a server before the categories. */ category?: string; model: string; deadline: string | null; published: boolean; score: { puzzles: number; answered: number; uncounted: number; tokens: number; legal: number; attack: number; byPieces: { pieces: number; puzzles: number; attack: number }[] } | null }
const WORDS: Record<string, string> = { ready: "ready; the first download starts the 14 days", started: "open", scoring: "being scored now; ask again in a minute", done: "scored already", expired: "past its 14 days, or for an earlier set of puzzles (then get a new key)", revoked: "closed" };
async function showMine(v: Mine): Promise<void> {
  const open = v.category === "open";
  say(`${v.model}${open ? ", open category" : ""}: ${v.score ? "scored" : WORDS[v.state] ?? v.state}${v.state === "started" ? ` until ${v.deadline}` : ""}`);
  if (!v.score) return;
  const { score: s } = v, short = sum(s.byPieces.filter((g) => g.pieces <= 8).map((g) => g.attack));
  say(`Attack sent: ${s.attack} on ${s.puzzles} puzzles (${short} with 4 to 8 pieces, ${s.attack - short} with 9 to 18).`);
  const row = (attack: number, puzzles: number, name: string) => say(`  ${String(attack).padStart(4)}  ${(attack / puzzles).toFixed(1).padStart(4)}  ${name}`);
  // An older runner has the totals of older private puzzles, so ask the server which set it scores.
  const now = (await api("status").catch(() => null)) as { set?: string } | null;
  if (now?.set === DATA.set) {
    say("Attack and attack per puzzle, beside the website's own runs on the same puzzles, which used no tools:");
    const table = [...DATA.privateRuns.map((r) => ({ ...r, name: `${r.name}, effort ${r.effort}` })), { name: `${v.model}  <- this run${open ? ", open category" : ""}`, attack: s.attack, puzzles: s.puzzles }];
    for (const r of table.sort((a, b) => b.attack / b.puzzles - a.attack / a.puzzles)) row(r.attack, r.puzzles, r.name);
    say(open ? "  The website's runs had one try per puzzle, so small gaps mean little." : "  One try per puzzle, so small gaps mean little.");
  } else {
    say(`Attack per puzzle: ${(s.attack / s.puzzles).toFixed(1)}.`);
    if (now?.set) say(`This runner is older than the private puzzles. For the website's own runs on them, see ${DATA.site}/submit.html`);
  }
  say(`Answered ${s.answered}, legal to the end ${s.legal}. ${s.uncounted ? (open ? "" : uncountedWords(s.uncounted)) : `Output tokens: ${big(s.tokens)}.`}`.trim());
  say(v.published ? "It is listed on the website." : "It is not listed on the website. The owner decides what is listed.");
}

/** Null when the provider gave no count, or nonsense such as 0. */
const tokensOf = (a: AnswerLine): number | null => (Number.isSafeInteger(a.tokensOut) && a.tokensOut! > 0 ? a.tokensOut! : null);
const line = (a: AnswerLine) => JSON.stringify({ id: a.id, text: a.text, tokensOut: tokensOf(a) }) + "\n";
const uncountedWords = (n: number) => `${n} ${n === 1 ? "reply has" : "replies have"} no token count, so the total is not known.`;
const sizeOf = (xs: readonly AnswerLine[]) => sum(xs.map((a) => Buffer.byteLength(line(a))));
async function submit(dir: string, final: boolean, incomplete: boolean): Promise<void> {
  const key = keyOf(dir), file = join(dir, "prompts.jsonl");
  // An open entry writes this file itself, so a slip in it must be said, not mended.
  const free = isOpen(dir), all = readLines(join(dir, "answers.jsonl"), !free), have = new Set(all.map((a) => a.id));
  if (!all.length) throw new Stop("no answers in this folder yet");
  // One over the limit goes without its text, because its tokens count in the total.
  const long = all.filter((a) => a.text.length > MAX_TEXT), send = all.map((a) => (a.text.length > MAX_TEXT ? { ...a, text: "" } : a));
  if (long.length) say(long.length === 1 ? "1 reply is over 64 KB. The server does not take it, so it scores 0." : `${long.length} replies are over 64 KB. The server does not take them, so they score 0.`);
  if (long.length === all.length) throw new Stop("no reply is short enough to hand in");
  const size = sizeOf(send), mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  if (size > MAX_BODY) throw new Stop(`the answers are ${mb(size)} MB together and the server takes ${mb(MAX_BODY)} MB. Nothing was used up`);
  const open = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter((l) => !have.has(JSON.parse(l).id)).length : 0;
  const todo = free ? `${open === 1 ? "1 puzzle has" : `${open} puzzles have`} no line in ${join(dir, "answers.jsonl")} and would score 0: add ${open === 1 ? "it" : "them"} first` : `${open === 1 ? "1 prompt was" : `${open} prompts were`} never answered and would score 0: run the "run --private" command again first`;
  if (final && open && !incomplete) throw new Stop(`${todo}. To hand in without them, add --incomplete. Nothing was used up`);
  const body = send.map(line).join("");
  const c = (await api("answers?check=1", { key, body })) as { answered: number; missing: number; uncounted: number; tokens: number; listless?: number };
  say(`${c.answered} answer${c.answered === 1 ? " is" : "s are"} ready.${c.missing ? ` ${c.missing} ${c.missing === 1 ? "is missing or empty: it scores" : "are missing or empty: they score"} 0.` : ""}${c.uncounted && !(free && !c.tokens) ? ` ${uncountedWords(c.uncounted)}` : ""}`);
  if (c.listless) say(`${c.listless} ${c.listless === 1 ? "has" : "have"} no {"placements": ...} in the text and will score 0.`);
  if (!final) {
    say(open ? `${todo}. Nothing is used up yet.` : `Nothing is used up yet. To hand them in, once: node spinbench.mjs submit ${quote(dir)} --final`);
    return;
  }
  let v: Mine;
  try {
    v = (await api("answers", { key, body })) as Mine;
  } catch (e) {
    // The reply can be lost after the answers arrived, so ask what became of them.
    v = (await api("me", { key }).catch(() => { throw e; })) as Mine;
    if (v.state === "started") throw e;
  }
  if (v.score) writeWhole(join(dir, "results.json"), JSON.stringify(v, null, 1) + "\n");
  await showMine(v);
}

// ------------------------------------------------------------------ main

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || argv.includes("--help") || cmd === "-h") { say(HELP); return; }
  if (cmd === "--version" || cmd === "version") { say(DATA.version); return; }
  const { words, opt } = parseArgs(rest);
  const only = (...ks: string[]) => { for (const k of opt.keys()) if (!ks.includes(k)) throw new Stop(`"${cmd}" does not take --${k}`); };
  const one = (what: string) => { if (words.length !== 1) throw new Stop(`usage: node spinbench.mjs ${cmd} ${what}`); return words[0]!; };
  const none = () => { if (words.length) throw new Stop(`"${words[0]}" is not expected here; see --help`); };
  switch (cmd) {
    case "run": none(); only("api", "model", "cmd", "base-url", "key-env", "effort", "max-tokens", "jobs", "timeout", "limit", "out", "private"); return run(opt);
    case "score": only(); return score(one("DIR or FILE"));
    case "prompts": {
      none(); only("open", "private");
      const dir = opt.get("private");
      if (dir) return fetchPrompts(dir);
      for (const p of PUZZLES) say(JSON.stringify({ id: p.id, ...(opt.has("open") ? { pieces: p.pieces, board: p.board.map((r) => r.replace(/[^.]/g, "#")), hold: p.hold, queue: p.queue } : {}), prompt: p.prompt }));
      return;
    }
    case "key": none(); only("run", "model", "build", "effort", "max-tokens", "name", "contact", "agree", "out", "open", "method"); return newKey(opt);
    case "submit": only("final", "incomplete"); return submit(one("DIR [--final]"), opt.has("final"), opt.has("incomplete"));
    case "status": only(); return await showMine((await api("me", { key: keyOf(one("DIR")) })) as Mine);
    case "delete": {
      only("yes");
      const dir = one("DIR --yes"), key = keyOf(dir);
      if (!opt.has("yes")) throw new Stop("this erases the key, your contact, the answers and the score on the server, for good. Add --yes to do it");
      await api("me", { method: "DELETE", key });
      say("Erased on the server. The folder on this computer is still there.");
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
