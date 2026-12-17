import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

// Small, single-line frontmatter fields. Only inspect the first 2 KiB at startup.
export function discoverSkills(
  directory = fileURLToPath(new URL("../skills/", import.meta.url)),
) {
  const root = realpathSync(directory);
  const paths = new Map<string, string>();
  const catalog: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, "SKILL.md");
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(2048);
    let meta;
    try {
      meta = header.exec(buf.toString("utf8", 0, readSync(fd, buf)))?.[1];
    } finally {
      closeSync(fd);
    }
    const name = meta?.match(
      /^name:[ \t]*["']?([a-z0-9][a-z0-9_-]{0,63})["']?[ \t]*$/m,
    )?.[1];
    const description = meta?.match(/^description:[ \t]*(.+)$/m)?.[1].trim();
    if (!name || !description || paths.has(name)) continue;
    paths.set(name, path);
    catalog.push(`${name}: ${description}`);
  }
  return {
    catalog: catalog.join("\n"),
    names: [...paths.keys()],
    async load(name: string) {
      const path = paths.get(name);
      if (!path || (await realpath(path)) !== path) return;
      return (await readFile(path, "utf8")).replace(header, "").trim();
    },
  };
}
export const localSkills = discoverSkills();
