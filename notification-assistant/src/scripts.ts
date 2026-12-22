import { parse } from "acorn";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Db } from "mongodb";
import type { Settings } from "./settings.js";
import { inbox, describe } from "./linear.js";

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const definition = z.object({
  name,
  code: z.string().trim().min(1).max(8000),
  kind: z.enum(["scheduled", "continuous"]),
  seconds: z.number().int().min(60).max(86400),
});
type Script = z.infer<typeof definition> & {
  _id: string;
  container: string;
  paused: boolean;
  once: boolean;
  due: number;
  failures: number;
  checkpoint?: string;
  lastError?: string;
};
type Emit = (
  id: string,
  source: "script" | "failure",
  text: string,
) => Promise<void>;
const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("emit"), text: z.string().min(1).max(2000) }),
  z.object({ op: z.literal("save"), text: z.string().max(4096) }),
  z.object({
    op: z.literal("request"),
    connection: z.literal("linear"),
    resource: z.literal("inbox"),
  }),
  z.object({ op: z.literal("error"), text: z.string().max(500) }),
]);
// Only this fixed bootstrap and the guest module run inside the networkless sandbox.
const bootstrap = `
import {createInterface} from 'node:readline'
const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]()
async function read(){return JSON.parse((await lines.next()).value)}
const {code,checkpoint}=await read()
let queue=Promise.resolve()
function send(msg){
 queue=queue.then(async()=>{
 process.stdout.write(JSON.stringify(msg)+'\\n')
 const r=await read()
 if(!r.ok)throw Error('Broker refused request')
 return r.value
 })
 return queue
}
try{
 const {default:run}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
 await run({checkpoint, emit:text=>send({op:'emit',text}),save:text=>send({op:'save',text}),request:(connection,resource)=>send({op:'request',connection,resource}),sleep:ms=>new Promise(r=>setTimeout(r,ms))})
 await queue
 process.exit(0)
}catch(e){process.stdout.write(JSON.stringify({op:'error',text:String(e).slice(0,500)})+'\\n',()=>process.exit(1))}
`;
const instructions = `Local isolated Node 22 ES module, export default async function({checkpoint,save,emit,request,sleep}) { ... }. No network, packages, keys, host files or database. Await emit(string up to 2000) zero or many times. Await save(private string up to 4096) to replace checkpoint for next run. Await request("linear","inbox") for recent personal notifications (array of strings) only when enabled. No console output. Max 30 operations/minute, 5 emits and 4 requests/minute. Scheduled runs must return within 45s. Continuous workers loop with await sleep(milliseconds) and are recycled hourly. Use seconds for schedule interval or minimum restart delay. Reported errors may be fixed by editing this script. Edits replace the whole definition.`;
const docker = promisify(execFile);
export class Scripts {
  private scripts;
  private running = new Map<string, AbortController>();
  private busy = false;
  private closed = false;
  private lock = Promise.resolve();
  private image = process.env.ASSISTANT_SANDBOX_IMAGE ?? "";
  readonly enabled = process.env.ASSISTANT_CODE_MODE === "1";
  constructor(
    db: Db,
    private settings: Settings,
    private emit: Emit,
  ) {
    this.scripts = db.collection<Script>("scripts");
  }
  private exclusive<T>(fn: () => Promise<T>) {
    const work = this.lock.then(fn);
    this.lock = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  tools(source: string, text: string): ToolSet {
    if (!this.enabled) return {};
    const settings = this.settings;
    const tools: ToolSet = {
      list_connections: tool({
        description:
          "List available read-only broker connections. No credentials.",
        inputSchema: z.object({}),
        execute: async () => (settings.value.enabled ? ["linear/inbox"] : []),
      }),
      script_info: tool({
        description:
          "List scripts or inspect one by name. Checkpoints are private.",
        inputSchema: z.object({ name: name.nullable() }),
        execute: async (input) => {
          const rows = await this.scripts
            .find(input.name ? { _id: input.name } : {})
            .limit(30)
            .toArray();
          return rows.map((s) => ({
            name: s.name,
            kind: s.kind,
            seconds: s.seconds,
            paused: s.paused,
            running: this.running.has(s.name),
            lastError: s.lastError ?? null,
            code: input.name ? s.code : null,
          }));
        },
      }),
    };
    if (source === "user" || source === "failure") {
      const repair = source === "failure";
      const target = repair
        ? z.object({ name }).safeParse(parseJSON(text)).data?.name
        : undefined;
      tools.script_write = tool({
        description: instructions,
        inputSchema: definition.extend({ action: z.enum(["create", "edit"]) }),
        execute: async ({ action, ...data }) =>
          this.exclusive(async () => {
            const old = await this.scripts.findOne({ _id: data.name });
            if (
              repair &&
              (target !== data.name ||
                !old?.failures ||
                old.paused ||
                action !== "edit")
            )
              return "Only an active failed script can be repaired";
            if (action === "create" && old) return "Name taken";
            if (action === "edit" && !old) return "Unknown script";
            if (!old && (await this.scripts.countDocuments()) >= 30)
              return "Script limit reached";
            try {
              const ast = parse(data.code, {
                sourceType: "module",
                ecmaVersion: 2024,
              });
              if (!ast.body.some((n) => n.type === "ExportDefaultDeclaration"))
                return "Missing default export. " + instructions;
            } catch (e) {
              return e instanceof SyntaxError
                ? "Syntax error: " +
                    this.settings.clean(e.message).slice(0, 200)
                : "Invalid module";
            }
            await this.cancel(data.name);
            const next = {
              ...data,
              container: old?.container ?? "notification-" + randomUUID(),
              due: Date.now(),
              failures: repair ? old!.failures : 0,
              paused: old?.paused ?? false,
              once: false,
            };
            await this.scripts.updateOne(
              { _id: data.name },
              { $set: next, $unset: { lastError: "" } },
              { upsert: true },
            );
            return "Saved";
          }),
      });
    }
    if (source === "user")
      tools.script_control = tool({
        description:
          "Pause, resume, delete, or run a script once without changing its schedule mode.",
        inputSchema: z.object({
          name,
          action: z.enum(["pause", "resume", "delete", "once"]),
        }),
        execute: async ({ name, action }) =>
          this.exclusive(async () => {
            const s = await this.scripts.findOne({ _id: name });
            if (!s) return "Unknown script";
            if (action === "once" && (s.once || this.running.has(name)))
              return "Already scheduled or running";
            if (action === "delete" || action === "pause")
              await this.cancel(name);
            if (action === "delete")
              await this.scripts.deleteOne({ _id: name });
            else
              await this.scripts.updateOne(
                { _id: name },
                {
                  $set: {
                    paused: action === "once" ? s.paused : action === "pause",
                    once: action === "once",
                    due: Date.now(),
                    failures: 0,
                  },
                },
              );
            return "Updated";
          }),
      });
    return tools;
  }
  private async cancel(name: string) {
    const task = this.running.get(name);
    if (!task) return;
    task.abort();
    while (this.running.get(name) === task)
      await new Promise((r) => setTimeout(r, 30));
  }
  async tick() {
    if (!this.enabled || this.busy || this.closed) return;
    this.busy = true;
    try {
      await this.exclusive(async () => {
        const due = await this.scripts
          .find({
            $or: [{ once: true }, { paused: false, due: { $lte: Date.now() } }],
          })
          .toArray();
        for (const s of due) {
          if (this.closed || this.running.size >= 4) break;
          if (this.running.has(s.name)) continue;
          const ctl = new AbortController();
          this.running.set(s.name, ctl);
          void this.run(s, ctl.signal)
            .catch(() => console.error("Worker state unavailable"))
            .finally(() => this.running.delete(s.name));
        }
      });
    } finally {
      this.busy = false;
    }
  }
  async stop() {
    this.closed = true;
    await Promise.all([...this.running.keys()].map((n) => this.cancel(n)));
  }
  private async run(s: Script, signal: AbortSignal) {
    let error = "";
    try {
      await this.execute(s, signal);
    } catch (e) {
      error =
        e instanceof GuestError
          ? this.settings.clean(e.message).slice(0, 500)
          : "Sandbox unavailable. Check Docker, runsc and pinned image.";
    }
    if (signal.aborted) return;
    const failures = error ? s.failures + 1 : 0;
    const due =
      Date.now() +
      1000 *
        Math.max(s.seconds, error ? Math.min(3600, 60 * 2 ** failures) : 0);
    await this.scripts.updateOne(
      { _id: s.name },
      {
        $set: {
          due,
          once: false,
          failures,
          lastError: error,
          paused: s.paused || failures >= 5,
        },
      },
    );
    if (error && (failures <= 2 || failures === 5))
      await this.emit(
        "failure:" + randomUUID(),
        "failure",
        JSON.stringify({
          name: s.name,
          error,
          failures,
          paused: s.paused || failures >= 5,
        }),
      );
  }
  private async execute(s: Script, signal: AbortSignal) {
    if (!/^node@sha256:[0-9a-f]{64}$/.test(this.image)) throw Error("No image");
    // Unique generated name, reused on restart. Docker refuses duplicate instances.
    const remove = () =>
      docker("docker", ["rm", "-f", s.container], { timeout: 6000 }).catch(
        () => {},
      );
    await remove();
    if (signal.aborted) return;
    const child = spawn(
      "docker",
      [
        "run",
        "--name",
        s.container,
        "--pull=never",
        "--rm",
        "-i",
        "--runtime=runsc",
        "--network=none",
        "--read-only",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=32",
        "--memory=128m",
        "--memory-swap=128m",
        "--cpus=0.3",
        "--log-driver=none",
        "--entrypoint=node",
        this.image,
        "--max-old-space-size=48",
        "--input-type=module",
        "-e",
        bootstrap,
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const exit = new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      child.on("close", resolve);
    });
    const terminate = () => {
      child.kill("SIGKILL");
      child.stdout.destroy();
    };
    signal.addEventListener("abort", terminate, { once: true });
    const started = Date.now();
    const timer = setTimeout(
      terminate,
      s.kind === "scheduled" || s.once ? 45000 : 3600000,
    );
    child.stdin.on("error", () => {});
    child.stdin.write(
      JSON.stringify({ code: s.code, checkpoint: s.checkpoint ?? null }) + "\n",
    );
    let buf = "",
      start = Date.now(),
      count = 0,
      emits = 0,
      requests = 0;
    try {
      child.stdout.setEncoding("utf8");
      for await (const chunk of child.stdout) {
        buf += chunk;
        if (buf.length > 16000) throw new GuestError("Output limit exceeded");
        while (buf.includes("\n")) {
          if (signal.aborted) return;
          if (Date.now() - start >= 60000) {
            count = emits = requests = 0;
            start = Date.now();
          }
          if (++count > 30) throw new GuestError("Operation limit exceeded");
          const line = buf.slice(0, buf.indexOf("\n"));
          buf = buf.slice(line.length + 1);
          const parsed = command.safeParse(parseJSON(line));
          if (!parsed.success) throw new GuestError("Invalid broker message");
          const m = parsed.data;
          let value: unknown = null;
          if (m.op === "error") throw new GuestError(m.text || "Script error");
          if (m.op === "emit") {
            if (++emits > 5) throw new GuestError("Event limit exceeded");
            await this.emit(
              "script:" + randomUUID(),
              "script",
              JSON.stringify({ name: s.name, text: m.text }),
            );
          }
          if (m.op === "save")
            await this.scripts.updateOne(
              { _id: s.name },
              { $set: { checkpoint: m.text } },
            );
          if (m.op === "request") {
            const { linear, enabled } = this.settings.value;
            if (!enabled || ++requests > 4)
              throw new GuestError("Connection unavailable or rate limited");
            try {
              value = (await inbox(linear, Date.now() - 86400000))
                .map(describe)
                .slice(0, 10);
            } catch {
              throw new GuestError("Linear inbox request failed");
            }
          }
          child.stdin.write(JSON.stringify({ ok: true, value }) + "\n");
        }
      }
      const result = await exit;
      if (result === 125 || (result === null && !child.pid))
        throw Error("Sandbox unavailable");
      if (s.kind === "continuous" && !s.once && Date.now() - started >= 3599000)
        return;
      if (result !== 0)
        throw new GuestError("Worker timed out or exited unexpectedly");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", terminate);
      terminate();
      await remove();
    }
  }
}
function parseJSON(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
class GuestError extends Error {}
