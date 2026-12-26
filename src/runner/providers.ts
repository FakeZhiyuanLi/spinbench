/**
 * How the runner reaches a model: one prompt in, the whole final reply out, no tools and no system
 * prompt of ours. A reply is asked for again only when none arrived (a network fault, a busy
 * server, a stream that broke off). A reply that did arrive is final, also a cut-off, empty or
 * refused one.
 *
 * node:http is used instead of fetch because fetch gives up after five silent minutes, and a model
 * can think for longer than that.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface HttpTarget {
  readonly api: "openai" | "anthropic" | "chat";
  readonly model: string;
  readonly baseUrl: string;
  readonly key?: string;
  readonly effort?: string;
  readonly maxTokens?: number;
  readonly timeoutMs: number;
}
export interface ClaudeCodeTarget {
  readonly api: "claude-code";
  readonly model: string;
  readonly effort?: string;
  readonly maxTokens?: number;
  readonly timeoutMs: number;
}
export interface CmdTarget { readonly api: "cmd"; readonly cmd: string; readonly timeoutMs: number }
export type Target = HttpTarget | ClaudeCodeTarget | CmdTarget;

export interface Reply {
  readonly text: string;
  /** Why the model stopped, in the provider's words. */
  readonly stop: string | null;
  readonly tokensIn: number | null;
  readonly tokensOut: number | null;
  /** The model that answered, as the provider names it. */
  readonly model: string | null;
}

/** What has arrived of a reply so far, for the progress line and the thinking file. Never part of the score. */
export interface Heard { thinking: string; chars: number; /** Called when an attempt ends without a whole reply, before its thinking is dropped. */ readonly lost?: () => void }

/** No whole reply arrived. This class alone: asking again in the same way will probably not help (a rejected option, the time limit). */
export class NoReply extends Error {}
/** Nothing will work until the user changes something: a wrong key, no credit, an unknown model. */
export class FatalError extends NoReply {}
/** Asking again can help. */
export class Transient extends NoReply {
  constructor(message: string, readonly waitMs?: number) { super(message); }
}

/** A computer of the user's own or on their network, by its name or address. */
export const isLocal = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return !/[.:]/.test(h) || /\.(?:local|lan|internal|home\.arpa|ts\.net)$/.test(h) || h === "::1" || /^f[cd][0-9a-f]{2}:/.test(h) || (/^[\d.]+$/.test(h) && /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(h));
};

