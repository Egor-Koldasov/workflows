// Synthetic UI smoke test. Never connect to the owner's browser or database.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
const server = createServer(async (req, res) => {
  const path = req.url === "/" ? "/index.html" : req.url!;
  const mime = path.endsWith(".js")
    ? "text/javascript"
    : path.endsWith(".css")
      ? "text/css"
      : path.endsWith(".woff2")
        ? "font/woff2"
        : path.endsWith(".svg")
          ? "image/svg+xml"
          : "text/html";
  if (
    !/^\/(app.js|index.html|style.css|icon.svg|fonts\/[\w-]+.woff2)$/.test(path)
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader("content-type", mime);
  res.end(await readFile(resolve("dist/public" + path)));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw Error();
const url = "http://127.0.0.1:" + address.port;
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH ??
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
try {
  for (const width of [1366, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 800 },
    });
    page.setDefaultTimeout(5500);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const settings = {
      model: "gpt-6.3-astra",
      linear: false,
      enabled: false,
      accessProblem:
        "Workflows OpenAI access expired. Refresh the Workflows sign-in to resume queued messages.",
    };
    const state: any = { turns: [], alerts: [], integration: "Off", settings };
    let offline = false;
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (!req.url().startsWith(url + "/")) return route.abort();
      if (!req.url().startsWith(url + "/api/")) return route.continue();
      if (offline) return route.abort();
      if (req.url().endsWith("settings")) {
        const data = req.postDataJSON();
        assert.deepEqual(data, {
          model: "gpt-6.3-astra",
          linear: "synthetic",
          enabled: true,
        });
        Object.assign(settings, {
          linear: true,
          enabled: true,
          accessProblem: undefined,
        });
        state.integration = "Subscribed · waiting for events";
      }
      if (req.url().endsWith("chat")) {
        const data = req.postDataJSON();
        state.turns.push({
          _id: data.id,
          source: "user",
          text: data.text,
          at: Date.now(),
          seq: 1,
          state: "done",
          answer:
            "I’ll flag direct mentions and urgent issues. Other updates will stay in Activity.",
        });
      }
      if (req.url().endsWith("ack")) state.alerts = [];
      return route.fulfill({ json: state });
    });
    await page.goto(url);
    const shot = async (name: string) => {
      await page.evaluate(() => document.fonts.ready);
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await page.screenshot({
        path: resolve(tmpdir(), "assistant-" + width + "-" + name + ".png"),
      });
    };
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await page.getByText(/Workflows OpenAI access expired/).waitFor();
    await shot("start");
    await button("Settings").click();
    await page.keyboard.press("Escape");
    await button("Settings").click();
    assert.equal(
      await page.locator('[name="openai"], [name="remove-openai"]').count(),
      0,
    );
    assert.equal(
      await page.locator('[name="model"]').inputValue(),
      "gpt-6.3-astra",
    );
    await page.locator('[name="linear"]').fill("synthetic");
    await page.getByRole("switch").click();
    await shot("settings");
    await button("Save changes").click();
    await page.getByRole("alert").waitFor({ state: "hidden" });
    await page.getByText("What should I watch for?").waitFor();
    await page
      .getByLabel("Message", { exact: true })
      .fill("Please flag direct mentions and urgent issues in Linear.");
    await page.keyboard.press("Enter");
    await page.getByText(/I’ll flag/).waitFor();
    const attention = {
      text: "You’ve been asked to review the launch checklist before Friday.",
      at: Date.now(),
    };
    state.turns.push({
      _id: "n",
      seq: 2,
      source: "linear",
      at: Date.now(),
      state: "done",
      text: "issueMention\nAlex\nOPS-42 Release checklist",
      tools: ["request_attention"],
      attention,
      answer:
        "**OPS-42 · Release checklist**\n\nAlex mentioned you in a comment. The team needs your review before Friday.\n\n[Open in Linear](https://linear.app/)",
    });
    state.alerts = [{ _id: "n", attention }];
    await button("Got it").waitFor();
    assert.equal(await page.title(), "(1) Assistant");
    await shot("chat");
    await button("Got it").click();
    await button("Got it").waitFor({ state: "hidden" });
    await button("Activity").click();
    await page.getByText("request_attention").waitFor();
    state.turns[1].text = "a".repeat(3000);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(180);
    assert.equal(
      await page.evaluate(
        () => document.querySelector("main")!.scrollWidth <= innerWidth,
      ),
      true,
    );
    offline = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText(/Connection lost/).waitFor();
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByText(/Connection lost/).waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Verified", width, "px", tmpdir());
  }
} finally {
  await browser.close();
  server.close();
}
