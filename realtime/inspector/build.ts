// Rebuild the portable page with Node 22.22+ after editing the source.
import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const here = import.meta.dirname;
const bundle = await build({
  absWorkingDir: here,
  entryPoints: ["app.ts", "style.css"],
  outdir: "out",
  write: false,
  bundle: true,
  minify: true,
  target: "es2022",
});
const asset = (extension: string) =>
  bundle.outputFiles.find((f) => f.path.endsWith(extension))!.text;
const template = await readFile(here + "/shell.html", "utf8");
await writeFile(
  here + "/../inspector.html",
  template
    .replace("/* styles */", () => asset(".css"))
    .replace("/* script */", () =>
      asset(".js").replaceAll("</script", "<\\/script"),
    ),
);
