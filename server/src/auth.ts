import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { parseEnv } from "node:util";
import { AccessProblem, openai, type Generate } from "../../core/src/model.ts";
import { event, timed } from "../../core/src/telemetry.ts";

const endpoint = "https://auth.openai.com/api/accounts/oauth/token";
const credentials = (env: NodeJS.ProcessEnv) => ({
  access: env.ACCESS_TOKEN?.trim() ?? "",
  refresh: env.REFRESH_TOKEN?.trim() ?? "",
  client: env.CLIENT_ID?.trim() ?? "",
});
type Keys = ReturnType<typeof credentials>;
const equal = (a: Keys, b: Keys) =>
  a.access === b.access && a.refresh === b.refresh && a.client === b.client;
const configure =
  "Set a valid ACCESS_TOKEN or configure CLIENT_ID and REFRESH_TOKEN in the Workflows .env.";
const authorize =
  "OpenAI authorization failed. Sign in again and update the Workflows .env.";
const storage =
  "Cannot safely update Workflows credentials. Check the root .env permissions and token entries.";
const temporary =
  "OpenAI renewal temporarily unavailable. Retrying automatically.";

function expiry(token: string) {
  try {
    const { exp } = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString(),
    );
    if (typeof exp === "number") return exp * 1000;
  } catch {} // Access-only configurations can use opaque keys.
  return Infinity;
}
function read(file: string) {
  if (!lstatSync(file).isFile()) throw Error(storage);
  return readFileSync(file, "utf8");
}
// Only edit unambiguous, single-line assignments. Keep comments, CRLF and unrelated edits.
function replace(source: string, key: string, value: string) {
  if (!/^[a-zA-Z0-9._~+/=-]+$/.test(value)) throw Error(storage);
  const pattern = new RegExp(
    "^([ \\t]*(?:export[ \\t]+)?" +
      key +
      "[ \\t]*=[ \\t]*)(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'|[^#\\s\"']*)([ \\t]*(?:#[^\\r\\n]*)?)$",
    "gm",
  );
  const count = source.match(pattern)?.length ?? 0;
  if (!count && parseEnv(source)[key] === undefined)
    return source + "\n" + key + "=" + value + "\n";
  if (count !== 1) throw Error(storage);
  return source.replace(
    pattern,
    (_, prefix, suffix) => prefix + value + suffix,
  );
}
function updated(source: string, keys: Keys) {
  const text = replace(
    replace(source, "ACCESS_TOKEN", keys.access),
    "REFRESH_TOKEN",
    keys.refresh,
  );
  if (!equal(credentials(parseEnv(text)), keys)) throw Error(storage);
  return text;
}