const TRIES = 6;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Asks once, and again only when no reply arrived. */
export async function ask(t: Target, prompt: string, log: (m: string) => void, heard: Heard = { thinking: "", chars: 0 }): Promise<Reply> {
  secret = "key" in t && t.key ? t.key : "";
  for (let n = 1; ; n++) {
    heard.thinking = ""; heard.chars = 0;
    try {
      return t.api === "cmd" ? await askCommand(t, prompt) : t.api === "claude-code" ? await askClaudeCode(t, prompt) : await askHttp(t, prompt, heard);
    } catch (e) {
      heard.lost?.();
      if (!(e instanceof Transient) || n >= (t.api === "cmd" || t.api === "claude-code" ? 3 : TRIES)) throw e;
      const wait = Math.min(e.waitMs ?? 2000 * 2 ** (n - 1), 120_000) * (1 + Math.random() / 4);
      log(`${e.message}; trying again in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    }
  }
}

// ------------------------------------------------------------------ HTTP

export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** The user's key, so that a server's error text never shows it. */
let secret = "";
export const hide = (key: string): void => { secret = key; };
const short = (s: string) => (secret ? s.split(secret).join("[key]") : s).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
/** Once a server has answered, a refused connection is a hiccup, not a wrong address. */
let reached = false;
const timedOut = (ms: number) => new NoReply(`no whole reply within ${Math.round(ms / 60_000)} minutes (--timeout)`);

function errorText(body: string): { message: string; code: string } {
  try {
    const v = JSON.parse(body), e = (Array.isArray(v) ? v[0] : v)?.error ?? v;
    if (typeof e === "string") return { message: short(e), code: "" };
    return { message: short(String(e?.message ?? body)), code: String(e?.details?.error_code ?? e?.code ?? e?.type ?? "") };
  } catch { return { message: short(body.replace(/<[^>]*>/g, " ")), code: "" }; }
}

interface Reader {
  /** Reads one event; true when it is the last one. */
  readonly on: (data: any) => boolean | void;
  /** Has the model's whole reply arrived? Then a connection that ends badly afterwards does not matter. */
  readonly whole: () => boolean;
}
/** Sends one request and hands every server-sent event to the reader. Resolves when the stream ends. */
export function stream(t: HttpTarget, path: string, headers: Record<string, string>, body: unknown, reader: Reader): Promise<void> {
  return new Promise((ok, no) => {
    const url = new URL(t.baseUrl + path), text = JSON.stringify(body), plain = url.protocol === "http:";
    // Newer Node versions take a proxy from the usual variables; older ones ignore the option.
    const proxy = isLocal(url.hostname) ? {} : { proxyEnv: process.env };
    let over = false, timer: ReturnType<typeof setTimeout> | undefined;
    const end = (e?: Error) => { if (over) return; over = true; clearTimeout(timer); req.destroy(); e && !reader.whole() ? no(e) : ok(); };
    const fail = (e: unknown) => { if (over) return; over = true; clearTimeout(timer); req.destroy(); no(e); };
    const req = (plain ? httpRequest : httpsRequest)(url, {
      method: "POST", agent: plain ? new HttpAgent(proxy as object) : new HttpsAgent(proxy as object),
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", "Content-Length": Buffer.byteLength(text), "User-Agent": "spinbench-runner", ...headers },
    }, (res: IncomingMessage) => {
      reached = true;
      res.setEncoding("utf8");
      const status = res.statusCode ?? 0;
      let buf = "", first = "", events = 0;
      res.on("error", (e) => end(new Transient(`the connection broke: ${short(e.message)}`)));
      res.on("aborted", () => end(new Transient("the connection broke")));
      if (status !== 200) {
        res.on("data", (d: string) => { if (buf.length < 20_000) buf += d; });
        res.on("end", () => end(refused(status, buf, res.headers, t)));
        return;
      }
      const event = (block: string): void => {
        const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (!data || over) return;
        events++;
        if (data === "[DONE]") return end();
        let v: unknown;
        try { v = JSON.parse(data); } catch { throw new Transient("the server sent an unreadable event"); }
        if (reader.on(v)) end();
      };
      res.on("data", (d: string) => {
        if (first.length < 20_000) first += d;
        buf += d;
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop()!;
        try { parts.forEach(event); } catch (e) { fail(e); }
      });
      res.on("end", () => {
        try { event(buf); } catch (e) { return fail(e); }
        if (!events && /^\s*[{[]/.test(first)) {
          // One JSON value instead of a stream: an error, or a server that cannot stream.
          const { message, code } = errorText(first);
          return fail(new FatalError(/"error"/.test(first) ? `${url.host} says: ${code ? `${code}: ` : ""}${message}` : `${url.host} answered without streaming, which the runner needs`));
        }
        end();
      });
    });
    timer = setTimeout(() => end(timedOut(t.timeoutMs)), t.timeoutMs);
    req.setSocketKeepAlive(true, 30_000);
    req.on("error", (e: NodeJS.ErrnoException) => end(!reached && (e.code === "ENOTFOUND" || e.code === "ECONNREFUSED")
      ? new FatalError(`cannot reach ${url.host} (${e.code})${process.env.HTTPS_PROXY || process.env.https_proxy ? ". HTTPS_PROXY is set: check that it starts with http:// and that the proxy runs; it needs Node 24.5 or newer" : ""}`)
      : new Transient(`the connection broke: ${short(e.message || String(e.code))}`)));
    req.end(text);
  });
}

function refused(status: number, body: string, headers: IncomingMessage["headers"], t: HttpTarget): Error {
  const { message, code } = errorText(body);
  const what = `HTTP ${status}${code ? ` ${code}` : ""}: ${message || "no reason given"}`;
  if (status === 401 || status === 402 || status === 403 || status === 404 || (status >= 300 && status < 400)) return new FatalError(`${new URL(t.baseUrl).host} refused: ${what}`);
  // Out of credit or over a spending limit: waiting does not help.
  if (/insufficient_quota|spend_limit/.test(code)) return new FatalError(what);
  if (status === 408 || status === 409 || status === 429 || status >= 500) {
    const s = Number(headers["retry-after"]);
    return new Transient(what, Number.isFinite(s) && s > 0 ? s * 1000 : undefined);
  }
  return new NoReply(`${what}${status === 400 ? ". The service rejects an option or the prompt: check --model, --effort and --max-tokens" : ""}`);
}
/** An error inside a stream that began well. */
export function streamError(e: any): Error {
  const code = String(e?.code ?? e?.type ?? ""), message = `${code || "error"}: ${short(String(e?.message ?? "no reason given"))}`;
  return /insufficient_quota|spend_limit/.test(code) ? new FatalError(message) : new Transient(message);
}

/** The Gemini and LM Studio pages name only the older field for the output limit; the others prefer the newer one. */
export const limitField = (base: string) => (/(^|\.)googleapis\.com$/.test(new URL(base).hostname) || new URL(base).port === "1234" ? "max_tokens" : "max_completion_tokens");

async function askHttp(t: HttpTarget, prompt: string, heard: Heard): Promise<Reply> {
  const add = (s: string) => { text += s; heard.chars += s.length; };
  const think = (s: unknown) => { if (typeof s === "string") { heard.thinking += s; heard.chars += s.length; } };
  let text = "", stop: string | null = null, tokensIn: number | null = null, tokensOut: number | null = null, model: string | null = null, whole = false;
  const isWhole = () => whole;
  const bearer: Record<string, string> = t.key ? { Authorization: `Bearer ${t.key}` } : {};

  if (t.api === "openai") {
    await stream(t, "/responses", bearer, {
      model: t.model, input: prompt, stream: true, store: false,
      ...(t.maxTokens ? { max_output_tokens: t.maxTokens } : {}), ...(t.effort ? { reasoning: { effort: t.effort } } : {}),
    }, { whole: isWhole, on: (v) => {
      if (v.type === "response.output_text.delta") add(v.delta);
      else if (v.type === "response.reasoning_text.delta" || v.type === "response.reasoning_summary_text.delta") think(v.delta);
      else if (v.type === "response.refusal.delta") stop = "refusal";
      else if (v.type === "error") throw streamError(v.error ?? v);
      else if (v.type === "response.failed") throw streamError(v.response?.error);
      else if (v.type === "response.completed" || v.type === "response.incomplete") {
        whole = true;
        stop ??= v.type === "response.completed" ? "completed" : String(v.response?.incomplete_details?.reason ?? "incomplete");
        model = v.response?.model ?? null;
        tokensIn = num(v.response?.usage?.input_tokens);
        tokensOut = num(v.response?.usage?.output_tokens);
        return true;
      }
    } });
  } else if (t.api === "anthropic") {
    let u: Record<string, unknown> = {};
    await stream(t, "/messages", { "anthropic-version": "2023-06-01", ...(t.key ? { "x-api-key": t.key } : {}) }, {
      model: t.model, max_tokens: t.maxTokens ?? await anthropicLimit(t), stream: true, messages: [{ role: "user", content: prompt }],
      // Claude 4.6 to 4.8 think only when asked to; 4.5 takes an effort but not this kind of thinking.
      ...(t.effort ? { output_config: { effort: t.effort }, ...(/-4-5\b/.test(t.model) ? {} : { thinking: { type: "adaptive" } }) } : {}),
    }, { whole: isWhole, on: (v) => {
      const usage = (x: any) => { for (const [k, n] of Object.entries(x ?? {})) if (n !== null) u[k] = n; };
      if (v.type === "message_start") { model = v.message?.model ?? null; usage(v.message?.usage); }
      else if (v.type === "content_block_delta" && v.delta?.type === "text_delta") add(v.delta.text);
      else if (v.type === "content_block_delta" && v.delta?.type === "thinking_delta") think(v.delta.thinking);
      else if (v.type === "message_delta") { stop = v.delta?.stop_reason ?? stop; usage(v.usage); }
      else if (v.type === "message_stop") return (whole = true);
      else if (v.type === "error") throw streamError(v.error);
    } });
    tokensIn = num(u.input_tokens) === null ? null : [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].reduce<number>((a, b) => a + (num(b) ?? 0), 0);
    tokensOut = num(u.output_tokens);
  } else {
    await stream(t, "/chat/completions", bearer, {
      model: t.model, messages: [{ role: "user", content: prompt }], stream: true, stream_options: { include_usage: true },
      ...(t.maxTokens ? { [limitField(t.baseUrl)]: t.maxTokens } : {}), ...(t.effort ? { reasoning_effort: t.effort } : {}),
    }, { whole: isWhole, on: (v) => {
      if (v.error) throw streamError(v.error);
      const c = v.choices?.[0];
      if (typeof c?.delta?.content === "string") add(c.delta.content);
      // Servers use one name or the other; some send both.
      think(c?.delta?.reasoning_content || c?.delta?.reasoning);
      if (c?.delta?.refusal) stop = "refusal";
      if (c?.finish_reason) { whole = true; stop ??= String(c.finish_reason); }
      model ??= v.model ?? null;
      if (v.usage) {
        tokensIn = num(v.usage.prompt_tokens) ?? tokensIn;
        // Some servers leave the thinking out of completion_tokens but count it in the total.
        const total = num(v.usage.total_tokens), done = num(v.usage.completion_tokens);
        tokensOut = total !== null && tokensIn !== null ? Math.max(total - tokensIn, done ?? 0) : done ?? tokensOut;
      }
    } });
  }
  if (!whole) throw new Transient("the reply broke off");
  // A part of a refused reply is no answer.
  return { text: stop === "refusal" ? "" : text, stop, tokensIn, tokensOut, model };
}

/** What a Claude model writes at most in one reply, when the provider does not say. No score depends on it. */
const CLAUDE_MAX = 128_000;
/** The most output tokens the model allows, as the provider lists it. */
const limits = new Map<string, Promise<number>>();
export function anthropicLimit(t: HttpTarget): Promise<number> {
  const id = `${t.baseUrl} ${t.model}`;
  if (!limits.has(id)) {
    limits.set(id, fetch(`${t.baseUrl}/models/${encodeURIComponent(t.model)}`, { headers: { "anthropic-version": "2023-06-01", ...(t.key ? { "x-api-key": t.key } : {}) }, redirect: "error" })
      .then(async (r) => (r.ok ? num(((await r.json()) as any)?.max_tokens) : null)).catch(() => null).then((n) => n || (/-4-5\b/.test(t.model) ? 64_000 : CLAUDE_MAX)));
  }
  return limits.get(id)!;
}

// ------------------------------------------------------------------ programs

/** The programs now running, each with its folder. */
const live = new Map<ChildProcess, string>();
const WIN = process.platform === "win32";
/** Stops a program and what it started. */
function kill(p: ChildProcess): void {
  try { WIN || !p.pid ? p.kill("SIGKILL") : process.kill(-p.pid, "SIGKILL"); } catch { /* it has ended */ }
}
const clear = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left for the system */ } };
const quit = (code: number) => { for (const [p, dir] of live) { kill(p); clear(dir); } process.exit(code); };
const onScreen = process.stdout.isTTY || process.stderr.isTTY;
process.on("SIGINT", () => quit(130));
process.on("SIGTERM", () => quit(143));
// Node ends on SIGHUP even under nohup. A run whose output goes to a file goes on when the terminal closes.
process.on("SIGHUP", () => { if (onScreen) quit(129); });

/** Runs a program in an empty folder, so it finds no project files or instructions there. */
function program(file: string, args: string[] | null, input: string, timeoutMs: number, env: Record<string, string | undefined> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((ok, no) => {
    const cwd = mkdtempSync(join(tmpdir(), "spinbench-"));
    const p = spawn(file, args ?? [], { cwd, shell: args === null, detached: !WIN, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    live.set(p, cwd);
    let out = "", err = "", over = false;
    const end = (f: () => void) => { if (over) return; over = true; clearTimeout(timer); live.delete(p); kill(p); clear(cwd); f(); };
    const timer = setTimeout(() => end(() => no(timedOut(timeoutMs))), timeoutMs);
    p.stdout!.setEncoding("utf8").on("data", (d: string) => { out += d; });
    p.stderr!.setEncoding("utf8").on("data", (d: string) => { err = (err + d).slice(-4000); });
    p.stdin!.on("error", () => { /* it did not read everything; its exit says whether that matters */ });
    p.on("error", (e: NodeJS.ErrnoException) => end(() => no(new FatalError(e.code === "ENOENT" ? `${file} is not installed, or not on the PATH` : e.message))));
    // Something it left running can hold its output open: end that, so "close" comes.
    p.on("exit", () => setTimeout(() => { if (!over) kill(p); }, 1000).unref());
    p.on("close", (code) => end(() => ok({ code, out, err })));
    p.stdin!.end(input);
  });
}

async function askCommand(t: CmdTarget, prompt: string): Promise<Reply> {
  const r = await program(t.cmd, null, prompt, t.timeoutMs);
  if (r.code === 126 || r.code === 127) throw new FatalError(`the command did not start: ${short(r.err)}. It runs in an empty folder, so give full paths`);
  if (r.code !== 0) throw new Transient(`the command ended with code ${r.code}: ${short(r.err || r.out)}`);
  return { text: r.out, stop: null, tokensIn: null, tokensOut: null, model: null };
}

/** The login and nothing else: with a key or a gateway in the environment, Claude Code would use (and bill) that. */
const LOGIN_ONLY = Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].map((k) => [k, undefined]));

/** No settings file either: its "env" part could bring back a gateway or change the effort. */
const NO_SETTINGS = ["--setting-sources", ""];

/** Before the first question: is Claude Code signed in with a login? */
export async function checkLogin(log: (m: string) => void): Promise<void> {
  if (process.env.ANTHROPIC_API_KEY) log("ANTHROPIC_API_KEY is not used: claude-code runs on your Claude Code login. For the key, use --api anthropic.");
  const r = await program("claude", [...NO_SETTINGS, "auth", "status", "--json"], "", 60_000, LOGIN_ONLY);
  let v: any;
  try { v = JSON.parse(r.out); } catch { return log("Could not ask Claude Code how it is signed in; it may be an old version."); }
  if (v?.loggedIn === false) throw new FatalError("Claude Code is not signed in: run claude and sign in, or use --api anthropic with a key");
  if ((v?.authMethod && !/^(?:claude\.ai|oauth_token)$/.test(v.authMethod)) || (v?.apiProvider && v.apiProvider !== "firstParty")) throw new FatalError("Claude Code would use an API key or a cloud service from its settings, not your login: remove that, or use --api anthropic");
}

/**
 * Claude Code as a plain model, on the login it already has: every tool, MCP server, project file,
 * skill and memory off, a neutral system prompt, and no silent change to another model.
 */
async function askClaudeCode(t: ClaudeCodeTarget, prompt: string): Promise<Reply> {
  // The most for one part of the reply; Claude Code asks the model to go on after it. The 4.5 models stop at 64000.
  const most = /-4-5\b/.test(t.model) ? 64_000 : CLAUDE_MAX, cap = Math.min(t.maxTokens ?? most, most);
  const r = await program("claude", [
    ...NO_SETTINGS, "-p", "--safe-mode", "--tools", "", "--disallowedTools", "*", "--strict-mcp-config", "--disable-slash-commands", "--system-prompt", "Answer the user's question.",
    "--model", t.model, ...(t.effort ? ["--effort", t.effort] : []), "--no-session-persistence", "--output-format", "json",
  ], prompt, t.timeoutMs, {
    ...LOGIN_ONLY,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cap), CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_EFFORT_LEVEL: undefined, MAX_THINKING_TOKENS: undefined, CLAUDE_CODE_DISABLE_ARTIFACT: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1", CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1", CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  });
  // It would go on at the default effort, and the result would carry the wrong setting.
  if (/unknown --effort value/i.test(r.err)) throw new FatalError(`Claude Code does not know the effort "${t.effort}"`);
  let v: any;
  try { v = JSON.parse(r.out); if (Array.isArray(v)) v = v.filter((x: any) => x?.type === "result").pop(); } catch { /* below */ }
  if (!v || typeof v !== "object") throw new Transient(`claude ended with code ${r.code}: ${short(r.err || r.out)}`);
  const u = v.usage ?? {}, tokensOut = num(u.output_tokens);
  const base = { tokensIn: [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].reduce<number>((a, b) => a + (num(b) ?? 0), 0) || null, tokensOut, model: Object.keys(v.modelUsage ?? {}).join(", ") || null };
  const text = typeof v.result === "string" ? v.result : "";
  // After a refusal Claude Code asks the model again by itself. One reply counts, so that is a refusal.
  if (v.stop_reason === "refusal" || (v.safety_stops ?? 0) > 0) return { ...base, text: "", stop: "refusal" };
  // At the model's maximum it tells the model to go on, up to three times, and adds up the tokens. That is still the one reply,
  // unless the user set a limit and the reply reached it.
  if ((t.maxTokens && (((v.num_turns ?? 1) > 1 && t.maxTokens <= most) || (tokensOut ?? 0) > t.maxTokens)) || v.stop_reason === "max_tokens" || (v.is_error && /output token maximum/i.test(text))) return { ...base, text: "", stop: "max_tokens" };
  if (v.is_error || typeof v.result !== "string") {
    const why = short(text || String(v.subtype ?? r.err));
    throw /log ?in|usage limit|hit your|credit|api key|may not exist|not have access/i.test(why) ? new FatalError(`Claude Code: ${why}`) : new Transient(`Claude Code: ${why}`);
  }
  return { ...base, text, stop: v.stop_reason ?? null };
}
