import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { traceDirectory } from "./trace.ts";

const host = "127.0.0.1";
const defaultPort = 4377;
const url = `http://${host}:${defaultPort}/`;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// No client-supplied path is ever opened. Check the directory again after
// opening the file, then read only from that descriptor.
async function latest(directory: string) {
  const before = await lstat(directory);
  if (!before.isDirectory()) throw Error("Unsafe trace directory");
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(
      (entry) => entry.isFile() && /^\d{4}-\d\d-\d\d\.jsonl$/.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of files) {
    const file = await open(join(directory, name), flags);
    try {
      const stat = await file.stat();
      const after = await lstat(directory);
      if (
        !after.isDirectory() ||
        after.ino !== before.ino ||
        after.dev !== before.dev
      )
        throw Error("Trace directory changed");
      if (
        stat.isFile() &&
        stat.nlink === 1 &&
        stat.size > 0 &&
        (!process.getuid || stat.uid === process.getuid())
      )
        return { file, name, stat };
    } catch (error) {
      await file.close();
      throw error;
    }
    await file.close();
  }
}

async function sendTrace(
  directory: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const trace = await latest(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (!trace) {
    res.writeHead(204).end();
    return;
  }
  const { file, name, stat } = trace;
  try {
    const id = `${name}-${stat.dev}-${stat.ino}-${stat.birthtimeMs}`;
    const [source, bytes, modified] = String(
      req.headers["x-trace-cursor"] ?? "",
    ).split(":");
    const size = Number(bytes);
    const from =
      source === id &&
      Number.isSafeInteger(size) &&
      size >= 0 &&
      (size < stat.size ||
        (size === stat.size && Number(modified) === stat.mtimeMs))
        ? size
        : 0;
    res.setHeader("X-Trace-Name", name);
    res.setHeader("X-Trace-Cursor", `${id}:${stat.size}:${stat.mtimeMs}`);
    res.setHeader("X-Trace-Start", from);
    if (from === stat.size) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson",
      "Content-Length": stat.size - from,
    });
    await pipeline(
      file.createReadStream({
        start: from,
        end: stat.size - 1,
        autoClose: false,
      }),
      res,
    );
  } finally {
    await file.close();
  }
}

export async function listenInspector(
  port = defaultPort,
  directory = traceDirectory,
) {
  directory = resolve(directory);
  const source = await open(
    new URL("../inspector.html", import.meta.url),
    flags,
  );
  let html: string;
  try {
    if (!(await source.stat()).isFile()) throw Error("Missing page");
    html = (await source.readFile("utf8")).replace(
      "connect-src 'none'",
      "connect-src 'self'",
    );
  } finally {
    await source.close();
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw Error("Missing inspector script");
  const hash = createHash("sha256").update(script).digest("base64");
  const server = createServer((req, res) => {
    const authority = host + ":" + req.socket.localPort;
    const { origin, host: requested, "sec-fetch-site": site } = req.headers;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
    if (
      requested !== authority ||
      (origin !== undefined && origin !== "http://" + authority) ||
      (site !== undefined &&
        site !== "same-origin" &&
        site !== "none" &&
        !(req.url === "/" && req.headers["sec-fetch-mode"] === "navigate"))
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.url === "/") {
      res
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(html);
      return;
    }
    if (req.url === "/health") {
      res.writeHead(204, { "X-Workflows-Inspector": "1" }).end();
      return;
    }
    if (req.url !== "/trace") {
      res.writeHead(404).end();
      return;
    }
    // Cross-origin JavaScript cannot supply this header without a preflight.
    if (req.headers["x-voice-inspector"] !== "1") {
      res.writeHead(403).end();
      return;
    }
    void sendTrace(directory, req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(503).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => console.error("Voice Inspector server error."));
  return server;
}

export async function startInspector(voice = false) {
  try {
    const server = await listenInspector();
    if (voice) server.unref();
    console.error("Voice Inspector · " + url);
    return server;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      const response = await fetch(url + "health", {
        redirect: "error",
        signal: AbortSignal.timeout(800),
      }).catch(() => undefined);
      if (
        response?.status === 204 &&
        response.headers.get("x-workflows-inspector") === "1"
      ) {
        console.error("Voice Inspector already running · " + url);
        return;
      }
    }
    console.error(
      "Voice Inspector unavailable. Check the local port and inspector.html.",
    );
    if (!voice) process.exitCode = 1;
  }
}
