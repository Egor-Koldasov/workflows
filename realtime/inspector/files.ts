import { Timeline } from "./model.ts";

// Read only appended bytes. Re-read an incomplete final line, even if a UTF-8
// character was split between polls. Check the preceding bytes for replacement.
export class Reader {
  timeline = new Timeline();
  private offset = 0;
  private size = -1;
  private modified = -1;
  private boundary = "";
  partial = false;
  async read(file: File, follow: boolean, force = false) {
    if (
      !force &&
      this.size === file.size &&
      this.modified === file.lastModified
    )
      return false;
    const boundary = await file
      .slice(Math.max(0, this.offset - 256), this.offset)
      .text();
    const reset = force || file.size <= this.size || boundary !== this.boundary;
    const start = reset ? 0 : this.offset;
    const bytes = new Uint8Array(await file.slice(start).arrayBuffer());
    const end = follow ? bytes.lastIndexOf(10) + 1 : bytes.length;
    const offset = start + end;
    const tail = await file.slice(Math.max(0, offset - 256), offset).text();
    if (reset) this.timeline = new Timeline();
    const lines = new TextDecoder().decode(bytes.subarray(0, end)).split("\n");
    if (!lines.at(-1)) lines.pop();
    for (const line of lines) this.timeline.append(line);
    this.offset = offset;
    this.boundary = tail;
    this.partial = offset < file.size;
    this.modified = file.lastModified;
    this.size = file.size;
    return true;
  }
}

// In server mode only the local inspector chooses a file. The cursor is opaque.
// Keep the same byte-oriented reader for snapshots, partial lines and appends.
export class AutomaticTrace {
  reader = new Reader();
  file?: File;
  private cursor = "";
  async poll(force = false) {
    const response = await fetch("/trace", {
      headers: {
        "X-Voice-Inspector": "1",
        "X-Trace-Cursor": force ? "" : this.cursor,
      },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      mode: "same-origin",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("Read failed");
    const cursor = response.headers.get("X-Trace-Cursor");
    if (response.status === 204) {
      if (cursor || !this.file) return false;
      this.file = undefined;
      this.cursor = "";
      this.reader = new Reader();
      return true;
    }
    const name = response.headers.get("X-Trace-Name");
    const start = Number(response.headers.get("X-Trace-Start"));
    if (!name || !cursor || (start !== 0 && start !== this.file?.size))
      throw Error("Invalid trace cursor");
    const blob = await response.blob();
    const file = new File(
      start && this.file ? [this.file, blob] : [blob],
      name,
    );
    const next = start ? this.reader : new Reader();
    await next.read(file, true);
    this.reader = next;
    this.file = file;
    this.cursor = cursor;
    return true;
  }
}
