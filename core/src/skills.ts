import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const meta = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  description: z.string().trim().min(1).max(512),
});
export function discover(root: string) {
  const skills = new Map<string, { description: string; load: () => string }>();
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, "SKILL.md");
    const read = () => {
      if (
        !lstatSync(join(root, entry.name)).isDirectory() ||
        !lstatSync(file).isFile()
      )
        throw Error("Invalid skill path");
      const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(
        readFileSync(file, "utf8"),
      );
      if (!parts) throw Error("Skill frontmatter missing");
      const data = meta.parse(parse(parts[1]));
      if (data.name !== entry.name)
        throw Error("Skill name must match directory");
      return { ...data, body: parts[2] };
    };
    const { name, description } = read();
    skills.set(name, { description, load: () => read().body });
  }
  return skills;
}