export class Authorization {
  private keys: Keys;
  private readonly managed: boolean;
  private rejected = false;
  private expires: number;
  private next = 0;
  private delay = 15000;
  private problem = "";
  private pending?: Promise<void>;
  private unsaved?: { keys: Keys; expires: number };
  constructor(
    private file: string,
    private env: NodeJS.ProcessEnv = process.env,
    private transport: typeof fetch = fetch,
    private now = Date.now,
  ) {
    this.keys = credentials(env);
    this.expires = expiry(this.keys.access);
    // A shell override must never rotate a different .env account.
    try {
      this.managed = equal(this.keys, credentials(parseEnv(read(file))));
    } catch {
      this.managed = false;
    }
  }
  ready = () =>
    !!this.keys.access && !this.rejected && this.expires > this.now() + 5000;
  issue = () =>
    this.pending ? "Renewing OpenAI access." : this.problem || configure;
  private adopt(keys: Keys) {
    this.unsaved = undefined;
    this.keys = keys;
    this.expires = expiry(keys.access);
    this.env.ACCESS_TOKEN = keys.access;
    this.env.REFRESH_TOKEN = keys.refresh;
    this.env.CLIENT_ID = keys.client;
    this.next = 0;
    this.delay = 15000;
    this.rejected = false;
    this.problem = "";
  }
  prepare = (): Promise<void> => {
    if (this.pending) return this.pending;
    if (this.managed) {
      try {
        const current = credentials(parseEnv(read(this.file)));
        if (!equal(current, this.keys)) this.adopt(current);
      } catch {
        this.problem = storage;
        return Promise.resolve();
      }
    }
    if (this.ready() && this.expires > this.now() + 120000)
      return Promise.resolve();
    if (!this.managed || !this.keys.client || !this.keys.refresh) {
      this.problem = !this.managed && this.keys.refresh ? storage : configure;
      return Promise.resolve();
    }
    if (this.now() < this.next) return Promise.resolve();
    this.pending = timed("workflows.auth.refresh", {}, () =>
      this.refresh(),
    ).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  };
  async settled() {
    await this.pending;
  }
  private async exchange(old: Keys) {
    const started = this.now();
    let status: number | undefined;
    try {
      const response = await this.transport(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: old.client,
          refresh_token: old.refresh,
          resource: "https://api.openai.com/v1",
        }),
      });
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        if (status === 408 || status === 429 || status >= 500) return;
        throw new AccessProblem(authorize);
      }
      const data = await response.json();
      const keys = {
        ...old,
        access: data.access_token,
        refresh: data.refresh_token ?? old.refresh,
      };
      if (
        typeof keys.access !== "string" ||
        !keys.access ||
        typeof keys.refresh !== "string" ||
        !keys.refresh
      )
        return;
      const ttl =
        Number.isFinite(data.expires_in) && data.expires_in > 0
          ? started + data.expires_in * 1000
          : Infinity;
      return { keys, expires: Math.min(expiry(keys.access), ttl) };
    } catch (error) {
      if (error instanceof AccessProblem) throw error;
      // Network and body-read failures are transient. Never forward OAuth errors.
      return;
    } finally {
      event(
        "homelab.http.client.request",
        "OpenAI authorization exchange",
        {
          method: "POST",
          url: endpoint,
          status,
          elapsedMs: this.now() - started,
          omitted: "Credential exchange. Headers and bodies excluded.",
        },
        { "http.response.status_code": status },
      );
    }
  }
  private async refresh() {
    const old = this.keys;
    try {
      // Reject an ambiguous or unwritable configuration before consuming a grant.
      accessSync(this.file, constants.W_OK);
      accessSync(dirname(this.file), constants.W_OK);
      updated(read(this.file), { ...old, access: "preflight" });
      // A failed save must retry the write, not consume the rotated grant again.
      this.unsaved ??= await this.exchange(old);
      if (!this.unsaved) throw new AccessProblem(temporary);
      const { keys, expires } = this.unsaved;
      const source = read(this.file);
      const current = credentials(parseEnv(source));
      if (!equal(current, old)) {
        this.adopt(current);
        return;
      }
      const tmp = this.file + ".auth-" + randomUUID() + ".tmp";
      try {
        writeFileSync(tmp, updated(source, keys), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        if (read(this.file) !== source) throw Error(storage);
        renameSync(tmp, this.file);
      } finally {
        rmSync(tmp, { force: true });
      }
      const refused = this.rejected && keys.access === old.access;
      this.adopt(keys);
      this.expires = expires;
      if (refused || expires <= this.now() + 5000) {
        this.rejected = true;
        throw new AccessProblem(authorize);
      }
      this.next = this.now() + Math.min(30000, (this.expires - this.now()) / 2);
      event("workflows.auth.renewed", "Workflows access renewed", {
        rotated: old.refresh !== keys.refresh,
      });
    } catch (error) {
      this.problem = error instanceof AccessProblem ? error.message : storage;
      this.next =
        this.problem === authorize ? Infinity : this.now() + this.delay;
      this.delay = Math.min(300000, this.delay * 2);
      event("workflows.auth.blocked", "Workflows renewal failed", {
        reason: this.problem,
        retryAt: Number.isFinite(this.next) ? this.next : null,
      });
    }
  }
  // Stop just this waiter. The shared grant must finish saving any rotation.
  private async beforeRequest(signal: AbortSignal) {
    const interrupted = new AccessProblem(
      "Authorization interrupted before dispatch.",
    );
    if (signal.aborted) throw interrupted;
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(interrupted);
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([this.prepare(), stopped]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (signal.aborted) throw interrupted;
    if (!this.ready()) throw new AccessProblem(this.issue());
  }
  generate: Generate = async (request) => {
    for (let attempt = 0; ; attempt++) {
      await this.beforeRequest(request.signal);
      const access = this.keys.access;
      let status: number | undefined;
      const run = openai(
        () => access,
        async (url, init) => {
          const res = await this.transport(url, init);
          status = res.status;
          return res;
        },
      );
      try {
        return await run(request);
      } catch (error) {
        // Retry only an HTTP 401 before the SDK could start an output stream.
        if (status === 403)
          throw new AccessProblem(
            "OpenAI denied model access. Check project and model permissions, then send a follow-up.",
            true,
          );
        if (status !== 401) throw error;
        if (attempt)
          throw new AccessProblem(
            authorize + " Send a follow-up to resume.",
            true,
          );
        if (this.keys.access === access) {
          this.rejected = true;
          if (!this.problem) this.next = 0;
        }
        event(
          "workflows.auth.refused",
          "OpenAI refused access before streaming",
          { status },
        );
      }
    }
  };
}
