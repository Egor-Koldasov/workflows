import { build } from "esbuild";
import { cp } from "node:fs/promises";
await build({
  entryPoints: ["web/app.tsx"],
  bundle: true,
  minify: true,
  jsx: "automatic",
  outfile: "dist/public/app.js",
  define: { "process.env.NODE_ENV": '"production"' },
});
for (const path of ["index.html", "style.css", "fonts", "icon.svg"])
  await cp("web/" + path, "dist/public/" + path, { recursive: true });
