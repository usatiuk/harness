import { chooseDropdown } from "../dropdown.ts";
import { test, expect, type Page } from "@playwright/test";
import { build } from "vite";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { ConversationId, ItemId, TurnId } from "@harness/protocol";

let server: Server;
let url: string;
test.beforeAll(async () => {
  const result = await build({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "error",
    build: {
      write: false,
      rollupOptions: { input: fileURLToPath(new URL("fixture.ts", import.meta.url)) },
    },
  });
  if (Array.isArray(result) || !("output" in result))
    throw new Error("Unexpected fixture build output");
  const assets = new Map(
    result.output.map((asset) => [
      "/" + asset.fileName,
      asset.type === "chunk" ? asset.code : asset.source,
    ]),
  );
  const entry = result.output.find((asset) => asset.type === "chunk" && asset.isEntry);
  if (!entry) throw new Error("Fixture entry is missing");
  const css = result.output
    .filter((asset) => asset.fileName.endsWith(".css"))
    .map((asset) => `<link rel="stylesheet" href="/${asset.fileName}">`)
    .join("");
  server = createServer((request, response) => {
    const path = request.url?.split("?")[0] ?? "/";
    if (path === "/") {
      response.setHeader("Content-Type", "text/html");
      response.end(
        `<html><head><meta charset="utf-8">${css}</head><body><div id="root"></div><script type="module" src="/${entry.fileName}"></script></body></html>`,
      );
    } else {
      response.setHeader("Content-Type", path.endsWith(".css") ? "text/css" : "text/javascript");
      response.end(assets.get(path));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not listen");
  url = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});
test.beforeEach(async ({ page }) => {
  await page.goto(url);
  await expect.poll(() => page.evaluate(() => window.canvasFixture.ready)).toBe(true);
  await expect(page.locator(".cell.assistant")).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".conversation-scroll")
        .evaluate((element) => element.scrollHeight > 2 * element.clientHeight),
    )
    .toBe(true);
  await expect.poll(() => gap(page)).toBeLessThan(12);
});
const gap = (page: Page) =>
  page
    .locator(".conversation-scroll")
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);

test("opening runtime facts are inspectable as context, not chat or system instructions", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => {
    const item = (seq: number, text: string) => ({
      id: String(seq) as ItemId,
      parent: seq === 1 ? null : (String(seq - 1) as ItemId),
      seq,
      createdAt: seq,
      conversationId: "fixture" as ConversationId,
      turnId: "turn" as TurnId,
      content: [{ type: "text" as const, text }],
    });
    window.composerFixture.loadTranscript([
      { ...item(1, "Fixture system instructions"), type: "message", role: "system" },
      { ...item(2, "What time is it?"), type: "message", role: "user" },
      { ...item(3, "Fixture local time: 12:08"), type: "context", key: "clock" },
      { ...item(4, "It is 12:08."), type: "message", role: "assistant" },
    ]);
  });
  await expect(page.locator(".cell.user")).toHaveText("What time is it?");
  await expect(page.locator(".cell.assistant")).toContainText("It is 12:08.");
  await expect(page.getByText("Fixture system instructions")).toHaveCount(0);
  const context = page.locator("summary").filter({ hasText: /^Context$/ });
  await expect(context).toHaveCount(1);
  await context.click();
  await expect(page.getByText("Fixture local time: 12:08")).toBeVisible();
});

test("transcript tables wrap prose at words, respect column alignment and scroll locally", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  const markdown = [
    "| Course | Status | Next deadline |",
    "| :---: | --- | ---: |",
    "| APR | ✅ Tasks 1–2 complete. Task 3 implemented and pushed; CI result not yet verified. | 8 Dec 2026 |",
    "| APT | Two fuzzer tasks unchecked; soft deadlines passed. | 20 Jan 2027 (hard deadline) |",
    "",
    "| Item | Decision |",
    "| --- | --- |",
    "| Desktop tables | Give prose room to wrap without breaking ordinary words. |",
    "| Context ring | Show the current estimate against the effective compaction threshold. |",
    "| `read_file` / Gemini | Investigate with a concrete reproduction before changing paging. |",
    "| Ghost activities | Publish the final activity exit even when the owner’s inbox is closed. |",
  ].join("\n");
  const show = (text: string) =>
    page.evaluate((text) => {
      window.composerFixture.setWork([
        { kind: "assistant", id: "table-answer", turnId: "turn", text, streaming: false },
      ]);
    }, text);
  await show(markdown);
  const message = page.getByTestId("assistant-message").filter({ has: page.getByRole("table") });
  const course = message.getByRole("table").first();
  const decision = message.getByRole("table").last();
  await expect(course.getByRole("columnheader", { name: "Course" })).toHaveCSS(
    "text-align",
    "center",
  );
  await expect(course.getByRole("columnheader", { name: "Status" })).toHaveCSS(
    "text-align",
    "start",
  );
  await expect(course.getByRole("cell", { name: "8 Dec 2026" })).toHaveCSS("text-align", "right");
  await expect(decision.getByRole("row")).toHaveCount(5);
  await message.screenshot({ path: testInfo.outputPath("transcript-tables-wide.png") });

  await page.setViewportSize({ width: 720, height: 900 });
  const brokenWords = await message.getByRole("table").evaluateAll((tables) => {
    const broken: string[] = [];
    for (const table of tables) {
      const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        for (const match of node.textContent!.matchAll(/\p{L}+/gu)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          if (range.getClientRects().length > 1) broken.push(match[0]);
        }
      }
    }
    return broken;
  });
  expect(brokenWords).toEqual([]);
  await message.screenshot({ path: testInfo.outputPath("transcript-tables-narrow.png") });

  // An unbreakable identifier should require scrolling the table, not the conversation.
  await show(`${markdown}\n| Diagnostics | \`${"sample_identifier_".repeat(12)}\` |`);
  const scroller = decision.locator("..");
  await expect
    .poll(() =>
      scroller.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
        return el.scrollLeft;
      }),
    )
    .toBeGreaterThan(0);
  const transcript = page.locator(".conversation-scroll");
  expect(await transcript.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("running turns show Working before their first agent output", async ({ page }) => {
  await page.goto(url + "?composer");
  const pending = page.getByRole("status").filter({ hasText: /^Working$/ });
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(pending).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLivePreview());
  await expect(pending).toHaveCount(0);
  await expect(page.locator(".tool-group-container")).toContainText("Working for");
  await page.evaluate(() => window.composerFixture.completeSteps());
  await expect(page.locator(".work-group-title")).toContainText("Read 2 files");
  await expect(pending).toHaveCount(0);
  await page.reload();
  await expect(pending).toBeVisible();
  await page.evaluate(() => window.composerFixture.completeSteps("aborted"));
  await expect(pending).toHaveCount(0);
});

async function showAssistant(page: Page) {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  return async (text: string, streaming = false) => {
    await page.evaluate(
      ({ text, streaming }) =>
        window.composerFixture.setWork([
          { kind: "assistant", id: "streamed-answer", turnId: "turn", text, streaming },
        ]),
      { text, streaming },
    );
  };
}

test("review stats appear on hover and focus alongside agent work", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 820, height: 720 });
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => {
    window.composerFixture.setWork([
      { kind: "assistant", id: "answer", turnId: "previous", text: "Done", streaming: false },
      {
        kind: "provider_output",
        turnId: "previous",
        id: "notice",
        text: "⚠ Low cache hit rate · 25%",
        cacheWarning: {
          model: "agent-model",
          usage: { inputTokens: 20000, cachedReadTokens: 5000, outputTokens: 111 },
        },
      },
      {
        kind: "tool",
        turnId: "turn",
        callId: "parent",
        name: "eval",
        args: { code: "await read_file()" },
        startedAt: Date.now(),
        status: "ok",
        output: "done",
      },
      {
        kind: "tool",
        turnId: "turn",
        callId: "read",
        parentCallId: "parent",
        name: "read_file",
        args: { path: "docs/README.md" },
        startedAt: Date.now(),
        status: "ok",
        output: "contents",
        approval: {
          decision: "allow",
          responder: "auto",
          model: { provider: "fixture", model: "reviewer" },
          reviewUsage: {
            inputTokens: 20000,
            outputTokens: 13,
            cachedReadTokens: 8000,
            cacheWriteTokens: { 1800: 12000 },
          },
        },
      },
    ]);
  });
  const stats = page
    .getByTestId("tool-call")
    .filter({ hasText: "read_file" })
    .getByText(/Auto-approved/);
  await expect(stats).toContainText("40%");
  await stats.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toContainText("reviewer");
  for (const value of [8000, 12000])
    await expect(tip).toContainText(await page.evaluate((n) => n.toLocaleString(), value));
  await page.screenshot({ path: testInfo.outputPath("cache-stats.png") });
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await stats.focus();
  await expect(tip).toContainText("13 output");
  await page.keyboard.press("Escape");
  const agent = page.getByText(/Agent.*25% hit rate/);
  await agent.hover();
  await expect(tip).toContainText("agent-model");
  await expect(tip).toContainText("111 output");

  await expect(page.getByTestId("assistant-message")).not.toHaveClass(/assistant-intermediate/);
});

test("Markdown code blocks copy current code independently of surrounding prose", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 720, height: 900 });
  const setMessage = await showAssistant(page);
  const start = "Use `$x$` here.\n\n```js\n  const x = ";
  await setMessage(start, true);
  const message = page.getByTestId("assistant-message");
  const blocks = message.locator(".transcript-code");
  const first = blocks.first().getByRole("button");
  await expect(first).toHaveAccessibleName("Copy code");
  const clipboard = () =>
    page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"));
  await first.click();
  await expect.poll(clipboard).toBe("  const x = ");
  const literal = "'$x$" + "a".repeat(160) + "';  ";
  const complete = start + literal + "\n\n```\n\n    second";
  await setMessage(complete);
  await expect(blocks).toHaveCount(2);
  await expect(message.locator(".katex")).toHaveCount(0);
  await first.focus();
  await first.press("Enter");
  await expect.poll(clipboard).toBe("  const x = " + literal + "\n");
  await blocks.last().getByRole("button").click();
  await expect.poll(clipboard).toBe("second");
  await message.getByRole("button", { name: "Copy message" }).click();
  await expect.poll(clipboard).toBe(complete);
  const pre = blocks.first().locator("pre");
  await pre.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  expect(await pre.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await expect(first).toBeInViewport();
  await message.screenshot({ path: testInfo.outputPath("code.png") });
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new Error("Access denied");
    };
  });
  await first.click();
  await expect(blocks.first().getByRole("alert")).toContainText("Access denied");
});

test("Markdown math renders locally while preserving currency, code and incomplete input", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 720, height: 900 });
  const setMessage = await showAssistant(page);
  const message = page.getByTestId("assistant-message");
  await setMessage("Proof: $x^", true);
  await expect(message).toContainText("$x^");
  await setMessage("Proof: $x^2$", true);
  await expect(message.locator(".katex")).toBeVisible();
  const markdown = [
    "Price \\$5 for $x^2$ units.",
    "Between \\$5 and \\$10. Escaped \\$x\\$. Literal `$x$`.",
    "| Expression |\n| --- |\n| $\\frac{1}{2}$ |",
    "$$\n" + "x+".repeat(80) + "y\n$$",
    "```math\n\\sqrt{2}\n```",
    "Invalid $\\frac{$ and untrusted $\\href{https://example.com}{go}$",
  ].join("\n\n");
  await setMessage(markdown);
  await expect(
    message.locator("p").filter({ hasText: "Price $5" }).locator(".katex"),
  ).toBeVisible();
  await expect(message).toContainText("Between $5 and $10. Escaped $x$. Literal $x$.");
  await expect(message.locator("table .katex")).toBeVisible();
  await expect(message.locator(".katex-display")).toHaveCount(2);
  await expect(message.locator(".katex-error")).toContainText("\\frac{");
  await expect(message.getByRole("link")).toHaveCount(0);
  await expect(message.getByRole("button", { name: "Copy code" })).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  expect(
    await page.evaluate(() =>
      Array.from(document.fonts).some(
        (font) => font.family.startsWith("KaTeX") && font.status === "loaded",
      ),
    ),
  ).toBe(true);
  expect(
    await message
      .locator(".katex-display")
      .first()
      .evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  expect(await message.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await message.screenshot({ path: testInfo.outputPath(`math-${theme}.png`) });
  }
});

test("streaming messages stay busy without a terminal cursor square", async ({ page }) => {
  const setMessage = await showAssistant(page);
  await setMessage("Streaming response", true);
  const message = page.getByTestId("assistant-message").filter({ hasText: "Streaming response" });
  await expect(message).toHaveAttribute("aria-busy", "true");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(page.locator(".stream-indicator")).toHaveCount(0);
  await expect(message.getByRole("button", { name: "Copy message" })).toHaveCount(0);
  await setMessage("Streaming response with more content", true);
  await expect(message).toContainText("with more content");
  await expect(message).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".stream-indicator")).toHaveCount(0);
  await setMessage("Streaming response with more content", false);
  await page.evaluate(() => window.composerFixture.completeSteps());
  await expect(message).toHaveAttribute("aria-busy", "false");
  await expect(message.getByRole("button", { name: "Copy message" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
});

test("running turns show retry progress while a model call backs off", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => window.composerFixture.showModelRetry());
  const retry = page.getByRole("status").filter({ hasText: "Retrying" });
  await expect(retry).toContainText("Retrying — attempt 2 of 5 after rate limit, waiting 2s");
  await page.evaluate(() => window.composerFixture.showModelRetry(4));
  await expect(retry).toContainText("attempt 4 of 5");
  await page.evaluate(() => window.composerFixture.clearModelRetry());
  await expect(retry).toHaveCount(0);
});

test("Settings exposes the model retry controls from host defaults", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults" }).click();
  await expect(page.getByText("Model call retries")).toBeVisible();
  await expect(page.getByRole("combobox", { name: /Model call retries/ })).toHaveText("5 attempts");
  await expect(page.getByLabel("Retry backoff base (ms)")).toHaveValue("1000");
});

for (const chrome of ["native", "fullscreen"] as const) {
  test(`${chrome} chrome keeps the view full height and Settings at the sidebar bottom`, async ({
    page,
  }) => {
    await page.goto(url + "?composer");
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await expect(page.locator("main")).toHaveCSS("border-top-left-radius", "12px");
    await page.evaluate((chrome) => {
      if (chrome === "native") document.documentElement.dataset.windowDecoration = "native";
      else document.body.setAttribute("data-tauri-decoration-fullscreen", "");
    }, chrome);
    await expect(page.locator(".window-titlebar")).toBeHidden();
    await expect(page.locator("main")).toHaveCSS("border-top-left-radius", "0px");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const content = document.querySelector(".window-content")!;
          const main = document.querySelector("main")!;
          const sidebar = document.querySelector(".sidebar")!;
          const settings = document.querySelector(".settings-link")!;
          return {
            contentGap: Math.abs(content.getBoundingClientRect().height - innerHeight),
            mainGap: Math.abs(main.getBoundingClientRect().height - innerHeight),
            settingsGap: Math.abs(
              sidebar.getBoundingClientRect().bottom -
                settings.getBoundingClientRect().bottom -
                parseFloat(getComputedStyle(sidebar).paddingBottom),
            ),
          };
        }),
      )
      .toEqual({ contentGap: 0, mainGap: 0, settingsGap: 0 });
  });
}

test("desktop updates capture the offered version and expose installation errors", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { version: string | null }) => {
          if (command !== "desktop_update") throw new Error("Unexpected command");
          if (args.version === null) return "0.2.0";
          if (args.version !== "0.2.0") throw new Error("Offered version was not retained");
          throw new Error("Download interrupted; check again to retry.");
        },
      },
    });
  });
  await page.goto(url + "?updates");
  await expect(page.getByRole("button", { name: /Install/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByRole("status")).toHaveText("Version 0.2.0 is available.");
  await page.getByRole("button", { name: "Install 0.2.0 and restart" }).click();
  await expect(page.getByRole("status")).toHaveText("Download interrupted; check again to retry.");
  await expect(page.getByRole("button", { name: /Install/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByRole("button", { name: "Install 0.2.0 and restart" })).toBeVisible();
});

test("desktop cache previews one total and requires confirmation before restart", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let bytes = 250_000_000;
    let first = true;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, { apply }: { apply: boolean }) => {
          if (command !== "desktop_cache") throw new Error("Unexpected command");
          if (first) {
            first = false;
            throw new Error("Cache is in use");
          }
          if (apply === false) return bytes;
          if (apply !== true) throw new Error("Missing cache action");
          bytes = 0;
          return 250_000_000;
        },
      },
    });
  });
  await page.goto(url + "?updates");
  const check = page.getByRole("button", { name: "Check cache size" });
  const remove = page.getByRole("button", { name: "Delete all and restart…" });
  const status = page.getByRole("status");
  await expect(remove).toHaveCount(0);
  await check.click();
  await expect(status).toContainText("Cache is in use");
  await check.click();
  await expect(status).toContainText("250 MB");
  await remove.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(/restart.*shut down/i);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(status).toContainText("250 MB");
  await remove.click();
  await dialog.getByRole("button", { name: "Delete all and restart" }).click();
  await expect(status).toContainText("Restarting Harness");
  await check.click();
  await expect(status).toContainText("No old releases");
  await expect(remove).toHaveCount(0);
});

test("a new tall stream follows from an initially empty conversation", async ({ page }) => {
  await page.goto(url + "?empty");
  await expect.poll(() => page.evaluate(() => window.canvasFixture.ready)).toBe(true);
  await expect
    .poll(() => page.locator(".transcript-clearance").evaluate((element) => element.clientHeight))
    .toBeGreaterThan(0);
  await page.evaluate(() => window.canvasFixture.start());
  // The first user row is attached while the virtualizer's initial alignment is
  // pending; a fast provider can already stream the next row in that interval.
  await expect(page.locator(".user-text")).toBeAttached();
  await page.evaluate(() => window.canvasFixture.appendAssistant());
  await expect(page.locator(".cell.assistant")).toContainText("Latest");
  await expect.poll(() => gap(page)).toBeLessThan(12);
});

test("opens at the real bottom of a tall final message and follows same-item growth", async ({
  page,
}) => {
  await expect.poll(() => gap(page)).toBeLessThan(12);
  const content = await page.locator(".cell.assistant").boundingBox();
  const dock = await page.locator(".conversation-dock").boundingBox();
  expect(content!.y + content!.height).toBeLessThanOrEqual(dock!.y);
  await page.screenshot({ path: test.info().outputPath("floating-light.png") });
  await page.evaluate(() => window.canvasFixture.grow());
  await expect(page.locator(".cell.assistant")).toContainText("Additional streaming paragraph");
  await expect.poll(() => gap(page)).toBeLessThan(12);
});

test("reading pauses follow, three-dot jump resumes it without changing dock geometry", async ({
  page,
}) => {
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop -= 450;
  });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  const arrow = jump.locator("svg");
  const dots = jump.locator(".jump-dots");
  await expect(dots).toBeVisible();
  await expect(arrow).toBeHidden();
  const delays = await dots.evaluate((element) =>
    element
      .getAnimations({ subtree: true })
      .filter((animation) => animation.playState === "running")
      .map((animation) => animation.effect!.getTiming().delay),
  );
  expect(new Set(delays).size).toBe(3);
  await page.screenshot({ path: test.info().outputPath("floating-reading.png") });
  const box = await jump.boundingBox();
  await jump.hover();
  await expect(arrow).toBeVisible();
  await expect(dots).toBeHidden();
  expect(await jump.boundingBox()).toEqual(box);
  await page.mouse.move(0, 0);
  await expect(dots).toBeVisible();
  const top = await page.locator(".conversation-scroll").evaluate((element) => element.scrollTop);
  const dock = await page.locator(".conversation-dock").boundingBox();
  await page.evaluate(() => window.canvasFixture.grow());
  await expect(page.locator(".cell.assistant")).toContainText("Additional streaming paragraph");
  expect(
    await page.locator(".conversation-scroll").evaluate((element) => element.scrollTop),
  ).toBeCloseTo(top, 0);
  await jump.click();
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await expect(jump).toHaveCount(0);
  expect(await page.locator(".conversation-dock").boundingBox()).toEqual(dock);
  await page.evaluate(() => window.canvasFixture.grow());
  await expect.poll(() => gap(page)).toBeLessThan(12);
});

test("jump shows a static arrow with reduced motion or keyboard focus", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".conversation-scroll").evaluate((element) => (element.scrollTop = 0));
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump.locator("svg")).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(jump.locator(".jump-dots")).toBeVisible();
  await jump.focus();
  await expect(jump.locator("svg")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => gap(page)).toBeLessThan(12);
});

test.describe("touch jump", () => {
  test.use({ hasTouch: true });
  test("shows the arrow and jumps on the first tap", async ({ page }) => {
    await page.locator(".conversation-scroll").evaluate((element) => (element.scrollTop = 0));
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await expect(jump.locator("svg")).toBeVisible();
    await expect(jump.locator(".jump-dots")).toBeHidden();
    await jump.tap();
    await expect.poll(() => gap(page)).toBeLessThan(12);
  });
});

test("expanding the latest tool retains follow and keeps its output clear of the dock", async ({
  page,
}) => {
  await page.evaluate(() => window.canvasFixture.appendTool());
  const tool = page.locator("details").filter({ hasText: "Latest tool" });
  await expect(tool.locator("summary")).toBeVisible();
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await tool.locator("summary").click();
  await expect(tool).toHaveAttribute("open", "");
  await expect
    .poll(() =>
      tool.evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some((animation) => animation.playState === "running"),
      ),
    )
    .toBe(false);
  await expect.poll(() => gap(page)).toBeLessThan(12);
  const work = page.locator(".tool-group-container").filter({ has: tool });
  const viewport = await work.boundingBox();
  const dock = await page.locator(".conversation-dock").boundingBox();
  expect(viewport!.y + viewport!.height).toBeLessThanOrEqual(dock!.y);
  expect(
    await tool.locator(".collapse-body").evaluate((body) => body.scrollHeight > body.clientHeight),
  ).toBe(true);
});

test("idle conversations hide jump and history regrouping preserves a visible reading anchor", async ({
  page,
}) => {
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop = 400;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  await page.evaluate(() => window.canvasFixture.setRunning(false));
  await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);
  const before = await page.locator(".conversation-scroll").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const visible = [...element.querySelectorAll(".user-text")].find(
      (row) => row.getBoundingClientRect().top >= top,
    );
    if (!visible?.textContent) throw new Error("No visible user message to anchor");
    const anchor = { text: visible.textContent, y: visible.getBoundingClientRect().top };
    window.canvasFixture.prepend();
    return anchor;
  });
  const anchor = page.getByText(before.text, { exact: true });
  // Capture and prepend together so virtualizer measurements cannot stale the baseline.
  await expect
    .poll(async () => Math.abs((await anchor.boundingBox())!.y - before.y))
    .toBeLessThanOrEqual(1.5);
  expect(await page.locator(".transcript-item").count()).toBeLessThan(40);
});

test("a taller dock keeps controls and the end of the transcript reachable", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 520 });
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await page.evaluate(() => window.canvasFixture.setSupport(true));
  await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("A long draft\n".repeat(20));
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dock = document.querySelector<HTMLElement>(".conversation-dock-content")!;
        const footer = document.querySelector<HTMLElement>(".transcript-clearance")!;
        return footer.clientHeight - (dock.offsetHeight + 12);
      }),
    )
    .toBe(0);
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelector(".cell.assistant")!.getBoundingClientRect().bottom -
          document.querySelector(".conversation-dock")!.getBoundingClientRect().top,
      ),
    )
    .toBeLessThanOrEqual(0);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await page.screenshot({ path: test.info().outputPath("floating-dark-minimum.png") });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await page.getByRole("button", { name: "Stop", exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeInViewport();
  // Synthetic CSS zoom qualifies reachability, not Virtuoso's scroll coordinates.
  const clearance = await page
    .locator(".conversation-dock-content")
    .evaluate((element: HTMLElement) => element.offsetHeight + 12);
  expect(
    await page.locator(".transcript-clearance").evaluate((element) => element.clientHeight),
  ).toBe(clearance);
});

test("support growth while reading does not resume follow", async ({ page }) => {
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop -= 450;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  const top = await page.locator(".conversation-scroll").evaluate((element) => element.scrollTop);
  await page.setViewportSize({ width: 720, height: 520 });
  await page.evaluate(() => window.canvasFixture.setSupport(true));
  await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
  await page.evaluate(() => window.canvasFixture.grow());
  await expect(page.locator(".cell.assistant")).toContainText("Additional streaming paragraph");
  expect(
    await page.locator(".conversation-scroll").evaluate((element) => element.scrollTop),
  ).toBeCloseTo(top, 0);
});

async function expectHistoryRowMeasured(page: Page, selector: string) {
  await expect
    .poll(() =>
      page.locator(selector).evaluate((element) => {
        const row = element.closest<HTMLElement>(".transcript-item")!;
        return Math.abs(
          Number(row.dataset.knownSize) - Math.round(row.getBoundingClientRect().height),
        );
      }),
    )
    .toBeLessThanOrEqual(0.01);
}

interface ReadingObservation {
  offset: number | null;
  measured: boolean;
}
interface ReadingTrace {
  text: string;
  stop(): ReadingObservation[];
}
// Track DOM continuity and geometry once Virtuoso has measured the row. A task
// posted by rAF can observe a later React commit before its ResizeObserver runs;
// neither that task nor rAF is a compositor/paint acknowledgement.
async function beginReadingTrace(page: Page, selector: string) {
  return page.locator(selector).evaluate((target) => {
    const element = target.classList.contains("conversation-scroll")
      ? [...target.querySelectorAll<HTMLElement>(".user-text")].find(
          (el) => el.getBoundingClientRect().bottom > target.getBoundingClientRect().top,
        )!
      : target;
    const baseline = element.getBoundingClientRect().top;
    const text = element.textContent;
    const key = element.closest<HTMLElement>("[data-transcript-key]")!.dataset.transcriptKey;
    const className = element.getAttribute("class");
    const samples: ReadingObservation[] = [];
    let frame: number;
    const channel = new MessageChannel();
    const observe = () => {
      const row = [...document.querySelectorAll<HTMLElement>("[data-transcript-key]")].find(
        (row) => row.dataset.transcriptKey === key,
      );
      const current =
        row &&
        [...row.querySelectorAll<HTMLElement>("*")].find(
          (el) => el.getAttribute("class") === className && el.textContent === text,
        );
      samples.push({
        offset: current ? current.getBoundingClientRect().top - baseline : null,
        measured: Boolean(
          row && Number(row.dataset.knownSize) === Math.round(row.getBoundingClientRect().height),
        ),
      });
    };
    const sample = () => {
      observe();
      frame = requestAnimationFrame(() => channel.port2.postMessage(null));
    };
    channel.port1.onmessage = sample;
    frame = requestAnimationFrame(() => channel.port2.postMessage(null));
    (window as unknown as { readingTrace: ReadingTrace }).readingTrace = {
      text,
      stop() {
        cancelAnimationFrame(frame);
        channel.port1.close();
        channel.port2.close();
        observe();
        return samples;
      },
    };
    return baseline;
  });
}
async function expectReadingMeasurements(page: Page) {
  // Include the final measured state after the semantic result is visible.
  const samples = await page.evaluate(
    () =>
      new Promise<ReadingObservation[]>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            resolve((window as unknown as { readingTrace: ReadingTrace }).readingTrace.stop()),
          ),
        ),
      ),
  );
  expect(samples.length).toBeGreaterThan(0);
  expect(samples.map(({ offset }) => offset)).not.toContain(null);
  const measured = samples.filter(({ measured }) => measured);
  expect(measured.length).toBeGreaterThan(0);
  expect(samples.at(-1)!.measured).toBe(true);
  expect(Math.max(...measured.map(({ offset }) => Math.abs(offset!)))).toBeLessThanOrEqual(1.5);
}

test("large variable-height history pages preserve visible content through measurement", async ({
  page,
}) => {
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop = 400;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
    const text = await page.locator(".conversation-scroll").evaluate((element) => {
      const visible = [...element.querySelectorAll(".user-text")].find(
        (el) => el.getBoundingClientRect().top >= element.getBoundingClientRect().top,
      )!;
      visible.setAttribute("data-reading-anchor", "");
      return visible.textContent;
    });
    const before = await beginReadingTrace(page, "[data-reading-anchor]");
    await page.evaluate(() => window.canvasFixture.prependVariableHistory());
    const anchor = page.getByText(text, { exact: true });
    await expect
      .poll(async () => Math.abs((await anchor.boundingBox())!.y - before))
      .toBeLessThanOrEqual(1.5);
    await page.evaluate(() => window.canvasFixture.grow());
    await expect
      .poll(async () => Math.abs((await anchor.boundingBox())!.y - before))
      .toBeLessThanOrEqual(1.5);
    await expectReadingMeasurements(page);
    await page
      .locator("[data-reading-anchor]")
      .evaluateAll((elements) =>
        elements.forEach((el) => el.removeAttribute("data-reading-anchor")),
      );
  }
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect.poll(() => gap(page)).toBeLessThan(12);
  await page.evaluate(() => window.canvasFixture.grow());
  await expect.poll(() => gap(page)).toBeLessThan(12);
});

async function sendFirstMessage(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls.at(-1)))
    .toEqual({ text, intent: "send" });
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
}

test("production model picker distinguishes same-label IDs and exposes advertised presets", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Model and preset: Fixture model" }).click();
  const models = page.getByRole("combobox", { name: "Conversation model" });
  await models.click();
  await expect(page.getByRole("option")).toHaveText([
    "fixture / Fixture model test",
    "fixture / Fixture model test-latest",
  ]);
  const first = page.getByRole("option", { name: "fixture / Fixture model test", exact: true });
  await first.hover();
  await expect(page.getByRole("tooltip")).toContainText("Images: supported");
  await expect(page.getByRole("tooltip")).toContainText("262,144 context tokens");
  await expect(page.getByRole("tooltip")).toContainText("Presets: none, high");
  expect(
    await first.locator(".model-id").evaluate((element) => getComputedStyle(element).color),
  ).not.toBe(await first.evaluate((element) => getComputedStyle(element).color));
  await page
    .getByRole("option", { name: "fixture / Fixture model test-latest", exact: true })
    .hover();
  await expect(page.getByRole("tooltip")).toContainText("Images: unsupported");
  await first.click();
  await page.getByRole("combobox", { name: "Conversation preset" }).click();
  await expect(page.getByRole("option")).toHaveText(["Default", "none", "high"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  const preset = page.getByRole("combobox", { name: "New conversation preset" });
  await preset.click();
  await expect(page.getByRole("option")).toHaveText(["Default", "none", "high"]);
  await page.keyboard.press("Escape");
  await chooseDropdown(page, preset, "high");
  await page.keyboard.press("Escape");
  await sendFirstMessage(page, "Use high effort");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.creations.at(-1)))
    .toMatchObject({
      overrides: { model: { provider: "fixture", model: "test", preset: "high" } },
    });
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  await chooseDropdown(page, preset, "high");
  const newModels = page.getByRole("combobox", { name: "New conversation model" });
  await newModels.click();
  await page
    .getByRole("option", { name: "fixture / Fixture model test-latest", exact: true })
    .click();
  await expect(preset).toHaveCount(0);
  await newModels.click();
  await page.getByRole("option", { name: "fixture / Fixture model test", exact: true }).click();
  await expect(preset).toHaveAttribute("data-value", "");
  await page.keyboard.press("Escape");
  await sendFirstMessage(page, "Use default effort");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.creations.at(-1)?.overrides?.model))
    .toEqual({ provider: "fixture", model: "test" });
});

test("Windows can choose Native and save it for the next conversation", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  await chooseDropdown(
    page,
    page.getByRole("combobox", { name: "New conversation preset" }),
    "high",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Choose execution options" }).click();
  const sandbox = page.getByRole("combobox", { name: "Sandbox", exact: true });
  await expect(sandbox).toHaveAttribute("data-value", "none");
  await sandbox.click();
  await expect(page.getByRole("option", { name: "None", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "Local", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "Tool interface", exact: true }).click();
  await expect(page.getByRole("option")).toHaveText(["Hybrid", "Code only"]);
  await page.keyboard.press("Escape");
  await chooseDropdown(
    page,
    page.getByRole("combobox", { name: "Sandbox", exact: true }),
    "native",
  );
  await chooseDropdown(
    page,
    page.getByRole("combobox", { name: "Tool interface", exact: true }),
    "hybrid",
  );
  await page.keyboard.press("Escape");
  await sendFirstMessage(page, "Use Native");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toEqual({
      model: { provider: "fixture", model: "test", preset: "high" },
      sandbox: "native",
      toolMode: "hybrid",
    });
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "New conversation preset" })).toHaveAttribute(
    "data-value",
    "high",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Choose execution options" }).click();
  await expect(page.getByRole("combobox", { name: "Sandbox", exact: true })).toHaveAttribute(
    "data-value",
    "native",
  );
  await expect(page.getByRole("combobox", { name: "Tool interface", exact: true })).toHaveAttribute(
    "data-value",
    "hybrid",
  );
});

test("a saved Native default blocks creation on a host without Native", async ({ page }) => {
  await page.goto(url + "?composer&nativeUnavailable");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Check this project");
  await expect(send).toBeDisabled();
  await page.getByRole("button", { name: "Choose execution options" }).click();
  const sandbox = page.getByRole("combobox", { name: "Sandbox", exact: true });
  await expect(sandbox).toContainText("Native — unavailable");
  await chooseDropdown(page, sandbox, "none");
  await page.keyboard.press("Escape");
  await expect(send).toBeEnabled();
});

test("fork before a user message opens a new unsent draft and preserves the source draft", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showToolsAndActivities());
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("keep source draft");
  const user = page.locator(".cell.user").first();
  const selected = await user.locator(".user-text").textContent();
  await user.hover();
  await user.getByRole("button", { name: "Fork before this message" }).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Forked conversation");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(selected!);
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([]);
  expect(
    await page.evaluate(() =>
      Object.entries(localStorage).some(
        ([key, value]) => key.endsWith("draft:fixture") && value === "keep source draft",
      ),
    ),
  ).toBe(true);
});

test("intermediate assistant actions sit beside text; final and user actions stay below", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          localStorage.setItem("copied-message", text);
        },
      },
    });
    window.composerFixture.showToolsAndActivities();
  });
  const user = page.locator(".cell.user").first();
  const assistant = page.getByTestId("assistant-message").first();
  const fork = user.getByRole("button", { name: "Fork before this message" });
  const copy = assistant.getByRole("button", { name: "Copy message" });
  await page.getByRole("link", { name: "Settings", exact: true }).hover();
  await expect(fork).toHaveCSS("opacity", "0");
  await expect(copy).toHaveCSS("opacity", "0");
  const text = await user.locator(".user-text").boundingBox();
  const action = await fork.boundingBox();
  expect(action!.y).toBeGreaterThanOrEqual(text!.y + text!.height);
  expect(action!.height).toBeLessThanOrEqual(20);
  await expect(fork).toHaveCSS("border-radius", "4px");
  await expect(copy).toHaveCSS("border-radius", "4px");
  await user.hover();
  await expect(fork).toHaveCSS("opacity", "1");
  await copy.focus();
  await expect(copy).toHaveCSS("opacity", "1");
  const content = await assistant.locator(".message-content").boundingBox();
  const copyBox = await copy.boundingBox();
  expect(copyBox!.x).toBeGreaterThanOrEqual(content!.x + content!.width);
  expect(copyBox!.y).toBeLessThan(content!.y + content!.height);
  expect(copyBox!.height).toBeLessThanOrEqual(20);
  await copy.click();
  await expect(assistant.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("copied-message"))).toBe(
    "Checking the stores",
  );
  await expect(assistant.getByRole("button", { name: "Copy message", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 760, height: 720 });
  const narrowText = await assistant.locator(".message-content").boundingBox();
  const narrowActions = await assistant.locator(".message-actions").boundingBox();
  expect(narrowActions!.x).toBeGreaterThanOrEqual(narrowText!.x + narrowText!.width);
  expect(narrowActions!.y).toBeLessThan(narrowText!.y + narrowText!.height);
  await page.screenshot({ path: test.info().outputPath("intermediate-message-actions.png") });
  await page.evaluate(() => window.composerFixture.completeSteps());
  await expect(assistant).not.toHaveClass(/assistant-intermediate/u);
  const finalText = await assistant.locator(".message-content").boundingBox();
  const finalActions = await assistant.locator(".message-actions").boundingBox();
  expect(finalActions!.y).toBeGreaterThanOrEqual(finalText!.y + finalText!.height);
  await page.screenshot({ path: test.info().outputPath("message-actions.png") });
  for (const phase of ["commentary", "final_answer", "future_provider_phase"]) {
    await page.evaluate((phase) => window.composerFixture.showToolsAndActivities(0, phase), phase);
    await expect(assistant).toHaveClass(/assistant-intermediate/u);
    await expect(assistant.locator(".message-phase")).toHaveCount(0);
    await expect(assistant).not.toHaveAttribute("data-phase");
    await expect(assistant.locator(".message-content")).toHaveText("Checking the stores");
    await page.evaluate(() => window.composerFixture.completeSteps());
    await expect(assistant).not.toHaveClass(/assistant-intermediate/u);
    const content = await assistant.locator(".message-content").boundingBox();
    const actions = await assistant.locator(".message-actions").boundingBox();
    expect(actions!.y).toBeGreaterThanOrEqual(content!.y + content!.height);
    await page.evaluate(() =>
      window.composerFixture.appendPreviewReasoning("More work in the same turn."),
    );
    await expect(assistant).toHaveClass(/assistant-intermediate/u);
  }
});

test("message selection excludes UI labels and blank action rows", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.showToolsAndActivities();
    window.composerFixture.completeSteps();
  });
  await page.getByTestId("tool-call").first().locator(":scope > summary").click();
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    ),
  );
  for (const [selector, word] of [
    [".user-text > span", "authentication"],
    [".message-content p", "stores"],
    ['[data-testid="tool-output"]', "file"],
  ] as const) {
    const text = page.locator(selector).first();
    await expect(text).toBeVisible();
    await text.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const point = await text.evaluate((element, word) => {
      const node = element.firstChild!;
      const start = node.textContent!.indexOf(word);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + word.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, word);
    const rect = (await text.boundingBox())!;
    const bubble =
      selector === ".user-text > span" ? (await text.locator("..").boundingBox())! : undefined;
    const column = (await page.getByTestId("transcript").boundingBox())!;
    const clip = {
      x: column.x,
      y: (bubble ?? rect).y + (bubble ?? rect).height + 1,
      width: column.width,
      height: 28,
    };
    await page.mouse.move(0, 0);
    const blankRow = await page.screenshot({ clip });
    const paddingBottom = bubble
      ? await text
          .locator("..")
          .evaluate((element) => parseFloat(getComputedStyle(element).paddingBottom))
      : undefined;
    const padding =
      bubble && paddingBottom
        ? {
            x: rect.x,
            y: bubble.y + bubble.height - paddingBottom + 1,
            width: rect.width,
            height: paddingBottom - 1,
          }
        : undefined;
    const blankPadding = padding && (await page.screenshot({ clip: padding }));
    const side =
      selector === ".user-text > span"
        ? {
            x: rect.x + rect.width + 1,
            y: rect.y,
            width: column.x + column.width - rect.x - rect.width - 1,
            height: rect.height,
          }
        : undefined;
    const blankSide = side && (await page.screenshot({ clip: side }));
    // Select the whole paragraph to reproduce the highlight shape in the report.
    await page.mouse.click(point.x, point.y, { clickCount: 3 });
    expect(await page.evaluate(() => window.getSelection()!.toString().trim())).toBe(
      await text.innerText(),
    );
    await page.mouse.move(0, 0);
    const selectedRow = await page.screenshot({ clip });
    await page.screenshot({ path: test.info().outputPath(`${word}-paragraph-selection.png`) });
    expect(selectedRow.equals(blankRow)).toBe(true);
    if (padding && blankPadding)
      expect((await page.screenshot({ clip: padding })).equals(blankPadding)).toBe(true);
    if (side && blankSide)
      expect((await page.screenshot({ clip: side })).equals(blankSide)).toBe(true);
    await page.evaluate(() => window.getSelection()!.removeAllRanges());
  }
  for (const selector of [".work-group-title", ".transcript-history"]) {
    const label = page.locator(selector).first();
    await label.dblclick();
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe("");
  }
});

test("transcript list markers survive the Tailwind preflight reset", async ({ page }) => {
  await page.evaluate(() =>
    window.canvasFixture.appendAssistant("- bullet one\n- bullet two\n\n1. first\n2. second\n"),
  );
  const message = page.locator(".cell.assistant").last();
  await expect(message.locator("ul li").first()).toHaveText("bullet one");
  await expect(message.locator("ol li").first()).toHaveText("first");
  // Tailwind preflight sets list-style: none globally; transcript lists must restore markers.
  await expect(message.locator("ul")).toHaveCSS("list-style-type", "disc");
  await expect(message.locator("ol")).toHaveCSS("list-style-type", "decimal");
});

test("conversation header exposes inline rename on hover and preserves cancellation", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.locator(".conversation-heading h1")).toBeVisible();
  const title = page.locator(".conversation-heading h1");
  const geometry = await page.locator(".conversation-title-display").evaluate((element) => {
    const title = element.querySelector("h1")!;
    const rename = element.querySelector(".conversation-rename")!;
    const branch = element.querySelector(".conversation-branch")!;
    return {
      titleRight: title.getBoundingClientRect().right,
      rename: {
        width: rename.getBoundingClientRect().width,
        height: rename.getBoundingClientRect().height,
        left: rename.getBoundingClientRect().left,
        right: rename.getBoundingClientRect().right,
      },
      branchLeft: branch.getBoundingClientRect().left,
    };
  });
  expect(geometry.rename.width).toBe(20);
  expect(geometry.rename.height).toBe(20);
  expect(geometry.rename.left).toBeGreaterThanOrEqual(geometry.titleRight);
  expect(geometry.branchLeft).toBeGreaterThanOrEqual(geometry.rename.right);
  await page.setViewportSize({ width: 520, height: 900 });
  await expect(title).toBeVisible();
  const icon = page.locator(".conversation-branch > svg");
  expect((await icon.boundingBox())!.width).toBe(12);
  expect((await icon.boundingBox())!.height).toBe(12);
  const original = await page.locator(".conversation-heading h1").textContent();
  const rename = page.getByRole("button", { name: "Rename conversation", exact: true });
  await page.mouse.move(0, 0);
  await expect(rename).toHaveCSS("opacity", "0");
  await page.locator(".conversation-heading h1").hover();
  await expect(rename).toHaveCSS("opacity", "1");
  await rename.click();
  const input = page.getByRole("textbox", { name: "Conversation title", exact: true });
  await expect(input).toBeFocused();
  await input.fill("Discard this");
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(rename).toBeFocused();
  await expect(page.locator(".conversation-heading h1")).toHaveText(original!);
  await rename.click();
  await input.fill("  Renamed conversation  ");
  await input.press("Enter");
  await expect(input).toBeHidden();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Renamed conversation");
  await expect(
    page.locator(".sidebar").getByText("Renamed conversation", { exact: true }).first(),
  ).toBeVisible();
  await rename.click();
  await input.fill("   ");
  await expect(page.getByRole("button", { name: "Save title", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Cancel rename", exact: true }).click();
  await expect(input).toBeHidden();
});

for (const viewport of [
  { width: 720, height: 520 },
  { width: 1280, height: 900 },
  { width: 1400, height: 1400 },
]) {
  test(`composer grows, scrolls at its CSS cap and shrinks at ${viewport.height}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(url + "?composer");
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    const height = () => message.evaluate((element) => element.getBoundingClientRect().height);
    await expect.poll(height).toBe(52);
    await message.fill("A multiline draft\n".repeat(4));
    await expect.poll(height).toBeGreaterThan(52);
    await message.fill("A capped draft\n".repeat(80));
    await expect.poll(height).toBe(Math.min(320, viewport.height * 0.3));
    expect(await message.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true,
    );
    await message.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await message.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await message.fill("Short draft");
    await expect.poll(height).toBe(52);
  });
}

test("the focused message editor has no inner ring unless forced colors are active", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await editor.click();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveCSS("outline-style", "none");
  }
  await page.emulateMedia({ forcedColors: "active" });
  await expect(editor).toHaveCSS("outline-style", "solid");
});

test("composer restores multiline drafts and shrinks as soon as they are submitted", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const draft = "Restored draft line\n".repeat(6);
  await message.fill(draft);
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBeGreaterThan(52);
  await page.reload();
  await expect(message).toHaveValue(draft);
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBeGreaterThan(52);
  await message.press("Enter");
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(1);
  await expect(message).toHaveValue("");
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBe(52);
  await page.evaluate(() => window.composerFixture.settle());
});

test("composer rewraps after sidebar-only resizing without changing its draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const draft = "Wrapped words ".repeat(15);
  await message.fill(draft);
  const before = await message.boundingBox();
  await page.getByRole("button", { name: "Show right sidebar", exact: true }).click();
  await expect
    .poll(() => message.evaluate((element) => element.clientWidth))
    .toBeLessThan(before!.width - 100);
  await expect
    .poll(() => message.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(before!.height);
  await expect(message).toHaveValue(draft);
  await page.getByRole("button", { name: "Hide right sidebar", exact: true }).click();
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBe(before!.height);
});

test("composer remeasures wrapping on viewport resize and edited typography", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const draft = "Wrapping content ".repeat(25);
  await message.fill(draft);
  const before = await message.evaluate((element) => element.clientHeight);
  await page.setViewportSize({ width: 720, height: 1000 });
  await expect
    .poll(() => message.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(before);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBe(before);
  await message.evaluate((element) => {
    element.style.fontSize = "20px";
  });
  await message.fill(draft + " typography");
  await expect
    .poll(() => message.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(before);
  await message.evaluate((element) => {
    element.style.removeProperty("font-size");
  });
  await message.fill(draft);
  await expect.poll(() => message.evaluate((element) => element.clientHeight)).toBe(before);
});

test("accepted send finishes without waiting for unrelated settings reads", async ({ page }) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("Accepted input");
  const reads = await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
    return window.composerFixture.settingsReads;
  });
  await message.press("Enter");
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(1);
  await message.fill("Next draft");
  await expect(page.locator(".composer-primary")).toBeDisabled();
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.locator(".composer-primary")).toBeEnabled();
  await expect(message).toHaveValue("Next draft");
  expect(await page.evaluate(() => window.composerFixture.settingsReads)).toBe(reads);
  await message.fill("");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(2);
  await page.evaluate(() => window.composerFixture.settleStop());
  await expect(page.locator(".composer-primary")).toHaveText("Send");
  expect(await page.evaluate(() => window.composerFixture.settingsReads)).toBe(reads);
});

test("settings mutations still wait for root settings revalidation", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const reads = await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
    return window.composerFixture.settingsReads;
  });
  await page.getByRole("checkbox", { name: "Show deferred tool names" }).uncheck();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.length))
    .toBe(1);
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsReads))
    .toBe(reads + 1);
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(page.getByRole("status").filter({ hasText: "Settings saved" })).toBeVisible();
});

test("Settings sections traverse browser history without waiting for conversation or settings loaders", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  const conversation = page.url();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  const reads = await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
    return window.composerFixture.settingsReads;
  });
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  await tab("Appearance").focus();
  await tab("Appearance").press("ArrowRight");
  await expect(tab("Composer")).toBeFocused();
  await tab("Composer").press("Enter");
  await expect(tab("Composer")).toHaveAttribute("aria-selected", "true");
  const composer = page.url();
  await tab("Defaults").click();
  await expect(tab("Defaults")).toHaveAttribute("aria-selected", "true");
  const defaults = page.url();
  await page.goBack();
  await expect(page).toHaveURL(composer);
  await expect(tab("Composer")).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(page).toHaveURL(defaults);
  await expect(tab("Defaults")).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => window.composerFixture.settingsReads)).toBe(reads);

  // Prove a real root load for another non-conversation destination is not
  // mislabeled either; observe the blocked request before inspecting the UI.
  await page.evaluate(() => window.composerFixture.seedSidebar());
  await page
    .getByRole("link", { name: /^New conversation in/ })
    .first()
    .click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsReads))
    .toBe(reads + 1);
  await expect(page.getByText("Loading conversation…", { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(page.getByRole("button", { name: "Project folder", exact: true })).toBeVisible();
  await page.goBack();
  await expect(tab("Defaults")).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(tab("Composer")).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(tab("Appearance")).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(page).toHaveURL(conversation);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
});

test("conversation links and Settings share one browser history", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const chat = (name: string) => page.locator(".sidebar-recents").getByRole("link", { name });
  const heading = page.locator(".main-conversation h1");
  await chat("Chat 0-0").click();
  await expect(heading).toHaveText("Chat 0-0");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Composer", exact: true }).click();
  await page.evaluate(() => {
    window.composerFixture.holdConversation = true;
  });
  await chat("Chat 1-0").click();
  await expect(page.getByText("Loading conversation…", { exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.releaseConversation());
  await expect(heading).toHaveText("Chat 1-0");
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Composer" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Appearance" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.goBack();
  await expect(heading).toHaveText("Chat 0-0");
  await page.goForward();
  await expect(page.getByRole("tab", { name: "Appearance" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("a legacy Settings deep link opens its section and reloads at its scoped address", async ({
  page,
}) => {
  await page.goto(url + "?composer#/settings?section=instructions");
  const tab = page.getByRole("tab", { name: "Instructions" });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const scoped = page.url();
  expect(new URL(scoped).hash).toMatch(/^#\/hosts\/[^/]+\/settings\/instructions$/u);
  await page.reload();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(scoped);
});

test("Back across a connection change never opens the previous host's page on the active server", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  const conversation = page.url();
  await page.evaluate(() => {
    localStorage.setItem("second:route", "/settings?section=composer");
    window.composerFixture.holdSettings = true;
    window.composerFixture.selectSettingsHost("second");
  });
  await expect(page.locator(".startup")).toBeVisible();
  await expect(page.getByRole("heading", { name: /another connection/ })).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  const second = page.url();
  const reads = () =>
    page.evaluate(() => ({
      settings: window.composerFixture.settingsReads,
      conversations: window.composerFixture.conversationLoads,
    }));
  const before = await reads();
  await page.goBack();
  await expect(page).toHaveURL(conversation);
  await expect(page.getByRole("heading", { name: /another connection/ })).toBeVisible();
  expect(await reads()).toEqual(before);
  expect(await page.evaluate(() => localStorage.getItem("second:route"))).toBe(
    "/settings/composer",
  );
  await page.goForward();
  await expect(page).toHaveURL(second);
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
});

test("autosave retains later model and numeric edits made while a save is being acknowledged", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
  });
  const model = page.getByRole("combobox", { name: "Model for new conversations" });
  await model.click();
  await page
    .getByRole("option", { name: "fixture / Fixture model test-latest", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ model: { model: "test-latest" } });
  await model.click();
  await page.getByRole("option", { name: "fixture / Fixture model test", exact: true }).click();
  const timeout = page.getByLabel("Human approval timeout (seconds)");
  await timeout.fill("70");
  await timeout.blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
    .toContainEqual({ approval: expect.objectContaining({ humanApprovalTimeoutSeconds: 70 }) });
  await timeout.fill("71");
  await timeout.blur();
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
    .toEqual(
      expect.arrayContaining([
        { model: { provider: "fixture", model: "test", preset: null } },
        { approval: expect.objectContaining({ humanApprovalTimeoutSeconds: 71 }) },
      ]),
    );
  await expect(page.locator("form").filter({ has: timeout }).getByRole("status")).toContainText(
    "Settings saved",
  );
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await expect(timeout).toHaveValue("71");
  await expect(model).not.toContainText("test-latest");
});

test("leaving Settings while a write is acknowledged preserves the last committed choice", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
  });
  const tools = page.getByRole("checkbox", { name: "Show deferred tool names" });
  await tools.uncheck();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ showToolNames: false });
  await tools.check();
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ showToolNames: true });
});

for (const changeHost of [false, true])
  test(
    changeHost
      ? "disposing a host discards its queued preference without blocking the new host"
      : "a preference committed in reopened Settings supersedes the previous form's queued edit",
    async ({ page }) => {
      await page.goto(url + "?composer");
      const open = async () => {
        await page.getByRole("link", { name: "Settings", exact: true }).click();
        await page.getByRole("tab", { name: "Worktrees", exact: true }).click();
      };
      const directory = page.getByRole("textbox", { name: /Worktree directory/ });
      const write = async (path: string) => {
        await directory.fill(path);
        await directory.press("Enter");
      };
      await open();
      await page.evaluate(() => {
        window.composerFixture.holdNextSettingsWrite = true;
      });
      await write("/first");
      await expect
        .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
        .toEqual([{ worktreeDirectory: "/first" }]);
      await write("/older");
      if (changeHost) {
        await page.evaluate(() => window.composerFixture.selectSettingsHost("second"));
        await page.getByRole("tab", { name: "Worktrees", exact: true }).click();
      } else {
        await page.getByLabel("New conversation", { exact: true }).click();
        await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
        await open();
      }
      await write("/newest");
      const saved = () =>
        expect(page.locator("form").filter({ has: directory }).getByRole("status")).toContainText(
          "Worktree directory saved",
        );
      if (changeHost) await saved(); // The new host doesn't wait for the old host's acknowledgement.
      await page.evaluate(() => window.composerFixture.releaseSettings());
      await saved();
      await expect
        .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
        .toEqual([{ worktreeDirectory: "/first" }, { worktreeDirectory: "/newest" }]);
    },
  );

async function submitTwice(page: Page) {
  await page.getByRole("textbox", { name: "Message", exact: true }).evaluate((element) => {
    for (let index = 0; index < 2; index++)
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
  });
}

test("same-turn repeated composer submission delivers only once", async ({ page }) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("One logical input");
  await submitTwice(page);
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([{ text: "One logical input", intent: "steer" }]);
  await expect(message).toHaveValue("");
  await page.evaluate(() => window.composerFixture.settle());
  await expect(message).toHaveValue("");
  await message.fill("Next intentional input");
  await message.press("Enter");
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(2);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(message).toHaveValue("");
});

test("unknown delivery retains text and images without automatically retrying", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await attachFixtureImage(page, "paste");
  await message.fill("Check this delivery before sending again");
  await message.press("Enter");
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(1);
  await expect(message).toHaveValue("");
  await expect(page.locator(".composer .image-preview")).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.recreateRouter());
  await expect(message).toHaveValue("");
  await page.evaluate(() => {
    window.composerFixture.disconnect();
    window.composerFixture.settle(true);
  });
  await expect(page.locator(".composer-wrap").getByRole("alert")).toContainText(
    "Delivery outcome is unknown",
  );
  await expect(message).toHaveValue("Check this delivery before sending again");
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
  await expect(page.locator(".composer-primary")).toHaveText("Steer");
  await expect(page.locator(".composer-primary")).toBeDisabled();
  expect(await page.evaluate(() => window.composerFixture.calls.length)).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("composer-fixture:draft:fixture"))).toBe(
    "Check this delivery before sending again",
  );
});

test("failed submission survives navigation without replacing or sending the next draft", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await attachFixtureImage(page, "paste");
  await message.fill("First draft");
  await message.press("Enter");
  await expect(message).toHaveValue("");
  await expect(page.locator(".composer .image-preview")).toHaveCount(0);
  await message.fill("Second draft");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(message).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.settle(true));
  await page.goBack();
  await expect(message).toHaveValue("Second draft");
  await expect(page.locator(".composer .image-preview")).toHaveCount(0);
  await page.getByRole("button", { name: "Restore previous draft" }).click();
  await expect(message).toHaveValue("First draft\n\nSecond draft");
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
  expect(await page.evaluate(() => window.composerFixture.calls.length)).toBe(1);
});

test("production composer retains new drafts and permits Stop during delivery acknowledgement", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const primary = page.locator(".composer-primary");
  await expect(primary).toHaveCount(1);
  await expect(primary).toHaveText("Stop");
  await message.fill("   ");
  await message.press("Enter");
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([]);
  await message.fill("First steering input");
  await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
  });
  await primary.click();
  await expect(message).toHaveValue("");
  // An identical next draft is still new input; acceptance must not clear it.
  await message.fill("First steering input");
  await expect(primary).toBeDisabled();
  await message.press("Enter");
  await message.press("Control+Enter");
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([
    { text: "First steering input", intent: "steer" },
  ]);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(primary).toHaveText("Steer");
  await expect(message).toHaveValue("First steering input");
  await expect(message).toBeFocused();
  await primary.click();
  await expect(message).toHaveValue("");
  await message.press("Escape");
  await expect(primary).toHaveText("Stopping…");
  await expect(primary).toBeDisabled();
  await message.press("Escape");
  expect(
    (await page.evaluate(() => window.composerFixture.calls)).map((call) => call.intent),
  ).toEqual(["steer", "steer", "interrupt"]);
  await expect(message).toHaveValue("");
  await message.fill("Draft after interrupt");
  await page.evaluate(() => window.composerFixture.settleStop());
  await page.evaluate(() => window.composerFixture.settle());
  await expect(primary).toHaveText("Send");
  await expect(primary).toBeEnabled();
  await expect(message).toHaveValue("Draft after interrupt");
  await primary.click();
  await expect(message).toHaveValue("");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls.at(-1)))
    .toMatchObject({
      text: "Draft after interrupt",
      intent: "send",
    });
  await page.evaluate(() => window.composerFixture.settle());
});

test("production composer explains queued interruption and supports Escape while retaining drafts", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const primary = page.locator(".composer-primary");
  await expect(message).toBeVisible();
  await page.evaluate(() => window.composerFixture.setPendingInput());
  await expect(primary).toHaveText("Interrupt");
  await expect(primary).toHaveAttribute(
    "title",
    "Interrupt current turn; pending messages run next (Esc)",
  );
  await message.fill("Keep this draft");
  for (const event of [{ isComposing: true }, { keyCode: 229 }])
    await message.dispatchEvent("keydown", { key: "Escape", bubbles: true, ...event });
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([]);
  await message.press("Escape");
  await expect(primary).toHaveText("Interrupting…");
  await message.press("Escape");
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([
    { text: "", intent: "interrupt" },
  ]);
  await expect(message).toHaveValue("Keep this draft");
  await page.evaluate(() => window.composerFixture.settleStop());
  await expect(primary).toHaveText("Send");
  await message.press("Escape");
  expect((await page.evaluate(() => window.composerFixture.calls)).length).toBe(1);
});

test("background input and web search stay in Working and background queue details collapse", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showBackgroundWork());
  await expect(page.locator(".work-group-title")).toContainText("Working");
  await expect(page.locator(".tool-group")).toHaveCount(0);
  await expect(page.locator(".cell.user")).toHaveCount(1);
  await expect(page.locator(".cell.user")).toHaveText("Original request");
  const pending = page.locator(".pending-input");
  await expect(pending).toContainText("queue: My follow-up");
  await expect(pending.locator("summary")).toHaveText("3 background messages queued");
  await expect(pending.getByText("Background result 1", { exact: false })).not.toBeVisible();
  await pending.locator("summary").click();
  await expect(pending).toContainText("Background result 1");
  await expect(pending).toContainText("Background result 3");
  const work = page.locator(".tool-group-container");
  await expect(work.getByText("Searched the web", { exact: true })).toBeVisible();
  await work.locator("summary").filter({ hasText: "Message from subagent" }).click();
  await expect(work.getByText("Explorer found the answer", { exact: true })).toBeVisible();
});

test("production composer queues alternatively and keeps rejected drafts with disconnected guards", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const primary = page.locator(".composer-primary");
  await message.fill("Keep rejected input");
  for (const event of [{ isComposing: true }, { keyCode: 229 }])
    await message.dispatchEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      ...event,
    });
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([]);
  await message.press("Control+Enter");
  await expect(message).toHaveValue("");
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([
    { text: "Keep rejected input", intent: "queue" },
  ]);
  await page.evaluate(() => window.composerFixture.settle(true));
  await expect(page.getByRole("alert")).toContainText("Delivery rejected");
  await expect(message).toHaveValue("Keep rejected input");
  await expect(primary).toHaveText("Steer");
  await primary.click();
  await expect(message).toHaveValue("");
  await expect(primary).toHaveText("Stop");
  await expect(primary).toBeEnabled();
  await page.evaluate(() => window.composerFixture.settle());
  await expect(primary).toHaveText("Stop");
  await message.fill("Retained disconnected draft");
  await expect(primary).toHaveText("Steer");
  await expect(primary).toBeEnabled();
  await page.evaluate(() => window.composerFixture.disconnect());
  await expect(primary).toBeDisabled();
  await message.press("Enter");
  await message.press("Control+Enter");
  await expect(message).toHaveValue("Retained disconnected draft");
  await message.press("Escape");
  await message.fill("");
  await expect(primary).toHaveText("Stop");
  await expect(primary).toBeDisabled();
  expect((await page.evaluate(() => window.composerFixture.calls)).length).toBe(2);
});

test("settings saves shared Ask human and its approval timeout through the route action", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const reviewer = page.getByRole("combobox", { name: "Auto approver model", exact: true });
  await reviewer.click();
  await page.getByRole("option", { name: "fixture / Fixture model test", exact: true }).click();
  await expect(page.locator("input[name=reviewerModel]")).toHaveValue("fixture\u0000test");
  await reviewer.click();
  await page.getByRole("option", { name: "Use conversation model", exact: true }).click();
  await expect(page.locator("input[name=reviewerModel]")).toHaveValue("");
  await chooseDropdown(page, page.locator("[role=combobox][data-name=inWorkspace]"), "ask-human");
  await page.getByLabel("Human approval timeout (seconds)", { exact: true }).fill("12.5");
  await page.getByLabel("Auto approver timeout (seconds)", { exact: true }).fill("45.5");
  await page.getByLabel("Auto approver timeout (seconds)", { exact: true }).blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
    .toEqual(
      expect.arrayContaining([
        {
          approval: expect.objectContaining({
            inWorkspace: "ask-human",
            humanApprovalTimeoutSeconds: 12.5,
          }),
        },
        { autoApproval: expect.objectContaining({ model: null, timeoutSeconds: 45.5 }) },
      ]),
    );
});

test("settings saves deferred tool name visibility", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const names = page.getByRole("checkbox", { name: "Show deferred tool names" });
  await expect(names).toBeChecked();
  for (const showToolNames of [false, true]) {
    await names.setChecked(showToolNames);
    await expect
      .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
      .toMatchObject({ showToolNames });
    await page.getByRole("link", { name: "New conversation", exact: true }).click();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Defaults", exact: true }).click();
    if (showToolNames) await expect(names).toBeChecked();
    else await expect(names).not.toBeChecked();
  }
});

test("settings saves and clears the global compaction threshold", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const threshold = page.getByRole("spinbutton", { name: "Compaction threshold (input tokens)" });
  await expect(threshold).toHaveValue("");
  await threshold.fill("1200");
  await threshold.blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ compactionThresholdTokens: 1200 });
  await expect(
    page.getByText(/Restart the server to apply compaction changes/).last(),
  ).toBeVisible();
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await expect(threshold).toHaveValue("1200");
  await threshold.fill("");
  await threshold.blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ compactionThresholdTokens: null });
});

test("switching sections during a save retains the revalidated authoritative defaults", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  // A loaded instructions fetcher also participates in action revalidation.
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "AGENTS.md" })).toBeVisible();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await expect(page.locator("input[name=model]")).toHaveValue("fixture\u0000test");
  const before = await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
    window.composerFixture.setDefaultModel("test-latest");
    return window.composerFixture.settingsReads;
  });
  await page.getByRole("checkbox", { name: "Show deferred tool names" }).uncheck();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsReads))
    .toBeGreaterThan(before);
  await page.getByRole("tab", { name: "Composer", exact: true }).click();
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(page.getByRole("tab", { name: "Composer", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await expect(page.locator("input[name=model]")).toHaveValue("fixture\u0000test-latest");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toEqual({ showToolNames: false });
});

test("adds a LiteLLM gateway from Settings and clears the API key draft", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Providers", exact: true }).click();
  const trigger = page.getByRole("button", { name: "Add gateway", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Add LiteLLM gateway" });
  const id = dialog.getByLabel("Provider ID");
  const key = dialog.getByLabel("API key", { exact: true });
  await expect(id).toBeFocused();
  await id.fill("discarded");
  await key.fill("discarded-key");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => window.composerFixture.providerCreates)).toEqual([]);
  await trigger.click();
  await expect(id).toHaveValue("");
  await expect(key).toHaveValue("");
  await id.fill("work");
  await dialog.getByLabel("Label", { exact: true }).fill("Work LiteLLM");
  await dialog.getByLabel("Gateway URL").fill("https://gateway.example.com");
  await key.fill("fixture-private");
  await dialog.getByRole("button", { name: "Add gateway", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("already exists");
  await expect(key).toHaveValue("");
  await expect(dialog.getByLabel("Gateway URL")).toHaveValue("https://gateway.example.com");
  await id.fill("work-gateway");
  await key.fill("fixture-private");
  await page.evaluate(() => {
    window.composerFixture.holdSettings = true;
  });
  await dialog.getByRole("button", { name: "Add gateway", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.evaluate(() => window.composerFixture.releaseSettings());
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.getByRole("region", { name: "Work LiteLLM", exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Restart");
  expect(await page.evaluate(() => window.composerFixture.providerCreates)).toEqual([
    {
      id: "work-gateway",
      type: "litellm",
      label: "Work LiteLLM",
      config: { baseUrl: "https://gateway.example.com", apiKey: { stored: true } },
    },
  ]);
  await expect(page.locator("body")).not.toContainText("fixture-private");
  await trigger.click();
  await expect(id).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(trigger).toBeFocused();
});

test("Back to another Settings section removes the editor dialog", async ({ page }) => {
  await page.goto(url + "?composer#/settings/appearance");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  for (const [section, add] of [
    ["Providers", "Add gateway"],
    ["MCP", "Add server"],
  ] as const) {
    await page.getByRole("tab", { name: section }).click();
    await page.getByRole("button", { name: add, exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("tab", { name: "Appearance" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("a saved LiteLLM gateway can recover a failed key without creating the provider again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 520 });
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Providers", exact: true }).click();
  await page.getByRole("button", { name: "Add gateway" }).click();
  const dialog = page.getByRole("dialog", { name: "Add LiteLLM gateway" });
  await dialog.getByLabel("Provider ID").fill("partial");
  await dialog.getByLabel("Gateway URL").fill("https://gateway.example.com");
  await dialog.getByLabel("API key", { exact: true }).fill("first-test-key");
  await page.evaluate(() => {
    window.composerFixture.failProviderLogin = true;
  });
  await dialog.getByRole("button", { name: "Add gateway", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("alert")).toContainText(
    "Provider saved, but the API key was not stored",
  );
  const provider = page.getByRole("region", { name: "partial", exact: true });
  await provider.locator("summary").click();
  const key = provider.getByLabel("partial API key");
  await expect(key).toHaveValue("");
  await page.evaluate(() => {
    window.composerFixture.failProviderLogin = false;
  });
  await key.fill("second-test-key");
  await provider.getByRole("button", { name: "Save key" }).click();
  await expect(provider.getByRole("status")).toContainText("Signed in");
  await expect(key).toHaveValue("");
  expect(await page.evaluate(() => window.composerFixture.providerCreates)).toHaveLength(1);
});

for (const theme of ["light", "dark"] as const)
  test(`user message selection is distinct from its bubble in ${theme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(url + "?composer");
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await page.evaluate(() => window.composerFixture.showToolsAndActivities());
    const user = page.locator(".user-text").first();
    await expect(user).toBeVisible();
    const colors = await user.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selected = window.getSelection()!;
      selected.removeAllRanges();
      selected.addRange(range);
      return {
        selected: selected.toString(),
        background: getComputedStyle(element).backgroundColor,
        highlight: getComputedStyle(element, "::selection").backgroundColor,
      };
    });
    expect(colors.selected).toBe("Check authentication");
    expect(colors.highlight).not.toBe(colors.background);
  });

test("transcript selection stays in the chat column and excludes composer controls", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showMarkdown());
  const transcript = page.getByTestId("transcript");
  await expect(transcript.locator(".cell.assistant hr")).toBeVisible();
  const column = await transcript.boundingBox();
  const cell = await transcript.locator(".cell.assistant").boundingBox();
  expect(column!.width).toBe(cell!.width);
  await transcript.locator("p").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  const selected = await page.evaluate(() => window.getSelection()!.toString());
  expect(selected).toContain("The wrapper resolves the alias conflict.");
  expect(selected).not.toContain("Settings");
  expect(selected).not.toContain("Fixture");
  expect(selected).not.toContain("Fixture model");
  await page.screenshot({ path: test.info().outputPath("transcript-selection.png") });
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("An editable draft");
  await input.press("ControlOrMeta+a");
  expect(
    await input.evaluate((element: HTMLTextAreaElement) =>
      element.value.slice(element.selectionStart, element.selectionEnd),
    ),
  ).toBe("An editable draft");
});

test("turn statistics occupy a footer only while enabled", async ({ page }) => {
  await page.goto(url + "?composer");
  const composer = page.locator(".composer");
  await expect(composer).toBeVisible();
  await expect(page.locator(".composer-footer")).toHaveCount(0);
  const bottomWithoutStats = await composer.evaluate(
    (element) => element.getBoundingClientRect().bottom,
  );
  await page.getByRole("button", { name: "Composer settings", exact: true }).click();
  await page.getByRole("checkbox", { name: "Show last-turn statistics" }).check();
  await page.keyboard.press("Escape");
  const footer = page.locator(".composer-footer");
  await expect(footer).toBeVisible();
  expect((await composer.boundingBox())!.y + (await composer.boundingBox())!.height).toBeLessThan(
    bottomWithoutStats,
  );
  const input = (await composer.boundingBox())!;
  expect((await footer.boundingBox())!.y).toBeCloseTo(input.y + input.height, 0);
  await expect(footer.getByLabel("Last turn statistics")).toBeVisible();
  await page.getByRole("button", { name: "Composer settings", exact: true }).click();
  await page.getByRole("checkbox", { name: "Show last-turn statistics" }).uncheck();
  await page.keyboard.press("Escape");
  await expect(footer).toHaveCount(0);
  await expect
    .poll(() => composer.evaluate((element) => element.getBoundingClientRect().bottom))
    .toBeCloseTo(bottomWithoutStats, 0);
});

test("provider settings expose and save native web search for supported connections", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Providers", exact: true }).click();
  const work = page.getByRole("region", { name: "Work", exact: true });
  await expect(work.getByRole("combobox", { name: "Work Web search" })).toBeHidden();
  await work.locator("summary").click();
  await page.getByRole("region", { name: "Personal", exact: true }).locator("summary").click();
  await expect(page.getByLabel("Work Web search", { exact: true })).toHaveAttribute(
    "data-value",
    "true",
  );
  await expect(page.getByLabel("Personal Web search", { exact: true })).toHaveAttribute(
    "data-value",
    "false",
  );
  await expect(page.getByLabel("Gateway Web search", { exact: true })).toHaveCount(0);
  await chooseDropdown(page, page.getByLabel("Work Web search", { exact: true }), "false");
  await expect(work.getByRole("status")).toContainText("Restart the server");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.providerWrites))
    .toEqual([{ provider: "work", patch: { webSearch: false } }]);
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await page.getByRole("tab", { name: "Providers", exact: true }).click();
  await expect(page.getByLabel("Work Web search", { exact: true })).toHaveAttribute(
    "data-value",
    "false",
  );
  await page.evaluate(() => {
    window.composerFixture.failProviderSave = true;
  });
  await chooseDropdown(page, page.getByLabel("Work Web search", { exact: true }), "true");
  await expect(work.getByRole("alert")).toContainText("Provider save failed");
  await page.evaluate(() => {
    window.composerFixture.failProviderSave = false;
  });
  await work.getByRole("button", { name: "Retry save" }).click();
  await expect(work.getByRole("status")).toContainText("Provider settings saved");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.providerWrites.at(-1)))
    .toEqual({ provider: "work", patch: { webSearch: true } });
  await chooseDropdown(page, page.getByLabel("Work Compact output", { exact: true }), "false");
  await expect(work.getByRole("status")).toContainText("Provider settings saved");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.providerWrites.at(-1)))
    .toEqual({ provider: "work", patch: { provider: false } });
  await page.screenshot({
    path: test.info().outputPath("provider-search-settings.png"),
    fullPage: true,
  });
});

test("settings saves and clears the conversation naming model and preset", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const naming = page.getByRole("combobox", { name: "Conversation naming model", exact: true });
  await naming.click();
  await page.getByRole("option", { name: "fixture / Fixture model test", exact: true }).click();
  await chooseDropdown(page, page.locator("[role=combobox][data-name=titlePreset]"), "high");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({
      conversationTitleModel: { provider: "fixture", model: "test", preset: "high" },
    });
  await naming.click();
  await page.getByRole("option", { name: "Use conversation model", exact: true }).click();
  await expect(page.locator("[role=combobox][data-name=titlePreset]")).toBeDisabled();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ conversationTitleModel: null });
});

test("saved conversation titles appear in the sidebar and header", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect.poll(() => page.evaluate(() => Boolean(window.composerFixture))).toBe(true);
  await page.evaluate(() => window.composerFixture.setTitle("Fix conversation naming"));
  await expect(page.locator(".conversation-title")).toHaveText("Fix conversation naming");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix conversation naming");
});

test("tool groups are compact and activities refresh automatically only while mounted and running", async ({
  page,
}, testInfo) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => window.composerFixture.showToolsAndActivities());
  const group = page.locator(".tool-group-container");
  await expect(group.locator(".work-group-title")).toHaveText("Working for 0 s · 2 tool calls");
  await expect(group.locator(".tool-group")).toHaveCount(0);
  const call = group.locator('[data-testid="tool-call"]').first();
  await expect(call.locator(".tool-argument-preview")).toHaveCSS("white-space", "nowrap");
  const row = await call.locator("summary").boundingBox();
  expect(row!.height).toBeLessThan(30);
  await expect(call).not.toHaveAttribute("open", "");
  await call.locator("summary").click();
  await expect(call.getByTestId("tool-output")).toHaveText("Full file output");
  await expect(page.getByRole("button", { name: "Refresh output" })).toHaveCount(0);
  await expect(page.locator(".activity")).toHaveCount(1);
  await page.locator(".activities > summary").click();
  await page.locator(".activity > summary").click();
  await expect(page.locator(".activity pre")).toHaveText("Checking authentication");
  await page.screenshot({ path: testInfo.outputPath("compact-tools.png") });
  await page.evaluate(() => {
    window.composerFixture.peekOutput = "Found both stores";
    window.composerFixture.holdPeek = true;
  });
  await page.clock.runFor(1000);
  await expect.poll(() => page.evaluate(() => window.composerFixture.peekCalls)).toBe(2);
  await page.clock.runFor(3000);
  expect(await page.evaluate(() => window.composerFixture.peekCalls)).toBe(2);
  await page.evaluate(() => {
    window.composerFixture.holdPeek = false;
    window.composerFixture.releasePeek();
  });
  await expect(page.locator(".activity pre")).toHaveText("Found both stores");
  await page.evaluate(() => window.composerFixture.finishActivity());
  await expect(page.locator(".activities")).toHaveCount(0);
  await page.clock.runFor(2000);
  expect(await page.evaluate(() => window.composerFixture.peekCalls)).toBe(2);
  await page.evaluate(() => {
    window.composerFixture.holdPeek = true;
    window.composerFixture.showToolsAndActivities();
  });
  await expect.poll(() => page.evaluate(() => window.composerFixture.peekCalls)).toBe(3);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.locator(".activity")).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.releasePeek());
  await page.clock.runFor(2000);
  expect(await page.evaluate(() => window.composerFixture.peekCalls)).toBe(3);
});

test("right sidebar retains the full family tree and shows a live read-only side conversation", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showSubagents());
  await page.getByRole("button", { name: "Show right sidebar", exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  await sidebar.getByRole("tab", { name: "Subagents", exact: true }).click();
  const tree = sidebar.getByRole("navigation", { name: "Conversation tree" });
  await expect(tree.getByText("Parent conversation", { exact: true })).toBeVisible();
  await expect(
    tree.getByRole("button", { name: "Parent conversation Main", exact: true }),
  ).toHaveCount(0);
  await expect(tree.getByText("Failed", { exact: true })).toBeVisible();
  await expect(tree.getByText("Stopped", { exact: true })).toBeVisible();
  await tree.getByRole("button", { name: "Show more", exact: true }).click();
  await expect(tree.getByText("Older review 16", { exact: true })).toBeAttached();
  await tree.getByRole("button", { name: "Check tests Running", exact: true }).click();
  const side = sidebar.locator(".side-conversation");
  await expect(side.locator(".message-content")).toContainText("Child transcript");
  await expect(side.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
  await expect(
    side.getByRole("button", { name: "Fork before this message", exact: true }),
  ).toHaveCount(0);
  await expect(side.locator("h1")).toHaveCount(0);
  await expect(page.locator(".main-conversation h1")).toHaveText("Parent conversation");
  await page.evaluate(() => window.composerFixture.updateChild("nested", "Live nested update"));
  await expect(side.locator(".message-content")).toHaveText("Live nested update");
  await expect(side.locator(".message-content")).toBeVisible();
  await expect(side.locator(".message-content")).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("right-sidebar-subagents.png") });
  await expect(tree.getByText("Review authentication", { exact: true })).toHaveCount(1);
  await sidebar.getByRole("tab", { name: "Changes", exact: true }).click();
  await sidebar.getByRole("tab", { name: "Subagents", exact: true }).click();
  await expect(side.locator(".message-content")).toHaveText("Live nested update");
  await page.evaluate(() => window.composerFixture.openConversation("nested"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Check tests");
  await expect(tree.getByText("Parent conversation", { exact: true })).toBeVisible();
  await expect(tree.getByText("Failed review", { exact: true })).toBeVisible();
});

for (const width of [420, 1440]) {
  test(`right sidebar fits and toggles with icons at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url + "?composer");
    await page.getByRole("button", { name: "Show right sidebar", exact: true }).click();
    const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
    await sidebar.getByRole("tab", { name: "Subagents", exact: true }).click();
    await expect(sidebar.getByText("No subagents yet.")).toBeVisible();
    expect(await sidebar.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      false,
    );
    await expect(
      sidebar.getByRole("button", { name: "Hide right sidebar" }).locator("svg"),
    ).toBeVisible();
    await sidebar.getByRole("button", { name: "Hide right sidebar" }).click();
    await expect(sidebar).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Show right sidebar" }).locator("svg"),
    ).toBeVisible();
  });
}

test("Changes scrolls continuously across files and file selection jumps to a diff", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  const diffs = sidebar.locator(".changes-diffs");
  await expect(
    diffs.getByRole("region", { name: "src/nested/first.ts", exact: true }),
  ).toContainText("uncommitted src/nested/first.ts line 0");
  const mainScroll = await page
    .locator(".main-conversation .conversation-scroll")
    .evaluate((e) => e.scrollTop);
  const firstRow = tree.getByTitle("src/nested/first.ts", { exact: true });
  const secondRow = tree.getByTitle("src/second.ts", { exact: true });
  await expect(firstRow).toHaveAttribute("aria-pressed", "true");
  await secondRow.click();
  const second = diffs.getByRole("region", { name: "src/second.ts", exact: true });
  await expect(second).toContainText("src/second.ts line 0");
  await expect
    .poll(async () => {
      const a = await second.boundingBox();
      const b = await diffs.boundingBox();
      return Math.abs(a!.y - b!.y);
    })
    .toBeLessThan(5);
  const scroll = diffs.locator(".changes-diff-scroll");
  await expect(secondRow).toHaveAttribute("aria-pressed", "true");
  await scroll.evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  await expect(diffs.getByRole("region", { name: "last.ts", exact: true })).toContainText(
    "last.ts line 44",
  );
  await expect(tree.getByTitle("last.ts", { exact: true })).toHaveAttribute("aria-pressed", "true");
  await scroll.evaluate((e) => (e.scrollTop = 0));
  await expect(firstRow).toHaveAttribute("aria-pressed", "true");
  await expect(secondRow).toBeFocused();
  expect(
    await page.locator(".main-conversation .conversation-scroll").evaluate((e) => e.scrollTop),
  ).toBe(mainScroll);
  const separator = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const box = (await separator.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x - 220, box.y + 80);
  await page.mouse.up();
  expect((await tree.boundingBox())!.x).toBeGreaterThan((await diffs.boundingBox())!.x);
  await page.screenshot({ path: test.info().outputPath("right-sidebar-changes.png") });
  await chooseDropdown(
    page,
    sidebar.getByRole("combobox", { name: "Change comparison" }),
    "branch",
  );
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.changeModes.at(-1)))
    .toBe("branch");
  await chooseDropdown(
    page,
    sidebar.getByRole("combobox", { name: "Change comparison" }),
    "unpushed",
  );
  await expect(sidebar.getByText("origin/feature", { exact: true })).toBeVisible();
});

test("Changes keeps comparison and counts in the tree and adapts to the diff pane width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  await expect(tree.getByRole("combobox", { name: "Change comparison" })).toBeVisible();
  const file = tree.getByTitle("src/nested/first.ts", { exact: true });
  await expect(file.locator(".changes-additions")).toHaveText("+45");
  await expect(file.locator(".changes-deletions")).toHaveText("−45");
  expect(
    await file.locator(".changes-additions").evaluate((e) => getComputedStyle(e).color),
  ).not.toBe(await file.locator(".changes-deletions").evaluate((e) => getComputedStyle(e).color));
  const folder = tree.locator(".changes-folder").first();
  const guide = await folder.locator(":scope > .collapse-grid").evaluate((el) => {
    const style = getComputedStyle(el, "::before");
    return { left: el.getBoundingClientRect().left + parseFloat(style.left), width: style.width };
  });
  const chevron = (await folder.locator(":scope > summary svg").boundingBox())!;
  expect(guide.width).toBe("1px");
  expect(Math.abs(guide.left - (chevron.x + chevron.width / 2))).toBeLessThan(2);
  const first = sidebar.getByRole("region", { name: "src/nested/first.ts", exact: true });
  await expect(first.locator('[data-diff-type="single"]')).toBeVisible();
  const geometry = await first.locator(".change-file-header").evaluate((e) => {
    const scroll = e.closest(".changes-diff-scroll")!;
    return {
      top: e.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
      right: scroll.getBoundingClientRect().right - e.getBoundingClientRect().right,
    };
  });
  expect(Math.abs(geometry.top)).toBeLessThan(1);
  const fileHeaderHeight = (await first.locator(".change-file-header").boundingBox())!.height;
  const scopeHeaderHeight = (await tree.locator(".changes-comparison").boundingBox())!.height;
  expect(scopeHeaderHeight).toBe(fileHeaderHeight);
  expect(Math.abs(geometry.right)).toBeLessThan(1);
  await expect(
    first.locator('[data-column-number][data-line-type="change-deletion"]').first(),
  ).toHaveText("1");
  await expect(
    first.locator('[data-line][data-line-type="change-deletion"]').first(),
  ).toContainText("before src/nested/first.ts line 0");
  const separator = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const box = (await separator.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x - 220, box.y + 80);
  await page.mouse.up();
  await expect(first.locator('[data-diff-type="split"]')).toBeVisible();
  await expect(first.locator("[data-code][data-deletions] [data-line]").first()).toContainText(
    "before src/nested/first.ts line 0",
  );
  await expect(first.locator("[data-code][data-additions] [data-line]").first()).toContainText(
    "uncommitted src/nested/first.ts line 0",
  );
  await expect(first.locator('[data-column-number="1"]')).toHaveCount(2);
  await expect(first.locator("[data-code][data-additions] [data-line]").first()).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("changes-library-split.png") });
  await separator.press("ArrowRight");
  // The window has not changed; shrinking only the panel must return to unified.
  for (let i = 0; i < 10; i++) await separator.press("ArrowRight");
  await expect(first.locator('[data-diff-type="single"]')).toBeVisible();
  await tree.getByTitle("src/second.ts", { exact: true }).click();
  const second = sidebar.getByRole("region", { name: "src/second.ts", exact: true });
  await expect(
    second.locator('[data-line][data-line-type="change-addition"]').first(),
  ).toContainText("line 0");
  await expect(second).toBeInViewport();
});

test("right sidebar expands beyond 900px and keeps file guides vertical and full length", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2200, height: 900 });
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const separator = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const box = (await separator.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(0, box.y + 80);
  await page.mouse.up();
  expect((await sidebar.boundingBox())!.width).toBeGreaterThan(1400);
  expect((await page.locator(".main-conversation").boundingBox())!.width).toBeGreaterThanOrEqual(
    319,
  );
  const children = sidebar.locator(".changes-folder > .collapse-grid").first();
  await expect(children).toBeVisible();
  const guides = await children.evaluate((e) => ({
    height: e.clientHeight,
    guide: parseFloat(getComputedStyle(e, "::before").height),
    horizontal: getComputedStyle(e.firstElementChild!, "::after").content,
  }));
  expect(guides.guide).toBeGreaterThanOrEqual(guides.height);
  expect(guides.horizontal).toBe("none");
  await page.screenshot({ path: test.info().outputPath("wide-sidebar-vertical-guides.png") });
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeLessThan(900);
  expect((await page.locator(".main-conversation").boundingBox())!.width).toBeGreaterThanOrEqual(
    319,
  );
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`Changes folders animate collapse and reopen with ${reducedMotion} motion`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto(url + "?composer");
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    const tree = page.getByRole("navigation", { name: "Changed files" });
    const folder = tree.locator(".changes-folder").first();
    const grid = folder.locator(":scope > .collapse-grid");
    const file = tree.getByTitle("src/nested/first.ts", { exact: true });
    await expect(file).toBeVisible();
    await expect(grid).toHaveCSS("transition-duration", "0s");
    if (reducedMotion === "no-preference") {
      await folder.evaluate(
        (element) =>
          new Promise<void>((resolve) => {
            const grid = element.querySelector<HTMLElement>(":scope > .collapse-grid")!;
            grid.addEventListener("transitionrun", function onTransition(event) {
              if (event.target !== grid || event.propertyName !== "grid-template-rows") return;
              grid.removeEventListener("transitionrun", onTransition);
              resolve();
            });
            element.querySelector<HTMLElement>("summary")!.click();
          }),
      );
    } else {
      await expect(grid).toHaveCSS("transition-duration", "0s");
      await folder.locator(":scope > summary").click();
    }
    await expect
      .poll(() => grid.evaluate((element) => element.getBoundingClientRect().height))
      .toBe(0);
    await expect(file).toBeHidden();
    await folder.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
    await expect(file).toBeVisible();
    await expect(folder).toHaveAttribute("open", "");
    await folder.evaluate((element: HTMLDetailsElement) => {
      element.open = false;
    });
    await expect(file).toBeHidden();
    await expect(grid).toHaveCSS("transition-duration", "0s");
  });
}

test("Changes file headers show metadata and collapse independently through keyboard and tree jumps", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const first = sidebar.getByRole("region", { name: "src/nested/first.ts", exact: true });
  const header = first.locator(".change-file-header");
  await expect(first.locator("[data-line]").first()).toBeVisible();
  await expect(header.locator(".changes-additions")).toHaveText("+45");
  await expect(header.locator(".changes-deletions")).toHaveText("−45");
  await expect(header.locator(".muted").first()).toHaveText("M");
  const reads = await page.evaluate(() => window.composerFixture.changeModes.length);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(first.locator("[data-line]")).toHaveCount(0);
  await expect.poll(async () => (await first.boundingBox())!.height).toBe(45);
  const next = sidebar.getByRole("region", { name: "src/second.ts", exact: true });
  await expect(next.locator(".change-file-header")).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.changeModes.length))
    .toBeGreaterThan(reads);
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.focus();
  await page.keyboard.press("Enter");
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(first.locator("[data-line]").first()).toBeVisible();
  await header.focus();
  await page.keyboard.press("Space");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await sidebar
    .getByRole("navigation", { name: "Changed files" })
    .getByTitle("src/nested/first.ts", { exact: true })
    .click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(first.locator("[data-line]").first()).toBeVisible();
});

test("diff context menu persists word wrap and line numbers across reopening and reload", async ({
  playwright,
}) => {
  const browser = await playwright.chromium.launch({
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  try {
    const page = await browser.newPage();
    await page.goto(url + "?composer");
    await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
    await page.evaluate(() => window.composerFixture.showLongLineChanges());
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
    const code = sidebar.locator('[data-line][data-line-type="change-deletion"]').first();
    const gutter = sidebar
      .locator('[data-column-number][data-line-type="change-deletion"] [data-line-number-content]')
      .first();
    await expect(code).toContainText("before before");
    // Tokenization can replace the initial plain-text row between paints.
    const lineHeight = () =>
      code.evaluateAll(([row]) => row?.getBoundingClientRect().height || undefined);
    await expect.poll(lineHeight).toBeGreaterThan(40);
    await expect(gutter).toBeVisible();
    await code.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Diff display options" });
    await expect(menu.getByRole("menuitemcheckbox", { name: "Word wrap" })).toBeChecked();
    await expect(menu.getByRole("menuitemcheckbox", { name: "Line numbers" })).toBeChecked();
    await menu.getByRole("menuitemcheckbox", { name: "Word wrap" }).click();
    await expect(sidebar.locator('[data-overflow="scroll"]').first()).toBeVisible();
    await expect.poll(lineHeight).toBeLessThanOrEqual(40);
    const horizontal = await code.evaluate((line) => {
      const column = line.closest<HTMLElement>("[data-code]")!;
      column.scrollLeft = 200;
      return {
        overflow: column.scrollWidth > column.clientWidth,
        scrollLeft: column.scrollLeft,
        allocatedHeight: column.offsetHeight - column.clientHeight,
      };
    });
    await sidebar.screenshot({ path: test.info().outputPath("horizontal-scrollbar.png") });
    expect(horizontal.overflow).toBe(true);
    expect(horizontal.scrollLeft).toBeGreaterThan(0);
    expect(horizontal.allocatedHeight).toBeGreaterThan(0);
    const themeColors = new Set<string>();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const colors = await code.evaluate((line) =>
        [
          line.closest("[data-code]")!,
          ...document.querySelectorAll(
            ".conversation-list, .conversation-scroll, .changes-file-list, .changes-diff-scroll",
          ),
        ].map((el) => {
          const { scrollbarColor, scrollbarWidth } = getComputedStyle(el);
          return { scrollbarColor, scrollbarWidth };
        }),
      );
      expect(new Set(colors.map((s) => s.scrollbarWidth))).toEqual(new Set(["thin"]));
      expect(new Set(colors.map((s) => s.scrollbarColor)).size).toBe(1);
      expect(colors[0]!.scrollbarColor).not.toBe("auto");
      themeColors.add(colors[0]!.scrollbarColor);
    }
    expect(themeColors.size).toBe(2);
    await code.click({ button: "right" });
    await menu.getByRole("menuitemcheckbox", { name: "Line numbers" }).click();
    await expect(gutter).toBeHidden();
    await page.getByRole("button", { name: "Hide right sidebar" }).click();
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    await expect(sidebar.locator('[data-overflow="scroll"]').first()).toBeVisible();
    await expect(gutter).toBeHidden();
    await page.reload();
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    await expect(sidebar.locator('[data-overflow="scroll"]').first()).toBeVisible();
    await expect(sidebar.locator("[data-line-number-content]").first()).toBeHidden();
    await sidebar.locator("[data-line]").first().click({ button: "right" });
    await expect(menu.getByRole("menuitemcheckbox", { name: "Word wrap" })).not.toBeChecked();
    await expect(menu.getByRole("menuitemcheckbox", { name: "Line numbers" })).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await sidebar.locator("[data-line]").first().click({ button: "right" });
    await page.keyboard.press("w");
    await expect(menu.getByRole("menuitemcheckbox", { name: "Word wrap" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(sidebar.locator('[data-overflow="wrap"]').first()).toBeVisible();
    await sidebar.locator("[data-line]").first().click({ button: "right" });
    await menu.getByRole("menuitemcheckbox", { name: "Line numbers" }).click();
    await expect(sidebar.locator("[data-line-number-content]").first()).toBeVisible();
  } finally {
    await browser.close();
  }
});

test("hunk metadata stays readable across diff layouts and horizontal scrolling", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLongLineChanges());
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const metadata = sidebar.locator(
    '[data-gutter] [data-separator="metadata"] [data-separator-wrapper]:visible',
  );
  const inspect = () =>
    metadata.evaluate((element) => {
      const range = document.createRange();
      range.setStart(element.firstChild!, 0);
      range.setEnd(element.firstChild!, 2);
      const glyphs = range.getBoundingClientRect();
      const label = element.getBoundingClientRect();
      const pane = element.closest<HTMLElement>("[data-code]")!;
      const pre = element.closest<HTMLElement>("[data-diff]")!;
      const viewport = getComputedStyle(pane).display === "contents" ? pre : pane;
      const bounds = viewport.getBoundingClientRect();
      const root = element.getRootNode() as ShadowRoot;
      const hit = root.elementFromPoint(glyphs.x + glyphs.width / 2, glyphs.y + glyphs.height / 2);
      const far = root.elementFromPoint(label.right - 12, label.y + label.height / 2);
      return {
        text: element.textContent,
        left: glyphs.left - bounds.left,
        labelLeft: label.left - bounds.left,
        width: label.width,
        viewport: viewport.clientWidth,
        visible: hit === element || element.contains(hit),
        continuous: far === element || element.contains(far),
      };
    });
  for (const width of [1200, 1800]) {
    await page.setViewportSize({ width, height: 900 });
    const divider = sidebar.getByRole("separator", { name: "Resize right sidebar" });
    await expect
      .poll(() =>
        divider.evaluate(
          (element) =>
            Number(element.getAttribute("aria-valuemax")) ===
            Math.max(320, element.closest(".right-sidebar-layout")!.clientWidth - 320),
        ),
      )
      .toBe(true);
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(0, box.y + 80);
    await page.mouse.up();
    await expect(
      sidebar.locator(`[data-diff-type="${width === 1800 ? "split" : "single"}"]`),
    ).toBeVisible();
    for (const wrap of [true, false]) {
      await sidebar.locator("[data-line]").first().click({ button: "right" });
      const menu = page.getByRole("menu");
      const item = menu.getByRole("menuitemcheckbox", { name: "Word wrap" });
      if ((await item.isChecked()) !== wrap) await item.click();
      else await page.keyboard.press("Escape");
      await expect(sidebar.locator(`[data-overflow="${wrap ? "wrap" : "scroll"}"]`)).toBeVisible();
      await expect(metadata).toHaveCount(1);
      for (const scrollLeft of [0, 200]) {
        if (!wrap)
          await sidebar.locator("[data-code]").evaluateAll((elements, value) => {
            for (const element of elements) element.scrollLeft = value;
          }, scrollLeft);
        const result = await inspect();
        expect(result.text).toMatch(/^@@ -10 \+10 @@/);
        expect(result.visible).toBe(true);
        expect(result.continuous).toBe(true);
        expect(result.left).toBeGreaterThanOrEqual(0);
        expect(Math.abs(result.labelLeft)).toBeLessThan(1);
        expect(Math.abs(result.width - result.viewport)).toBeLessThan(1);
      }
    }
  }
  await page.screenshot({ path: test.info().outputPath("hunk-metadata.png") });
});

test("Changes preserves raw combined patches and unavailable counts after a file-list update", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  await expect(
    sidebar
      .getByRole("region", { name: "src/nested/first.ts", exact: true })
      .locator("[data-line]")
      .first(),
  ).toBeVisible();
  await page.evaluate(() => window.composerFixture.showCombinedChanges());
  const merged = sidebar.getByRole("region", { name: "merge.ts", exact: true });
  await expect(merged.locator(".change-patch-raw")).toContainText("++merged content");
  await expect(merged.locator(".change-file-header .muted").first()).toHaveText("U");
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  await expect(tree.getByTitle("merge.ts", { exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await tree.getByTitle("binary.dat", { exact: true }).click();
  const binary = sidebar.getByRole("region", { name: "binary.dat", exact: true });
  await expect(binary.getByTitle("Line counts unavailable", { exact: true })).toHaveText("—");
  await expect(binary.locator(".change-file-header")).toContainText("Binary file");
  await expect(tree.getByTitle("binary.dat", { exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    tree
      .getByTitle("binary.dat", { exact: true })
      .getByTitle("Line counts unavailable", { exact: true }),
  ).toHaveText("—");
  await expect(
    sidebar.getByRole("region", { name: "src/nested/first.ts", exact: true }),
  ).toHaveCount(0);
});

test("Changes distinguishes test rows and syntax-colors the patch in both themes", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  const open = page.getByRole("button", { name: "Show right sidebar" });
  await expect(open).toBeVisible();
  await page.evaluate(() =>
    window.composerFixture.showChangedPaths(["parser.test.py", "tests/parser.spec.py", "other.ts"]),
  );
  await open.click();
  const tree = page.getByRole("navigation", { name: "Changed files" });
  const testRow = tree.getByTitle("parser.test.py", { exact: true });
  const other = tree.getByTitle("tests/parser.spec.py", { exact: true });
  const folder = tree.locator("summary").filter({ hasText: "tests" });
  await expect(other).toBeVisible();
  const treeEdges = await tree.evaluate((el) => {
    const left = el.getBoundingClientRect().left + el.clientLeft;
    return { left, right: left + el.clientWidth };
  });
  let previousFaceBottom: number | undefined;
  for (const row of [folder, other, testRow]) {
    const box = (await row.boundingBox())!;
    expect(Math.abs(box.x - treeEdges.left)).toBeLessThan(1);
    expect(Math.abs(box.x + box.width - treeEdges.right)).toBeLessThan(1);
    const face = await row.evaluate((el) => {
      const style = getComputedStyle(el, "::before");
      return {
        top: parseFloat(style.top),
        bottom: parseFloat(style.bottom),
        left: parseFloat(style.left),
        right: parseFloat(style.right),
        radius: parseFloat(style.borderRadius),
      };
    });
    expect(face.left).toBeGreaterThan(0);
    expect(face.right).toBe(face.left);
    expect(face.radius).toBeGreaterThan(0);
    if (previousFaceBottom !== undefined)
      expect(box.y + face.top - previousFaceBottom).toBeCloseTo(1);
    previousFaceBottom = box.y + box.height - face.bottom;
  }
  const nameLeft = (el: Element) => el.firstElementChild!.getBoundingClientRect().left;
  expect(await other.evaluate(nameLeft)).toBeGreaterThan(await testRow.evaluate(nameLeft));
  const gutter = { position: { x: 5, y: 10 } };
  await folder.hover(gutter);
  await expect(folder).toHaveCSS("cursor", "pointer");
  await folder.click(gutter);
  await expect(other).toBeHidden();
  await folder.click(gutter);
  await other.click(gutter);
  await expect(other).toHaveAttribute("aria-pressed", "true");
  await tree.getByTitle("other.ts", { exact: true }).click();
  await expect(testRow).toHaveAttribute("aria-pressed", "false");
  await expect(other).toHaveAttribute("aria-pressed", "false");
  const color = (el: Element) => getComputedStyle(el).color;
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    expect(
      await testRow.evaluate((el) => getComputedStyle(el, "::before").backgroundColor),
    ).not.toBe(await other.evaluate((el) => getComputedStyle(el, "::before").backgroundColor));
    expect(await testRow.evaluate(color)).toBe(await other.evaluate(color));
    expect(await testRow.locator(".changes-additions").evaluate(color)).toBe(
      await other.locator(".changes-additions").evaluate(color),
    );
    const line = page
      .getByRole("region", { name: "parser.test.py", exact: true })
      .locator('[data-line-type="change-addition"][data-line]')
      .first();
    await expect(line).toHaveText('return "ok"');
    await expect
      .poll(() =>
        line
          .locator("span")
          .evaluateAll((spans) => new Set(spans.map((s) => getComputedStyle(s).color)).size),
      )
      .toBeGreaterThan(1);
  }
});

test("Changes keeps a replaced file distinct from the folder with its name", async ({ page }) => {
  await page.goto(url + "?composer");
  const open = page.getByRole("button", { name: "Show right sidebar" });
  await expect(open).toBeVisible();
  await page.evaluate(() => window.composerFixture.showChangedPaths(["foo", "foo/bar"]));
  await open.click();
  const tree = page.getByRole("navigation", { name: "Changed files" });
  const folder = tree.locator("summary").filter({ hasText: "foo" });
  const file = tree.getByTitle("foo", { exact: true });
  await folder.click();
  await expect(tree.getByTitle("foo/bar", { exact: true })).toBeHidden();
  await file.click();
  await expect(file).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => window.composerFixture.showChangedPaths(["new/item", "foo"]));
  await expect(tree.getByTitle("new/item", { exact: true })).toBeVisible();
  await expect(folder).toHaveCount(0);
  await expect(file).toHaveCount(1);
});

test("Changes renders literal filename headers and preserves missing-newline information", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showChangedPaths(['odd\n@@bad".ts']));
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  await expect(sidebar.locator('[data-line][data-line-type="change-addition"]')).toHaveText(
    "literal content",
  );
  await expect(
    sidebar.locator('[data-column-number][data-line-type="change-addition"]'),
  ).toHaveText("1");
  await expect(sidebar.locator("[data-no-newline]")).toBeVisible();
  const name = sidebar
    .getByRole("navigation", { name: "Changed files" })
    .locator(".changes-file > span:first-child");
  await expect(name).toHaveCSS("white-space", "nowrap");
  await expect(name).toHaveCSS("text-overflow", "ellipsis");
  await expect(name).toHaveCSS("overflow", "hidden");
});

test.describe("scaled split diff", () => {
  test.use({ deviceScaleFactor: 1.25, viewport: { width: 1800, height: 900 } });
  test("sticky filename covers the first visible pixel row", async ({ page }) => {
    await page.goto(url + "?composer");
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
    await sidebar.evaluate((e) => e.style.setProperty("--right-sidebar-width", "1100px"));
    const first = sidebar.getByRole("region", { name: "src/nested/first.ts", exact: true });
    await expect(first.locator('[data-diff-type="split"]')).toBeVisible();
    await expect(first.locator("[data-line]").first()).toContainText("src/nested/first.ts");
    const scroll = sidebar.locator(".changes-diff-scroll");
    const header = first.locator(".change-file-header");
    const { x, y } = (await scroll.boundingBox())!;
    const sample = (row: number) =>
      page.screenshot({ clip: { x: x + 150, y: row, width: 8, height: 1 } });
    // Four consecutive CSS pixels exercise every device-pixel phase at 125%.
    for (const position of [113, 114, 115, 116]) {
      await scroll.evaluate((e, top) => (e.scrollTop = top), position);
      expect((await header.boundingBox())!.y).toBe(y);
      // The first visible row must be as opaque as the interior of the same header.
      expect((await sample(y)).equals(await sample(y + 4)), `scrollTop ${position}`).toBe(true);
    }
  });
});

test("file jumps remain anchored after a delayed huge diff and file headers stay sticky", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showDelayedChanges());
  const start = await page.evaluate(() => performance.now());
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  const scroll = sidebar.locator(".changes-diff-scroll");
  const target = sidebar.getByRole("region", { name: "target.ts", exact: true });
  await expect(target.locator("[data-line]").first()).toContainText("before target.ts line 0");
  await tree.getByTitle("target.ts", { exact: true }).click();
  const offset = () =>
    target
      .locator(".change-file-header")
      .evaluate(
        (e) =>
          e.getBoundingClientRect().top -
          e.closest(".changes-diff-scroll")!.getBoundingClientRect().top,
      );
  await expect.poll(offset).toBeLessThan(2);
  await page.evaluate(() => window.composerFixture.releaseLargeDiff());
  await expect.poll(() => scroll.evaluate((e) => e.scrollTop)).toBeGreaterThan(100000);
  await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
  expect(await scroll.locator("[data-line]").count()).toBeLessThan(1000);
  await scroll.evaluate((e) => {
    e.scrollTop += 300;
  });
  await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
  const divider = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x - 250, box.y + 80);
  await page.mouse.up();
  await expect(target.locator('[data-diff-type="split"]')).toBeVisible();
  await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
  await tree.getByTitle("last.ts", { exact: true }).click();
  await tree.getByTitle("target.ts", { exact: true }).click();
  await expect(target.locator(".change-file-header")).not.toContainText("Loading");
  await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
  await test.info().attach("codeview-timing", {
    body: JSON.stringify({
      scenarioMs: (await page.evaluate(() => performance.now())) - start,
      renderedLines: await scroll.locator("[data-line]").count(),
    }),
    contentType: "application/json",
  });
  await page.screenshot({ path: test.info().outputPath("codeview-sticky-anchored.png") });
});

for (const split of [false, true]) {
  test(`diff text can be selected and copied without gutters in ${split ? "split" : "inline"} view`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width: 1800, height: 900 });
    await page.goto(url + "?composer");
    await page.getByRole("button", { name: "Show right sidebar" }).click();
    const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
    const first = sidebar.getByRole("region", { name: "src/nested/first.ts", exact: true });
    if (split) {
      const divider = sidebar.getByRole("separator", { name: "Resize right sidebar" });
      const box = (await divider.boundingBox())!;
      await page.mouse.move(box.x + 2, box.y + 80);
      await page.mouse.down();
      await page.mouse.move(box.x - 250, box.y + 80);
      await page.mouse.up();
    }
    await expect(first.locator(`[data-diff-type="${split ? "split" : "single"}"]`)).toBeVisible();
    const line = (number: number) =>
      first.locator(`[data-line="${number}"][data-line-type="change-addition"]`);
    await sidebar.locator(".changes-diff-scroll").evaluate(
      (e, top) => {
        e.scrollTop = top;
      },
      split ? 0 : 600,
    );
    await expect(line(1)).toBeInViewport();
    await expect(line(2)).toBeInViewport();
    const a = (await line(1).boundingBox())!;
    const b = (await line(2).boundingBox())!;
    await page.mouse.move(a.x + 1, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 300, b.y + b.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.press("Control+c");
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("uncommitted src/nested/first.ts line 0");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain("uncommitted src/nested/first.ts line 1");
    expect(copied).not.toContain("before");
    expect(copied).not.toMatch(/^\d+$/m);
  });
}

test("stacked file tree height resizes and persists across comparison and layout changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  const resize = sidebar.getByRole("separator", { name: "Resize changed file tree" });
  await expect(tree.getByTitle("src/nested/first.ts", { exact: true })).toBeVisible();
  const before = (await tree.boundingBox())!.height;
  const box = (await resize.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 102);
  await page.mouse.up();
  await expect.poll(async () => (await tree.boundingBox())!.height).toBeGreaterThan(before + 90);
  await resize.press("ArrowDown");
  const height = (await tree.boundingBox())!.height;
  await chooseDropdown(page, tree.getByRole("combobox", { name: "Change comparison" }), "branch");
  await expect
    .poll(async () => Math.abs((await tree.boundingBox())!.height - height))
    .toBeLessThan(2);
  const sideResize = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const sideBox = (await sideResize.boundingBox())!;
  await page.mouse.move(sideBox.x + 2, sideBox.y + 80);
  await page.mouse.down();
  await page.mouse.move(0, sideBox.y + 80);
  await page.mouse.up();
  await expect(resize).toHaveAttribute("aria-orientation", "vertical");
  expect((await tree.boundingBox())!.height).toBeGreaterThan(height);
  expect((await tree.boundingBox())!.width).toBe(240);
  await expect(resize).toHaveAttribute("aria-valuemin", "180");
  const minimumBox = (await resize.boundingBox())!;
  await page.mouse.move(minimumBox.x + 2, minimumBox.y + 80);
  await page.mouse.down();
  await page.mouse.move(minimumBox.x + 500, minimumBox.y + 80);
  await page.mouse.up();
  await expect.poll(async () => (await tree.boundingBox())!.width).toBe(180);
  const width = (await tree.boundingBox())!.width;
  const treeBox = (await resize.boundingBox())!;
  await page.mouse.move(treeBox.x + 2, treeBox.y + 80);
  await page.mouse.down();
  await page.mouse.move(treeBox.x - 60, treeBox.y + 80);
  await page.mouse.up();
  await expect.poll(async () => (await tree.boundingBox())!.width).toBeGreaterThan(width + 50);
  await resize.press("ArrowLeft");
  const expandedWidth = (await tree.boundingBox())!.width;
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(resize).toHaveAttribute("aria-orientation", "horizontal");
  await expect
    .poll(async () => Math.abs((await tree.boundingBox())!.height - height))
    .toBeLessThan(2);
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect(resize).toHaveAttribute("aria-orientation", "vertical");
  await expect
    .poll(async () => Math.abs((await tree.boundingBox())!.width - expandedWidth))
    .toBeLessThan(2);
  await page.getByRole("button", { name: "Hide right sidebar" }).click();
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  await expect(resize).toHaveAttribute("aria-orientation", "vertical");
  await expect
    .poll(async () => Math.abs((await tree.boundingBox())!.width - expandedWidth))
    .toBeLessThan(2);
});

test("sidebar and file-tree widths are remembered per root conversation until reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(url + "?composer");
  const show = page.getByRole("button", { name: "Show right sidebar", exact: true });
  await expect(show).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.showSubagents();
    window.composerFixture.seedSidebar();
  });
  await show.click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const panelResize = sidebar.getByRole("separator", { name: "Resize right sidebar" });
  const treeResize = sidebar.getByRole("separator", { name: "Resize changed file tree" });
  await expect(panelResize).toHaveAttribute("aria-valuenow", "720");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "240");
  await panelResize.press("ArrowLeft");
  await treeResize.press("ArrowLeft");
  await expect(panelResize).toHaveAttribute("aria-valuenow", "730");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "250");
  await page.evaluate(() => window.composerFixture.openConversation("sidebar-0-0"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Chat 0-0");
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "720");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "240");
  await panelResize.press("ArrowLeft");
  await panelResize.press("ArrowLeft");
  await treeResize.press("ArrowLeft");
  await treeResize.press("ArrowLeft");
  await expect(panelResize).toHaveAttribute("aria-valuenow", "740");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "260");
  await page.evaluate(() => window.composerFixture.openConversation("fixture"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Parent conversation");
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "730");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "250");
  expect((await sidebar.boundingBox())!.width).toBe(730);
  expect(
    (await sidebar.getByRole("navigation", { name: "Changed files" }).boundingBox())!.width,
  ).toBe(250);
  await page.evaluate(() => window.composerFixture.openConversation("nested"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Check tests");
  await expect(panelResize).toHaveAttribute("aria-valuenow", "730");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "250");
  await page.evaluate(() => window.composerFixture.openConversation("sidebar-0-0"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Chat 0-0");
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "740");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "260");
  await page.evaluate(() => window.composerFixture.recreateRouter());
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "740");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "260");
  await page.evaluate(() => {
    window.composerFixture.switchSidebarScope("another-host");
    window.composerFixture.recreateRouter();
  });
  // A new host has its own landing page, not the previous host's conversation.
  await page.locator(".sidebar-recents").getByRole("link", { name: "Chat 0-0" }).click();
  await expect(page.locator(".main-conversation h1")).toHaveText("Chat 0-0");
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "720");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "240");
  await panelResize.press("ArrowLeft");
  await treeResize.press("ArrowLeft");
  await page.evaluate(() => {
    window.composerFixture.switchSidebarScope("composer-fixture");
    window.composerFixture.recreateRouter();
  });
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "740");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "260");
  await page.evaluate(() => window.composerFixture.openConversation("fixture"));
  await expect(page.locator(".main-conversation h1")).toHaveText("Parent conversation");
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "730");
  await page.reload();
  await show.click();
  await expect(panelResize).toHaveAttribute("aria-valuenow", "720");
  await expect(treeResize).toHaveAttribute("aria-valuenow", "240");
});

test("file-list polling lets slow diff reads finish and preserves the diff position across tabs", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.holdDiffs = true;
  });
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  await expect(sidebar.getByText("Loading diff…").first()).toBeVisible();
  await page.clock.runFor(6000);
  expect(await page.evaluate(() => window.composerFixture.diffAborts)).toBe(0);
  await page.evaluate(() => window.composerFixture.releaseDiffs());
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  await tree.getByTitle("src/second.ts", { exact: true }).click();
  const second = sidebar.getByRole("region", { name: "src/second.ts", exact: true });
  await expect(second).toContainText("line 0");
  const scroll = sidebar.locator(".changes-diff-scroll");
  const top = await scroll.evaluate((e) => e.scrollTop);
  await sidebar.getByRole("tab", { name: "Subagents", exact: true }).click();
  await sidebar.getByRole("tab", { name: "Changes", exact: true }).click();
  await expect.poll(() => scroll.evaluate((e) => e.scrollTop)).toBe(top);
});

test("continuous Changes scrolling loads the next file page", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showManyChanges());
  await page.getByRole("button", { name: "Show right sidebar" }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  const tree = sidebar.getByRole("navigation", { name: "Changed files" });
  await expect(tree.getByTitle("files/199.ts", { exact: true })).toBeAttached();
  await tree.evaluate((e) => {
    e.scrollTop = 500;
  });
  const sticky = await tree
    .locator(".changes-comparison")
    .evaluate((e) => e.getBoundingClientRect().top - e.parentElement!.getBoundingClientRect().top);
  expect(Math.abs(sticky)).toBeLessThan(1);
  await expect(tree.getByRole("combobox", { name: "Change comparison" })).toBeVisible();
  const scroll = sidebar.locator(".changes-diff-scroll");
  await scroll.evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  const last = tree.getByTitle("files/204.ts", { exact: true });
  await expect(last).toBeAttached();
  await last.click();
  await expect(sidebar.getByRole("region", { name: "files/204.ts", exact: true })).toContainText(
    "files/204.ts line 0",
  );
});

test("the collapsed Activities bar leaves the transcript in place when it comes and goes", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups(30));
  const message = page.locator(".user-text").filter({ hasText: /^Following message 29$/ });
  await expect(message).toBeVisible();
  await expect.poll(() => gap(page)).toBeLessThan(12);
  const dock = page.locator(".conversation-dock");
  const before = (await message.boundingBox())!.y;
  const height = (await dock.boundingBox())!.height;
  const activities = page.locator(".activities");
  const slot = activities.locator("..");
  await expect(dock.locator(".conversation-dock-content")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );

  await page.evaluate(() => window.composerFixture.showMultipleActivities());
  await expect(activities).toBeVisible();
  await expect(slot).toHaveCSS("border-top-style", "solid");
  await expect(slot).toHaveCSS("border-left-style", "solid");
  await expect(slot).toHaveCSS("border-right-style", "solid");
  expect((await dock.boundingBox())!.height).toBe(height);
  expect((await message.boundingBox())!.y).toBeCloseTo(before, 0);
  const collapsed = (await slot.boundingBox())!;
  const composer = (await page.locator(".composer").boundingBox())!;
  expect(collapsed.width).toBeLessThan(composer.width);
  expect(collapsed.y + collapsed.height).toBeCloseTo(composer.y, 0);
  const lastMessage = (await message.boundingBox())!;
  expect(lastMessage.y + lastMessage.height).toBeLessThanOrEqual(collapsed.y);

  await activities.locator("summary").first().click();
  await expect
    .poll(async () => (await slot.boundingBox())!.height)
    .toBeGreaterThan(collapsed.height);
  await slot.evaluate((element) =>
    Promise.allSettled(element.getAnimations({ subtree: true }).map((motion) => motion.finished)),
  );
  expect((await dock.boundingBox())!.height).toBe(height);
  expect((await message.boundingBox())!.y).toBeCloseTo(before, 0);

  await page.evaluate(() => window.composerFixture.finishActivity());
  await expect(activities).toHaveCount(0);
  expect((await dock.boundingBox())!.height).toBe(height);
  expect((await message.boundingBox())!.y).toBeCloseTo(before, 0);
});

test("activities expand exclusively and have a compact Stop control beside running", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showMultipleActivities());
  await page.locator(".activities > summary").click();
  const activities = page.locator(".activity");
  const first = activities.nth(0);
  const second = activities.nth(1);
  await first.locator(":scope > summary").click();
  await expect(first).toHaveAttribute("open", "");
  await second.locator(":scope > summary").click();
  await expect(second).toHaveAttribute("open", "");
  await expect(first).not.toHaveAttribute("open", "");
  const stop = first.getByRole("button", { name: "Stop activity", exact: true });
  const running = first.getByText("running", { exact: true });
  await expect
    .poll(() =>
      page
        .locator(".activities")
        .evaluate((element) =>
          element
            .getAnimations({ subtree: true })
            .some((animation) => animation.playState === "running"),
        ),
    )
    .toBe(false);
  const control = await stop.boundingBox();
  const label = await running.boundingBox();
  expect(control!.width).toBeLessThanOrEqual(18);
  expect(control!.height).toBeLessThanOrEqual(18);
  expect(control!.x).toBeGreaterThanOrEqual(label!.x + label!.width);
  expect(Math.abs(control!.y + control!.height / 2 - label!.y - label!.height / 2)).toBeLessThan(2);
  await stop.click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.activityKills))
    .toEqual(["first"]);
  await expect(first).not.toHaveAttribute("open", "");
  await expect(second).toHaveAttribute("open", "");
});

test("expanded Activities stay below the conversation header in a short window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 500 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("Long draft\n".repeat(60));
  await page.evaluate(() => {
    window.composerFixture.showQuestions();
    window.composerFixture.showMultipleActivities();
    window.composerFixture.peekOutput = "Activity output\n".repeat(40);
  });
  const activities = page.locator(".activities");
  await activities.locator(":scope > summary").click();
  const first = activities.locator(".activity").first();
  await first.locator(":scope > summary").click();
  await expect(first.locator("pre")).toContainText("Activity output");
  const header = (await page.locator(".conversation-header").boundingBox())!;
  expect((await activities.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
  await first.getByRole("button", { name: "Stop activity" }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.activityKills))
    .toEqual(["first"]);
});

test("activity refresh stops when the connection closes while the conversation stays visible", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => window.composerFixture.showToolsAndActivities());
  await expect.poll(() => page.evaluate(() => window.composerFixture.peekCalls)).toBe(1);
  await page.locator(".activities > summary").click();
  await page.locator(".activity > summary").click();
  await page.evaluate(() => window.composerFixture.disconnect());
  await expect(page.getByRole("alert")).toContainText("Disconnected fixture");
  await expect(page.getByRole("button", { name: "Stop activity", exact: true })).toBeDisabled();
  await page.clock.runFor(3000);
  expect(await page.evaluate(() => window.composerFixture.peekCalls)).toBe(1);
});

test("custom tool previews hide successful details and feedback stays on assistant text", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar" })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showPreviewTools());
  await page.locator(".tool-group").click();
  const openTool = async (path: string) => {
    const tool = page.getByTestId("tool-call").filter({ hasText: path });
    await tool.locator(":scope > summary").click();
    await expect(tool.locator(".message-actions")).toHaveCount(0);
    return tool;
  };
  for (const path of ["good.txt", "patch.txt"]) {
    const tool = await openTool(path);
    await expect(tool.locator(".edit-diff")).toBeVisible();
    await expect(tool.getByRole("heading", { name: "Arguments", exact: true })).toHaveCount(0);
    await expect(tool.getByTestId("tool-output")).toHaveCount(0);
  }
  const failed = await openTool("broken.txt");
  await expect(failed.getByRole("heading", { name: "Arguments", exact: true })).toBeVisible();
  await expect(failed.getByTestId("tool-output")).toHaveText("Replacement failed");
  const read = await openTool("read.txt");
  await expect(read.getByRole("heading", { name: "Arguments", exact: true })).toBeVisible();
  await expect(read.getByTestId("tool-output")).toHaveText("Read content");
  const malformed = await openTool("malformed.txt");
  await expect(malformed.getByTestId("tool-output")).toHaveText("Historical output");
  const reasoning = page.locator(".reasoning");
  await reasoning.locator(":scope > summary").click();
  await expect(reasoning.locator("p")).toHaveText("Checking the edits");
  await expect(reasoning.locator(".message-actions")).toHaveCount(0);
  await expect(page.locator(".tool .feedback-controls, .reasoning .feedback-controls")).toHaveCount(
    0,
  );
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.getByTestId("assistant-message").locator(".feedback-controls")).toHaveCount(1);
});

test("long tool groups mount only call previews and the details actually opened", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLongToolRun());
  const group = page.locator(".tool-group-container");
  const toggle = group.locator(".tool-group");
  const tail = page.getByLabel("Recent work");
  await expect(toggle).toHaveText("Edited 100 files");
  await expect(group.getByTestId("tool-call")).toHaveCount(5);
  await expect(group.locator(".edit-diff span")).toHaveCount(0);
  await expect(tail.getByTestId("tool-call")).toHaveCount(5);
  await expect(tail.getByTestId("tool-call").first().locator(":scope > summary")).toBeVisible();
  await tail
    .getByTestId("tool-call")
    .first()
    .evaluate((row) => row.setAttribute("data-tail-row", "kept"));
  await toggle.click();
  await expect(group.getByTestId("tool-call")).toHaveCount(100);
  await expect(tail).toHaveCount(0);
  await expect(page.locator('[data-tail-row="kept"]')).toHaveCount(1);
  await expect(group.getByTestId("tool-output")).toHaveCount(0);
  await expect(group.locator(".edit-diff span")).toHaveCount(0);
  const first = group.getByTestId("tool-call").first();
  await first.locator(":scope > summary").click();
  await expect(first.getByTestId("tool-output")).toHaveCount(0);
  await expect(first.getByRole("heading", { name: "Arguments", exact: true })).toHaveCount(0);
  await expect(first.locator(".edit-diff span")).toHaveCount(1001);
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  expect(await first.locator(".edit-diff").evaluate((e) => getComputedStyle(e).color)).toBe(
    await first.locator(".edit-diff").evaluate((e) => getComputedStyle(e.parentElement!).color),
  );
  await expect(group.getByTestId("tool-output")).toHaveCount(0);
  await first.locator(":scope > summary").click();
  await expect(group.locator(".edit-diff span")).toHaveCount(0);
  await toggle.click();
  await expect(group.getByTestId("tool-call")).toHaveCount(5);
  await expect(tail.getByTestId("tool-call")).toHaveCount(5);
  await expect(page.locator('[data-tail-row="kept"]')).toHaveCount(1);
});

test("reasoning and tool calls share compact inline rows between messages", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => {
    window.composerFixture.showToolsAndActivities(-60_000);
    window.composerFixture.insertReasoning();
  });
  const group = page.locator(".tool-group-container");
  await expect(group).toHaveCount(1);
  await expect(group.locator(".work-group-title")).toHaveText("Working for 0 s · 2 tool calls");
  await page.clock.runFor(2000);
  await expect(group.locator(".work-group-title")).toHaveText("Working for 2 s · 2 tool calls");
  await expect(group.locator(".tool-group")).toHaveCount(0);
  await expect(group.locator(".reasoning")).not.toHaveAttribute("open");
  await expect(group.locator(".reasoning p")).toHaveCount(0);
  await expect(group.locator(".reasoning summary")).toContainText("Checking credential ownership");
  await group.locator(".reasoning summary").click();
  await expect(group.locator(".reasoning p")).toHaveText("Checking credential ownership");
  await expect(group.getByTestId("tool-call")).toHaveCount(2);
  const label = await group.locator(".reasoning > summary").boundingBox();
  const icon = await group.locator(".tool-icon").first().boundingBox();
  expect(Math.abs(icon!.x - label!.x)).toBeLessThanOrEqual(1);
  await expect(group.locator(".reasoning")).toContainText("Checking credential ownership");
  await expect(page.getByTestId("assistant-message")).toHaveText("Checking the stores");
  await page.clock.runFor(10_000);
  await page.evaluate(() => window.composerFixture.completeSteps());
  await expect(group.locator(".reasoning summary")).toContainText("Thought for 2 s");
  await expect(group.locator(".work-group-title")).toHaveText("Read 1 file");
  await page.clock.runFor(2000);
  await expect(group.locator(".work-group-title")).toHaveText("Read 1 file");
  await page.screenshot({ path: test.info().outputPath("combined-work.png") });
});

test("earlier history loads automatically without overlap and preserves the reading anchor", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedHistory());
  await expect(
    page.locator(".user-text").filter({ hasText: /^Current history 59$/ }),
  ).toBeVisible();
  const scroller = page.locator(".conversation-scroll");
  await scroller.evaluate((element) => {
    element.scrollTop = 300;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Load earlier messages", exact: true }),
  ).toHaveCount(0);
  await scroller.evaluate((element) => {
    element.scrollTop = 100;
  });
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await expect(page.locator(".earlier-history").getByRole("status")).toContainText(
    "Loading earlier messages",
  );
  // Capture one stable bubble, not a changing first rendered index or its padded span.
  const { text, before } = await scroller.evaluate((element) => {
    const anchor = [...element.querySelectorAll<HTMLElement>(".user-text")].find(
      (row) => row.getBoundingClientRect().bottom > element.getBoundingClientRect().top,
    )!;
    return { text: anchor.textContent, before: anchor.getBoundingClientRect().top };
  });
  await scroller.evaluate((element) => {
    element.dispatchEvent(new Event("scroll"));
  });
  expect(await page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  await expect(page.locator(".earlier-history")).toHaveCount(0);
  await expect
    .poll(async () =>
      Math.abs(
        (await page
          .locator(".user-text")
          .filter({ hasText: new RegExp(`^${text}$`) })
          .boundingBox())!.y - before,
      ),
    )
    .toBeLessThanOrEqual(1.5);
});

test("automatic older-history pages keep the visible bubble stable through measured updates", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedLongHistory());
  await expect(
    page.locator(".user-text").filter({ hasText: /^Current history 59$/ }),
  ).toBeVisible();
  const scroller = page.locator(".conversation-scroll");
  for (let index = 0; index < 3; index++) {
    await scroller.evaluate((element) => {
      element.scrollTop = 1000;
    });
    await expect(page.locator(".transcript-history")).not.toBeInViewport();
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect
      .poll(() => page.evaluate(() => window.composerFixture.historyCalls))
      .toBe(index + 1);
    await expect(page.locator(".earlier-history [role=status]")).toBeVisible();
    // The fetch can start before Virtuoso has committed the upward-scroll range.
    // Establish the content the reader actually approached, then sample that range.
    const firstBubble = page.locator(".user-text").filter({
      hasText: index === 0 ? /^Current history 0$/ : new RegExp(`^Page ${4 - index} message 1\\n`),
    });
    await expect(firstBubble).toBeInViewport();
    await firstBubble.evaluate((element) => element.setAttribute("data-reading-anchor", ""));
    await expectHistoryRowMeasured(page, "[data-reading-anchor]");
    const before = await beginReadingTrace(page, "[data-reading-anchor]");
    const text = await page.evaluate(
      () => (window as unknown as { readingTrace: ReadingTrace }).readingTrace.text,
    );
    await page.evaluate(() => window.composerFixture.releaseHistory());
    await expect(page.locator(".earlier-history [role=status]")).toHaveCount(0);
    const anchor = page
      .locator(".user-text")
      .filter({ has: page.getByText(text, { exact: true }) });
    await expect
      .poll(async () => Math.abs((await anchor.boundingBox())!.y - before))
      .toBeLessThanOrEqual(1.5);
    await expectReadingMeasurements(page);
    await page
      .locator("[data-reading-anchor]")
      .evaluateAll((elements) =>
        elements.forEach((el) => el.removeAttribute("data-reading-anchor")),
      );
  }
});

test("failed automatic history loading waits for an explicit retry", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.failHistory = true;
    window.composerFixture.seedHistory();
  });
  await expect(
    page.locator(".user-text").filter({ hasText: /^Current history 59$/ }),
  ).toBeVisible();
  const scroller = page.locator(".conversation-scroll");
  await scroller.evaluate((element) => {
    element.scrollTop = 300;
  });
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  const retry = page.getByRole("button", { name: "Retry loading earlier messages" });
  await expect(retry).toBeVisible();
  expect(await page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await page.evaluate(() => {
    window.composerFixture.failHistory = false;
  });
  await retry.click();
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(2);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  await expect(retry).toHaveCount(0);
});

test("collapsed history loads one page per approach or upward scroll", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedCollapsedHistory());
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  await expect(page.locator(".earlier-history")).toHaveText("Earlier messages");
  // Complete rendering/observer delivery before checking that idle did not rearm.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await page.evaluate(() => window.composerFixture.historyCalls)).toBe(1);
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
  });
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(2);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  await expect(page.locator(".earlier-history")).toHaveText("Earlier messages");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await page.evaluate(() => window.composerFixture.historyCalls)).toBe(2);
  await page.getByRole("button", { name: "Earlier messages", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => window.composerFixture.historyCalls)).toBe(3);
  await page.evaluate(() => window.composerFixture.releaseHistory());
  await expect(page.locator(".earlier-history")).toHaveCount(0);
});

test("eval boundaries keep child tools flat with right chevrons and failure-only labels", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showEval());
  const group = page.locator(".tool-group-container");
  await expect(group.locator(".work-group-title")).toHaveText("Ran 1 command");
  await expect(group.locator(".tool-group")).toHaveCount(0);
  const calls = group.getByTestId("tool-call");
  await expect(calls).toHaveCount(4);
  await expect(calls.locator("summary strong")).toHaveText([
    "eval begin",
    "read_file",
    "exec",
    "eval result",
  ]);
  await expect(group.locator(".tool-failure")).toHaveText("Failed");
  await expect(group.locator(".tool-status")).toHaveCount(0);
  await expect(group.getByTestId("tool-output")).toHaveCount(0);
  const read = calls.nth(1);
  await expect
    .poll(() =>
      read.evaluate((element) => {
        const icon = element.querySelector(".tool-icon")!.getBoundingClientRect();
        const chevron = element.querySelector(".disclosure-chevron")!.getBoundingClientRect();
        const name = element.querySelector("strong")!.getBoundingClientRect();
        return element.isConnected && icon.width > 0 && icon.x < name.x && chevron.x > name.right;
      }),
    )
    .toBe(true);
  // Virtuoso measurement copies have geometry before they become interactive.
  await expect(read.locator(":scope > summary")).toBeVisible();
  await read.locator(":scope > summary").press("Enter");
  await expect(read.getByTestId("tool-output")).toHaveText("File not found");
  await expect(calls.first()).not.toHaveAttribute("open", "");
  await calls.first().locator("summary").click();
  await expect(calls.first()).toContainText("await tools.read_file");
  await expect(calls.first().getByTestId("tool-output")).toHaveCount(0);
  const result = calls.last();
  await result.locator("summary").click();
  await expect(result.getByTestId("tool-output")).toHaveText('{"updated":true}');
  await expect(result).not.toContainText("Arguments");
  await page.screenshot({ path: test.info().outputPath("eval-boundaries.png") });
});

test("the five-entry peek uses real work rows and remains after completion", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLivePreview());
  const preview = page.getByLabel("Recent work");
  const summary = page.locator(".tool-group");
  await expect(preview).toBeVisible();
  await expect(preview.getByTestId("tool-call")).toHaveCount(4);
  await expect(preview.getByTestId("tool-output")).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.completeSteps(false));
  await expect(summary).toContainText("Working");
  await preview.getByTestId("tool-call").last().locator(":scope > summary").click();
  await expect(preview.getByTestId("tool-output")).toHaveCount(1);
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await preview
    .getByTestId("tool-call")
    .first()
    .evaluate((row) => row.setAttribute("data-tail-row", "kept"));
  await summary.click();
  await expect(preview).toHaveCount(0);
  const expanded = page.getByLabel("Work details");
  await expect(expanded.getByTestId("tool-call")).toHaveCount(5);
  await expect(expanded.getByTestId("tool-output")).toHaveCount(1);
  await expanded.locator(".reasoning > summary").click();
  await expect(expanded.locator(".reasoning p").first()).toContainText("Latest reasoning tail.");
  await summary.click();
  await expect(preview).toBeVisible();
  await expect(page.locator('[data-tail-row="kept"]')).toHaveCount(1);
  await expect(expanded).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.appendPreviewReasoning(""));
  await expect(preview.getByTestId("tool-call")).toHaveCount(4);
  await page.evaluate(() =>
    window.composerFixture.appendPreviewReasoning("New reasoning after the calls. ".repeat(200)),
  );
  await expect(preview.getByTestId("tool-call")).toHaveCount(3);
  await expect(preview.locator(".preview-reasoning")).toHaveCount(2);
  await expect(preview.locator(".work-step-list > *")).toHaveClass([
    /tool/,
    /reasoning/,
    /tool/,
    /tool/,
    /reasoning/,
  ]);
  for (const status of ["completed", "failed", "aborted"] as const) {
    if (status !== "completed") await page.evaluate(() => window.composerFixture.showLivePreview());
    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await page.evaluate((status) => window.composerFixture.completeSteps(status), status);
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(preview).toBeVisible();
    await expect(summary).toContainText("Read 2 files");
  }
});

test("blank-only and blank-prefix work never offer an empty disclosure", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  for (const withTool of [false, true]) {
    await page.evaluate(
      (withTool) => window.composerFixture.showBlankReasoning(withTool),
      withTool,
    );
    const group = page.locator(".tool-group-container");
    await expect(group.locator(".work-group-title")).toBeVisible();
    await expect(group.locator(".tool-group")).toHaveCount(0);
    await expect(group.locator(".reasoning")).toHaveCount(0);
    await expect(group.getByTestId("tool-call")).toHaveCount(withTool ? 1 : 0);
  }
  await page.evaluate(() => {
    window.composerFixture.showBlankReasoning();
    window.composerFixture.splitWorkGroup();
  });
  const groups = page.locator(".tool-group-container");
  await expect(groups).toHaveCount(2);
  await expect(groups.first().locator(".tool-group")).toHaveCount(0);
  await expect(groups.first().locator(".work-group-title")).toBeVisible();
  await expect(groups.last().getByTestId("tool-call")).toHaveCount(1);
});

test("expanded work omits blank reasoning and preserves open tail rows during streaming", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.showLivePreview();
    window.composerFixture.appendPreviewReasoning("");
  });
  const group = page.locator(".tool-group-container");
  await group.locator(".tool-group").click();
  await expect(group.getByTestId("tool-call")).toHaveCount(5);
  await expect(group.locator(".reasoning")).toHaveCount(1);
  expect(
    await group
      .locator(".work-step-list > .cell")
      .evaluateAll((rows) =>
        rows.map((row) => (row.classList.contains("reasoning") ? "reasoning" : "tool")),
      ),
  ).toEqual(["tool", "tool", "tool", "reasoning", "tool", "tool"]);
  await page.evaluate(() =>
    window.composerFixture.appendPreviewReasoning("A newly populated thought"),
  );
  await expect(group.locator(".reasoning")).toHaveCount(2);
  await expect(group.locator(".work-step-list > .cell").last()).toContainText(
    "A newly populated thought",
  );
  await group.locator(".tool-group").click();
  await expect(group.getByLabel("Work details")).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.showLivePreview());
  await group.locator(".tool-group").click();
  await expect(group.getByTestId("tool-call")).toHaveCount(5);
  const tailTool = group.getByLabel("Work details").getByTestId("tool-call").first();
  await tailTool.locator(":scope > summary").click();
  await expect(tailTool.getByTestId("tool-output")).toBeVisible();
  await tailTool.evaluate((element) => element.setAttribute("data-streaming-row", "retained"));
  await page.evaluate(() =>
    window.composerFixture.appendPreviewReasoning("A new streaming thought"),
  );
  const retained = page.locator('[data-streaming-row="retained"]');
  await expect(retained).toHaveCount(1);
  await expect(retained).toHaveAttribute("open");
  await expect(retained.getByTestId("tool-output")).toBeVisible();
});

test("long tool arguments stay within the work group width", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 720 });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showToolsAndActivities());
  const group = page.locator(".tool-group-container");
  const tool = group.getByTestId("tool-call").first();
  await expect(tool.locator(".tool-argument-preview")).toBeVisible();
  const bounds = await tool.evaluate((element) => {
    const group = element.closest(".tool-group-container")!;
    return {
      rowRight: element.getBoundingClientRect().right,
      groupRight: group.getBoundingClientRect().right,
      width: group.clientWidth,
      scrollWidth: group.scrollWidth,
    };
  });
  expect(bounds.rowRight).toBeLessThanOrEqual(bounds.groupRight);
  expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.width);
});

test("reasoning streams into two lines before advancing a whole line", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.showBlankReasoning();
    window.composerFixture.appendPreviewReasoning("a");
  });
  const summary = page.getByLabel("Recent work").locator(".reasoning-summary");
  const excerpt = summary.locator(".reasoning-excerpt > span");
  await page.addStyleTag({
    content: ".reasoning-summary { width: 340px; flex: 0 0 340px; font-family: monospace; }",
  });
  await expect(excerpt).toHaveText("a");
  let source = "a";
  let shifts = 0;
  let secondLineGrowth = 0;
  for (const character of " b c d e f 🐈 g h i j k l m n o p q r s t u v w x y z".repeat(3)) {
    const before = await excerpt.evaluate((element) => {
      const node = element.firstChild!;
      const range = document.createRange();
      const text = node.textContent!;
      let firstTop = 0;
      let secondLine = -1;
      for (let offset = 0; offset < text.length; offset++) {
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        const top = range.getBoundingClientRect().top;
        if (offset === 0) firstTop = top;
        else if (top > firstTop + 2) {
          secondLine = offset;
          break;
        }
      }
      return { text, secondLine };
    });
    source += character;
    await page.evaluate((text) => window.composerFixture.appendPreviewReasoning(text), source);
    await expect.poll(() => excerpt.textContent()).not.toBe(before.text);
    const after = (await excerpt.textContent())!;
    if (after === before.text + character) {
      if (before.secondLine >= 0) secondLineGrowth++;
    } else {
      expect(before.secondLine).toBeGreaterThan(0);
      expect(after).toBe(before.text.slice(before.secondLine) + character);
      shifts++;
    }
  }
  expect(secondLineGrowth).toBeGreaterThan(10);
  expect(shifts).toBeGreaterThanOrEqual(2);
  await summary.click();
  await expect(page.getByLabel("Recent work").locator(".reasoning p")).toHaveText(source);
  await expect(summary.locator(".preview-reasoning")).toBeHidden();
  await summary.click();
  for (const text of ["x".repeat(48), "🐈".repeat(48)]) {
    const previous = await excerpt.textContent();
    await page.evaluate((text) => window.composerFixture.appendPreviewReasoning(text), text);
    await expect.poll(() => excerpt.textContent()).not.toBe(previous);
    const rendered = (await excerpt.textContent())!;
    expect(text.endsWith(rendered)).toBe(true);
    expect(rendered).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(
      await summary.evaluate(
        (element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight),
      ),
    ).toBeLessThanOrEqual(2.05);
  }
});

test("compact reasoning peeks wrap under the label and keep the streamed end visible", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLivePreview());
  const preview = page.getByLabel("Recent work");
  const reasoning = preview.locator(".preview-reasoning");
  const thought = preview.locator(".reasoning");
  const rowLayout = (marker: string) =>
    reasoning.evaluate((element, marker) => {
      const summary = element.closest(".reasoning-summary")!;
      const label = summary.querySelector(".reasoning-label")!.getBoundingClientRect();
      const text = element.querySelector(".reasoning-excerpt > span")!.firstChild;
      if (!text) return { lines: 0, markerVisible: false };
      const range = document.createRange();
      range.selectNodeContents(text);
      const lines = [...range.getClientRects()];
      if (lines.length === 0) return { lines: 0, markerVisible: false };
      const content = text.textContent!;
      const offset = content.lastIndexOf(marker);
      if (offset < 0) return { lines: lines.length, markerVisible: false };
      range.setStart(text, offset);
      range.setEnd(text, offset + marker.length);
      const bounds = range.getBoundingClientRect();
      const clip = summary.getBoundingClientRect();
      return {
        lines: lines.length,
        firstAfterLabel:
          lines[0]!.left >= label.right - 1 && Math.abs(lines[0]!.top - label.top) <= 2,
        secondUnderLabel: lines.length > 1 && Math.abs(lines[1]!.left - label.left) <= 2,
        markerVisible:
          bounds.left >= clip.left - 1 &&
          bounds.right <= clip.right + 1 &&
          bounds.top >= clip.top - 1 &&
          bounds.bottom <= clip.bottom + 1,
      };
    }, marker);
  const expectWrappedEnd = async (marker: string) => {
    await expect
      .poll(() => rowLayout(marker))
      .toMatchObject({
        lines: 2,
        firstAfterLabel: true,
        secondUnderLabel: true,
        markerVisible: true,
      });
    const rendered = (await reasoning.textContent())!;
    expect(rendered.length).toBeLessThan(2000);
    expect(rendered).not.toContain("\n\n");
  };
  await expect(preview).not.toContainText("old.ts");
  await expectWrappedEnd("Final check.");
  await expect(thought.locator("p")).toHaveCount(0);
  await thought.locator(":scope > summary").click();
  await expect(thought.locator("p").first()).toContainText("Latest reasoning tail.");
  await expect(thought.locator("p")).toHaveCount(3);
  await expect(reasoning).toBeHidden();
  await expect(thought.locator(".reasoning-label")).toBeVisible();
  await expect(thought.locator(":scope > summary")).toHaveText(/^Thinking for \d+ s$/, {
    useInnerText: true,
  });
  expect(
    await thought
      .locator("p")
      .nth(1)
      .evaluate((paragraph) => getComputedStyle(paragraph).marginTop),
  ).toBe("4px");
  const original = (await thought.locator("p").allTextContents()).join(" ").replace(/\s+/gu, " ");
  expect(original.length).toBeGreaterThan(2000);
  await thought.locator(":scope > summary").press("Space");
  await expect(thought.locator("p")).toHaveCount(0);
  await expectWrappedEnd("Final check.");
  expect(original.endsWith((await reasoning.textContent())!)).toBe(true);
  await page.evaluate(() => window.composerFixture.showLivePreview(true));
  await expect(page.locator(".tool-group")).toHaveCount(0);
  await page.setViewportSize({ width: 760, height: 720 });
  await expectWrappedEnd("Final check.");
  const streamed =
    "Streaming previous explanation. ".repeat(4000) + "A fresh streamed final marker.";
  await page.evaluate((text) => window.composerFixture.appendPreviewReasoning(text), streamed);
  await expectWrappedEnd("A fresh streamed final marker.");
  expect(streamed.endsWith((await reasoning.textContent())!)).toBe(true);
  await page.setViewportSize({ width: 1024, height: 720 });
  await expectWrappedEnd("A fresh streamed final marker.");
  await page.setViewportSize({ width: 760, height: 720 });
  await expectWrappedEnd("A fresh streamed final marker.");
  await thought.locator(":scope > summary").click();
  await expect(reasoning).toBeHidden();
  await page.evaluate(() =>
    window.composerFixture.appendPreviewReasoning(
      "Expanded stream content. ".repeat(4000) + "Updated while expanded.",
    ),
  );
  await expect(thought.locator("p")).toHaveText(/Updated while expanded\.$/);
  await expect(reasoning).toBeHidden();
  await thought.locator(":scope > summary").press("Space");
  await expect(thought.locator("p")).toHaveCount(0);
  await expectWrappedEnd("Updated while expanded.");
  await page.evaluate(() => window.composerFixture.showLivePreview(true));
  const summary = thought.locator(".reasoning-summary");
  for (const width of [200.6, 214.6]) {
    await summary.evaluate((element, width) => {
      Object.assign(element.style, {
        flex: `0 0 ${width}px`,
        width: `${width}px`,
        maxWidth: `${width}px`,
      });
    }, width);
    expect(
      await summary.evaluate((element) => parseFloat(getComputedStyle(element).width)),
    ).toBeCloseTo(width, 1);
    await expectWrappedEnd("Final check.");
    await expect
      .poll(() =>
        summary.evaluate(
          (element) =>
            element.getBoundingClientRect().height -
            2 * parseFloat(getComputedStyle(element).lineHeight),
        ),
      )
      .toBeLessThanOrEqual(0.5);
  }
  await summary.evaluate((element) => {
    for (const property of ["flex", "width", "max-width"]) element.style.removeProperty(property);
  });
  await expectWrappedEnd("Final check.");
  await page.screenshot({ path: test.info().outputPath("quiet-live-preview.png") });
});

test("wheeling past an open Working item scrolls the transcript", async ({ page }) => {
  // At this height the 40vh item spans 288.8px, exposing fractional scroll bounds in Edge.
  await page.setViewportSize({ width: 1280, height: 722 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showLivePreview(true, true));
  const transcript = page.locator(".conversation-scroll");
  await transcript.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await page.locator(".reasoning summary").click();
  const body = page.locator(".reasoning .collapse-body");
  await expect(body).toHaveAttribute("data-scroll-below");
  await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(body).not.toHaveAttribute("data-scroll-below");
  await transcript.evaluate((el) => (el.scrollTop = el.scrollHeight - el.clientHeight - 100));
  await body.hover();
  const remaining = () =>
    transcript.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(remaining).toBeGreaterThan(90);
  await page.mouse.wheel(0, 80);
  await expect.poll(remaining).toBeLessThan(50);
});

test("Working groups expand independently and scroll only their item bodies", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups());
  const groups = page.locator(".tool-group-container");
  const latest = groups.last();
  await expect(groups.first().getByTestId("tool-call")).toHaveCount(0);
  await expect(latest.getByLabel("Recent work").getByTestId("tool-call")).toHaveCount(5);
  await groups.first().locator(".tool-group").click();
  await latest.locator(".tool-group").click();
  await expect(page.locator('.tool-group[aria-expanded="true"]')).toHaveCount(2);
  await expect(latest.getByLabel("Recent work")).toHaveCount(0);
  const calls = latest.getByLabel("Work details").getByTestId("tool-call");
  await expect(calls).toHaveCount(6);
  for (const index of [0, 1]) await calls.nth(index).locator("summary").click();
  await expect(latest.locator(".tool[open]")).toHaveCount(2);
  expect(await latest.evaluate((group) => getComputedStyle(group).overflowY)).toBe("visible");
  expect(await latest.evaluate((group) => group.clientHeight)).toBeGreaterThan(440);
  const scrollBody = calls.first().locator(".collapse-body");
  await expect(scrollBody).toHaveAttribute("data-scroll-below");
  await expect(scrollBody).not.toHaveAttribute("data-scroll-above");
  const overlay = scrollBody.locator("..");
  const painted = await overlay.screenshot();
  const withoutShadow = await overlay.screenshot({
    style: ".scroll-area::after { visibility: hidden; }",
  });
  expect(painted.equals(withoutShadow)).toBe(false);
  await scrollBody.evaluate((body) => (body.scrollTop = 1));
  await expect(scrollBody).toHaveAttribute("data-scroll-above");
  const scrolled = await calls.first().evaluate((item) => {
    const title = item.querySelector("summary")!;
    const body = item.querySelector<HTMLElement>(".collapse-body")!;
    const top = title.getBoundingClientRect().top;
    body.scrollTop = 300;
    return {
      height: body.clientHeight,
      scrolled: body.scrollTop,
      titleMoved: title.getBoundingClientRect().top - top,
    };
  });
  expect(scrolled).toEqual({ height: 440, scrolled: 300, titleMoved: 0 });
  await expect(scrollBody).toHaveAttribute("data-scroll-above");
  await scrollBody.evaluate((body) => (body.scrollTop = body.scrollHeight));
  await expect(scrollBody).not.toHaveAttribute("data-scroll-below");
});

test("Working groups slide one grid and preserve the five-item preview", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups());
  await page.addStyleTag({
    content: ".work-items > .collapse-grid { animation-play-state: paused !important; }",
  });
  const groups = page.locator(".tool-group-container");
  for (const [group, previewCount] of [
    [groups.first(), 0],
    [groups.last(), 5],
  ] as const) {
    const toggle = group.locator(".tool-group");
    const grid = group.locator(".work-items > .collapse-grid");
    const preview = group.locator(".work-items > .work-step-list");
    const retained = preview.getByTestId("tool-call");
    await expect(retained).toHaveCount(previewCount);
    if (previewCount)
      await retained.first().evaluate((row) => row.setAttribute("data-preview", ""));
    for (const opening of [true, false]) {
      await toggle.click();
      await expect(grid).toHaveAttribute("data-state", opening ? "open" : "closed");
      const heights = await grid.evaluate((element) => {
        const [slide, ...others] = element.getAnimations({ subtree: true });
        const height = () => element.getBoundingClientRect().height;
        slide!.currentTime = 0;
        const start = height();
        slide!.currentTime = 75;
        const middle = height();
        slide!.finish();
        return { start, middle, end: height(), others: others.length };
      });
      expect(heights.others).toBe(0);
      expect(heights.middle).toBeGreaterThan(Math.min(heights.start, heights.end));
      expect(heights.middle).toBeLessThan(Math.max(heights.start, heights.end));
      expect(opening ? heights.start : heights.end).toBe(0);
      await expect(retained).toHaveCount(previewCount);
      if (previewCount) await expect(retained.first()).toHaveAttribute("data-preview", "");
    }
    await expect(group.getByTestId("tool-call")).toHaveCount(previewCount);
  }
});
test("superseding the latest Work group removes its settled tail", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups());
  const groups = page.locator(".tool-group-container");
  await expect(groups.nth(2).getByLabel("Recent work").getByTestId("tool-call")).toHaveCount(5);
  await groups.nth(2).locator(".tool-group").click();
  await expect(groups.nth(2).locator(".tool-group")).toHaveAttribute("aria-expanded", "true");
  await page.evaluate(() => window.composerFixture.splitWorkGroup());
  await expect(groups).toHaveCount(4);
  await expect(groups.nth(2).locator(".tool-group")).toHaveAttribute("aria-expanded", "false");
  await expect(groups.nth(2).getByLabel("Recent work")).toHaveCount(0);
  await expect(groups.nth(2).locator(".tool-group")).toContainText("Read 6 files");
  await expect(groups.nth(3).getByLabel("Recent work").getByTestId("tool-call")).toHaveCount(1);
  await groups.nth(2).locator(".tool-group").click();
  await expect(groups.nth(2).getByTestId("tool-call")).toHaveCount(6);
});

test("assistant output collapses the latest Work group while keeping its preview", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups());
  const latest = page.locator(".tool-group-container").last();
  const toggle = latest.locator(".tool-group");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.evaluate(() => window.composerFixture.splitWorkGroup(false));
  await expect(page.getByText("Moving on", { exact: true })).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(latest.getByLabel("Recent work").getByTestId("tool-call")).toHaveCount(5);
});

test("expanding an earlier Work group preserves the topmost visible row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups(30));
  await expect(
    page.locator(".cell.user").getByText("Following message 29", { exact: true }),
  ).toBeVisible();
  const scroll = page.locator(".conversation-scroll");
  await scroll.evaluate((element) => {
    element.scrollTop = 0;
  });
  const group = page
    .locator(".tool-group-container")
    .filter({ has: page.locator(".tool-group", { hasText: "Read 3 files" }) });
  await expect(group.locator(".tool-group")).toBeVisible();
  await group.evaluate((element) => {
    const scroll = element.closest(".conversation-scroll")!;
    scroll.scrollTop +=
      element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 2;
  });
  await expect
    .poll(() =>
      group.evaluate((element) => {
        const scroll = element.closest(".conversation-scroll")!;
        return Math.abs(
          element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 2,
        );
      }),
    )
    .toBeLessThanOrEqual(2);
  expect(await gap(page)).toBeGreaterThan(100);
  const before = (await group.boundingBox())!.y;
  await group.locator(".tool-group").click();
  await expect(group.getByTestId("tool-call")).toHaveCount(3);
  await expect
    .poll(() =>
      group.evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some((animation) => animation.playState === "running"),
      ),
    )
    .toBe(false);
  expect(Math.abs((await group.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
});

test("actionable transcript rows highlight on hover and keyboard focus", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showWorkGroups());
  for (const row of [
    page.locator(".tool-group").first(),
    page.getByLabel("Recent work").locator("summary").first(),
  ]) {
    await expect(row).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(row).toHaveCSS("cursor", "pointer");
    const plain = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
    await row.hover();
    await expect
      .poll(() => row.evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe(plain);
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await row.focus();
    await expect(row).toBeFocused();
    await expect
      .poll(() => row.evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe(plain);
    await row.evaluate((element) => (element as HTMLElement).blur());
  }
});

test("sidebar scroll shadows follow the edges and clear when sections collapse", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const sidebar = page.getByRole("navigation", { name: "Conversations" });
  await expect(sidebar).not.toHaveAttribute("data-scroll-above");
  await expect(sidebar).toHaveAttribute("data-scroll-below");
  await sidebar.evaluate((element) => {
    element.scrollTop = 30;
  });
  await expect(sidebar).toHaveAttribute("data-scroll-above");
  await expect(sidebar).toHaveAttribute("data-scroll-below");
  expect(
    await sidebar.evaluate(
      (element) => getComputedStyle(element.parentElement!, "::after").backgroundImage,
    ),
  ).toContain("radial-gradient");
  await sidebar.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(sidebar).toHaveAttribute("data-scroll-above");
  await expect(sidebar).not.toHaveAttribute("data-scroll-below");
  await page.locator(".sidebar-recents > summary").click();
  await page.locator(".sidebar-projects > summary").click();
  await expect(sidebar).not.toHaveAttribute("data-scroll-above");
  await expect(sidebar).not.toHaveAttribute("data-scroll-below");
});

test("sidebar grid collapse animates height and opacity, then unmounts", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const recents = page.locator(".sidebar-project").first();
  const content = recents.locator(":scope > .collapse-grid");
  await content.evaluate((element) =>
    element.getAnimations().forEach((animation) => animation.finish()),
  );
  const fullHeight = (await content.boundingBox())!.height;
  await recents.locator(":scope > summary").click();
  const halfway = await content.evaluate((element) => {
    const animation = element.getAnimations()[0]!;
    animation.pause();
    animation.currentTime = 75;
    return {
      height: element.getBoundingClientRect().height,
      opacity: parseFloat(getComputedStyle(element).opacity),
    };
  });
  expect(halfway.height).toBeGreaterThan(0);
  expect(halfway.height).toBeLessThan(fullHeight);
  expect(halfway.opacity).toBeGreaterThan(0);
  expect(halfway.opacity).toBeLessThan(1);
  await content.evaluate((element) =>
    element.getAnimations().forEach((animation) => animation.finish()),
  );
  await expect(content).toHaveCount(0);
  await recents.locator(":scope > summary").press("Enter");
  await expect(content).toBeVisible();
  await content.evaluate((element) =>
    element.getAnimations().forEach((animation) => animation.finish()),
  );
  await expect(recents.locator(".project-conversations").getByRole("link")).toHaveCount(5);
});

test("reduced motion collapses sidebar content without animation", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const recents = page.locator(".sidebar-project").first();
  const content = recents.locator(":scope > .collapse-grid");
  expect(await content.evaluate((element) => element.getAnimations().length)).toBe(0);
  await recents.locator(":scope > summary").click();
  await expect(content).toHaveCount(0);
  await recents.locator(":scope > summary").press("Space");
  await expect(recents.locator(".project-conversations").getByRole("link")).toHaveCount(5);
});

test("project new conversation shortcuts preserve disclosure and choose the clicked root", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const first = page.locator('.sidebar-project:has(> summary[title="/work/a/repo"])');
  const second = page.locator('.sidebar-project:has(> summary[title="/work/b/repo"])');
  const firstShortcut = first.getByRole("link", {
    name: "New conversation in /work/a/repo",
    exact: true,
  });
  const secondShortcut = second.getByRole("link", {
    name: "New conversation in /work/b/repo",
    exact: true,
  });
  await expect(
    first.locator(':scope > summary a + button[aria-label="Hide project /work/a/repo"]'),
  ).toHaveCount(1);
  await first.locator(":scope > summary").hover();
  const actionBoxes = await first.locator(":scope > summary .icon-control").evaluateAll((actions) =>
    actions.map((action) => {
      const { width, height, top } = action.getBoundingClientRect();
      return { width, height, top };
    }),
  );
  expect(actionBoxes).toHaveLength(2);
  expect(actionBoxes[0]).toEqual(actionBoxes[1]);
  expect(actionBoxes[0]!.width).toBe(actionBoxes[0]!.height);
  await firstShortcut.click();
  const folder = page.getByRole("button", { name: "Project folder", exact: true });
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(folder).toHaveAttribute("title", "/work/a/repo");
  await expect(folder).toHaveText("repo");
  await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create conversation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await message.fill("First project draft");
  await expect(first).toHaveAttribute("open");
  await expect(page.locator(".sidebar-project")).toHaveCount(3);

  await second.locator(":scope > summary").click();
  await expect(second).not.toHaveAttribute("open");
  await secondShortcut.focus();
  await secondShortcut.press("Enter");
  await expect(folder).toHaveAttribute("title", "/work/b/repo");
  await expect(message).toHaveValue("");
  await message.fill("Second project draft");
  await expect(second).not.toHaveAttribute("open");
  await expect(first).toHaveAttribute("open");
  await expect(page.locator(".sidebar-project")).toHaveCount(3);

  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await folder.click();
  await page.getByRole("textbox", { name: "Project folder" }).fill("/unrelated/edited-folder");
  await page.keyboard.press("Escape");
  await first.locator(":scope > summary").hover();
  await firstShortcut.click();
  await expect(folder).toHaveAttribute("title", "/work/a/repo");
  await expect(message).toHaveValue("First project draft");
  await expect(first).toHaveAttribute("open");
  await expect(second).not.toHaveAttribute("open");
  await folder.click();
  await page.getByRole("textbox", { name: "Project folder" }).fill("/unrelated/edited-again");
  await page.keyboard.press("Escape");
  await expect(folder).toHaveAttribute("title", "/unrelated/edited-again");
  await expect(message).toHaveValue("");
  await message.fill("Draft for another folder");
  await firstShortcut.click();
  await expect(message).toHaveValue("First project draft");
  await expect(folder).toHaveAttribute("title", "/work/a/repo");
  expect(await page.evaluate(() => window.composerFixture.creations)).toEqual([]);
});

async function openProjectDraft(page: Page) {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  await page.getByRole("link", { name: "New conversation in /work/a/repo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Project folder" })).toHaveAttribute(
    "title",
    "/work/a/repo",
  );
}

test("project draft creates and sends once with the selected model and execution preferences", async ({
  page,
}) => {
  await openProjectDraft(page);
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  await chooseDropdown(
    page,
    page.getByRole("combobox", { name: "New conversation preset" }),
    "high",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Choose execution options" }).click();
  await chooseDropdown(
    page,
    page.getByRole("combobox", { name: "Sandbox", exact: true }),
    "native",
  );
  await page.keyboard.press("Escape");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("Check project");
  expect(await page.evaluate(() => window.composerFixture.creations)).toEqual([]);
  await submitTwice(page);
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([{ text: "Check project", intent: "send" }]);
  const created = await page.evaluate(() => window.composerFixture.lastDeliveryId);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
  expect(page.url()).toContain(`/conversations/${created}`);
  await expect(message).toHaveValue("");
  const model = { provider: "fixture", model: "test", preset: "high" };
  expect(await page.evaluate(() => window.composerFixture.creations)).toMatchObject([
    {
      cwd: "/work/a/repo",
      overrides: { model, plugins: { sandbox: { backend: "native" } }, tools: { mode: "hybrid" } },
    },
  ]);
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
    .toEqual([{ model, sandbox: "native", toolMode: "hybrid" }]);
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Choose model", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "New conversation preset" })).toHaveAttribute(
    "data-value",
    "high",
  );
});

test("project draft uses the edited folder and worktree on first send", async ({ page }) => {
  await openProjectDraft(page);
  const project = page.getByRole("button", { name: "Project folder", exact: true });
  await project.click();
  const folder = page.getByRole("textbox", { name: "Project folder", exact: true });
  const worktree = page.getByRole("checkbox", { name: "Start in a new Git worktree" });
  await folder.fill("/not-git");
  await expect(worktree).toBeDisabled();
  await folder.fill("/source/repository");
  await worktree.check();
  await page.keyboard.press("Escape");
  await expect(project).toHaveAttribute("title", "/source/repository");
  await expect(project).toHaveText("repository");
  await expect(project).toHaveAccessibleDescription(/worktree/i);
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Check this branch");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("link", { name: "New conversation in /work/a/repo", exact: true }).click();
  await project.click();
  await folder.fill("/source/repository");
  await expect(worktree).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(
    "Check this branch",
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([{ text: "Check this branch", intent: "send" }]);
  expect(await page.evaluate(() => window.composerFixture.worktreeSwitches)).toEqual([
    { kind: "create", cwd: "/source/repository" },
  ]);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
});

test("project draft recovers creation and delivery failures without recreating a chat", async ({
  page,
}) => {
  await openProjectDraft(page);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const send = page.getByRole("button", { name: "Send", exact: true });
  await page.evaluate(() => {
    window.composerFixture.failCreation = true;
  });
  await attachFixtureImage(page, "paste");
  await message.fill("Inspect image");
  await send.click();
  await expect(page.getByText(/Creation rejected/)).toBeVisible();
  await expect(message).toHaveValue("Inspect image");
  await expect(page.getByRole("button", { name: "Remove image 1" })).toBeVisible();
  expect(await page.evaluate(() => window.composerFixture.calls)).toEqual([]);
  await page.evaluate(() => {
    window.composerFixture.failCreation = false;
  });
  await send.click();
  const delivery = {
    text: "Inspect image",
    intent: "send",
    images: [{ type: "image", mediaType: "image/png", data: imageBase64 }],
  };
  await expect.poll(() => page.evaluate(() => window.composerFixture.calls)).toEqual([delivery]);
  const created = await page.evaluate(() => window.composerFixture.lastDeliveryId);
  await page.evaluate(() => window.composerFixture.settle(true));
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
  expect(page.url()).toContain(`/conversations/${created}`);
  await expect(page.getByText(/Delivery rejected/)).toBeVisible();
  await expect(message).toHaveValue("Inspect image");
  await send.click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([delivery, delivery]);
  expect(await page.evaluate(() => window.composerFixture.lastDeliveryId)).toBe(created);
  expect(await page.evaluate(() => window.composerFixture.creations)).toHaveLength(2);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(message).toHaveValue("");
});

test.describe("coarse pointer project actions", () => {
  test.use({ hasTouch: true });
  test("keep square actions and a visible label at minimum sidebar width", async ({ page }) => {
    await page.goto(url + "?composer");
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await page.evaluate(() => window.composerFixture.seedSidebar());
    await page.getByRole("separator", { name: "Resize sidebar" }).press("Home");
    const summary = page.locator(".sidebar-project > summary").first();
    const boxes = await summary.evaluate((row) => ({
      label: row.querySelector(".project-label")!.getBoundingClientRect().width,
      rowEnd: row.getBoundingClientRect().right,
      chevronEnd: row.querySelector(".sidebar-chevron")!.getBoundingClientRect().right,
      actions: Array.from(row.querySelectorAll(".icon-control"), (action) => {
        const { width, height } = action.getBoundingClientRect();
        return { width, height };
      }),
    }));
    expect(boxes.label).toBeGreaterThan(0);
    expect(boxes.chevronEnd).toBeLessThanOrEqual(boxes.rowEnd);
    // Flex distributes a subpixel remainder when both touch targets must shrink.
    expect(boxes.actions[0]!.width).toBeCloseTo(boxes.actions[1]!.width, 0);
    for (const action of boxes.actions) expect(action.width).toBe(action.height);
  });
});

test("sidebar actions keep keyboard focus visible and adjacent chat hit areas distinct", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const project = page.locator(".sidebar-project").first();
  for (const control of [
    project.getByRole("link", { name: /^New conversation in /u }),
    project.getByRole("button", { name: /^Hide project /u }),
    project.getByRole("button", { name: "Show more" }),
  ]) {
    await control.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
    await expect(control).toHaveCSS("outline-style", "solid");
  }
  const rows = project.locator(".project-conversations a");
  await rows.first().click();
  await rows.nth(1).hover();
  await expect(rows.first()).toHaveAttribute("aria-current", "page");
  const folder = (await project.locator(":scope > summary").boundingBox())!;
  const first = (await rows.first().boundingBox())!;
  const second = (await rows.nth(1).boundingBox())!;
  expect(first.x).toBe(folder.x);
  expect(first.width).toBe(folder.width);
  const gap = second.y - (first.y + first.height);
  expect(gap).toBe(1);
  expect(first.y - (folder.y + folder.height)).toBe(gap);
});

test("sidebar folders animate only explicit pointer and keyboard toggles", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  const project = page.locator('.sidebar-project:has(> summary[title="/work/a/repo"])');
  const grid = project.locator(":scope > .collapse-grid");
  const summary = project.locator(":scope > summary");
  const animations = await page.evaluateHandle(() => {
    const names: string[] = [];
    document.addEventListener("animationstart", (event) => {
      if (
        event.target instanceof Element &&
        event.target.matches(".sidebar-project > .collapse-grid")
      )
        names.push(event.animationName);
    });
    return names;
  });
  await page.evaluate(() => window.composerFixture.seedSidebar());
  await expect(grid).toHaveCSS("animation-name", "none");
  await summary.click();
  await expect(grid).toHaveCount(0);
  await summary.press("Enter");
  await expect.poll(() => animations.jsonValue()).toEqual(["collapse-close", "collapse-open"]);

  // Synchronizing the native disclosure in either direction is not an activation.
  await project.evaluate((element: HTMLDetailsElement) => {
    element.open = false;
  });
  await expect(grid).toHaveCount(0);
  await project.evaluate((element: HTMLDetailsElement) => {
    element.open = true;
  });
  await expect(grid).toHaveCSS("animation-name", "none");
  await page.evaluate(() => window.composerFixture.seedWorktreeSidebar());
  await expect(project.getByLabel("Worktree", { exact: true })).toHaveCount(5);
  await expect(grid).toHaveCSS("animation-name", "none");
  await summary.hover();
  await project.getByRole("button", { name: "Hide project /work/a/repo", exact: true }).click();
  await expect(project).toHaveCount(0);
  await page.locator(".sidebar-recents").getByText("Chat 0-0", { exact: true }).click();
  await expect(grid).toHaveCSS("animation-name", "none");
  expect(await animations.jsonValue()).toEqual(["collapse-close", "collapse-open"]);
});

test("sidebar groups all folders, pages five chats, and keeps hidden projects in Recents", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const recents = page.locator(".sidebar-recents");
  const project = page.locator('.sidebar-project:has(> summary[title="/work/a/repo"])');
  await expect(recents.getByRole("link")).toHaveCount(20);
  await expect(page.locator(".sidebar-project")).toHaveCount(3);
  await expect(project.locator(".project-conversations").getByRole("link")).toHaveCount(5);
  // Pagination needs a stable target: opening can move the button between pointerdown and up.
  await project
    .locator(":scope > .collapse-grid")
    .evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished)),
    );
  await page.screenshot({ path: test.info().outputPath("sidebar-folders.png") });
  await project.getByRole("button", { name: "Show more", exact: true }).click();
  await expect(project.locator(".project-conversations").getByRole("link")).toHaveCount(10);
  await project.locator(":scope > summary").click();
  await expect(project).not.toHaveAttribute("open");
  await project.locator(":scope > summary").hover();
  await project.getByRole("button", { name: "Hide project /work/a/repo", exact: true }).click();
  await expect(project).toHaveCount(0);
  await expect(recents.getByRole("link", { name: "Chat 0-0", exact: true })).toBeVisible();
  await recents.getByRole("link", { name: "Chat 0-0", exact: true }).click();
  await expect(project).toHaveCount(1);
  await expect(project).not.toHaveAttribute("open");
  await recents.getByRole("button", { name: "Show more", exact: true }).click();
  await expect(recents.getByRole("link")).toHaveCount(40);
});

test("sidebar resize and visibility persist, while project preferences stay host scoped", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const separator = page.getByRole("separator", { name: "Resize sidebar" });
  await expect(separator).toHaveAttribute("aria-valuenow", "220");
  await separator.press("End");
  await expect(separator).toHaveAttribute("aria-valuenow", "400");
  await separator.press("Home");
  await expect(separator).toHaveAttribute("aria-valuenow", "160");
  const box = (await separator.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 50);
  await page.mouse.down();
  await page.mouse.move(310, box.y + 50);
  await page.mouse.up();
  await expect(separator).toHaveAttribute("aria-valuenow", "310");
  await separator.press("ArrowLeft");
  await expect(separator).toHaveAttribute("aria-valuenow", "300");
  const project = page.locator('.sidebar-project:has(> summary[title="/work/b/repo"])');
  await project.locator(":scope > summary").hover();
  await project.getByRole("button", { name: "Hide project /work/b/repo", exact: true }).click();
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await expect(page.locator(".sidebar")).toBeHidden();
  await expect(page.getByRole("button", { name: "Show sidebar", exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  await expect(separator).toHaveAttribute("aria-valuenow", "300");
  await expect(project).toHaveCount(0);
  await page.evaluate(() => window.composerFixture.switchSidebarScope("another-host"));
  await expect(project).toHaveCount(1);
  await expect(separator).toHaveAttribute("aria-valuenow", "300");
  await page.evaluate(() => window.composerFixture.switchSidebarScope("composer-fixture"));
  await expect(project).toHaveCount(0);
});

test("creating a chat restores its hidden folder without clearing collapse preferences", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  const project = page.locator('.sidebar-project:has(> summary[title="/work/b/repo"])');
  await project.locator(":scope > summary").click();
  await project.locator(":scope > summary").hover();
  await project.getByRole("button", { name: "Hide project /work/b/repo", exact: true }).click();
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Project folder" }).click();
  await page.getByRole("textbox", { name: "Project folder" }).fill("/work/b/repo");
  await page.keyboard.press("Escape");
  await sendFirstMessage(page, "Resume this project");
  await expect(project).toHaveCount(1);
  await expect(project).not.toHaveAttribute("open");
});

test("quiet sidebar keeps long project rows aligned and fully inside the resized navigation", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar(true));
  const recent = page.locator(".sidebar-recents");
  const project = page.locator('.sidebar-project:has(> summary[title="/work/a/repo"])');
  await expect(project.locator(".project-conversations").getByRole("link")).toHaveCount(5);
  await page.getByRole("separator", { name: "Resize sidebar" }).focus();
  await page.keyboard.press("Home");
  const bounds = await page.locator(".conversation-list").evaluate((nav) => {
    const project = nav.querySelector(".project-conversations > a")!;
    const rect = nav.getBoundingClientRect();
    const p = project.getBoundingClientRect();
    const more = nav.querySelector(".sidebar-more")!;
    return {
      projectTextLeft: project.querySelector(".conversation-title")!.getBoundingClientRect().left,
      projectLabelLeft: nav.querySelector(".project-label")!.getBoundingClientRect().left,
      projectRight: p.right,
      leftInset:
        nav.querySelector(".sidebar-project")!.getBoundingClientRect().left -
        (rect.left + nav.clientLeft),
      contentRight: rect.left + nav.clientLeft + nav.clientWidth,
      sidebarRight: nav.closest(".sidebar")!.getBoundingClientRect().right,
      scrollbarRight: rect.right,
      scrollbarTop: rect.top,
      overflow: nav.scrollWidth > nav.clientWidth,
      moreHeight: more.getBoundingClientRect().height,
      moreShadow: getComputedStyle(more).boxShadow,
    };
  });
  expect(bounds.projectTextLeft).toBe(bounds.projectLabelLeft);
  expect(bounds.leftInset).toBeGreaterThan(0);
  expect(bounds.contentRight - bounds.projectRight).toBe(bounds.leftInset);
  expect(bounds.sidebarRight - bounds.scrollbarRight).toBe(2);
  expect(bounds.overflow).toBe(false);
  expect(bounds.moreHeight).toBeLessThanOrEqual(26);
  expect(bounds.moreShadow).toBe("none");
  await project.locator(".project-conversations").getByRole("link").first().click();
  await expect(project.locator("a.active")).toHaveCount(1);
  await recent.locator(":scope > summary").click();
  await expect(recent).not.toHaveAttribute("open");
  await project.locator("a.active").scrollIntoViewIfNeeded();
  await page.mouse.move(bounds.scrollbarRight - 4, bounds.scrollbarTop + 40);
  expect(
    await page.locator(".conversation-list").evaluate((nav) => {
      const row = nav.querySelector(".project-conversations > a")!;
      return (
        nav.getBoundingClientRect().left +
        nav.clientLeft +
        nav.clientWidth -
        row.getBoundingClientRect().right
      );
    }),
  ).toBe(bounds.leftInset);
  await page.screenshot({ path: test.info().outputPath("quiet-sidebar-light.png") });
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.screenshot({ path: test.info().outputPath("quiet-sidebar-dark.png") });
});

test("conversation has a compact title, readable prose and a quiet Markdown separator", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.setTitle("Building a Teaching Assistant");
    window.composerFixture.showMarkdown();
  });
  await expect(page.locator(".cell.assistant hr")).toHaveCount(1);
  await expect(page.locator(".conversation-header h1")).toHaveText("Building a Teaching Assistant");
  await expect(page.locator(".workspace-path")).toHaveCount(0);
  await expect(async () => {
    const metrics = await page.locator("body").evaluate((body) => {
      // Read one live DOM snapshot while the virtualizer can replace cell elements.
      const cell = body.querySelector(".cell.assistant")!;
      const rule = getComputedStyle(cell.querySelector("hr")!);
      return {
        connected: cell.isConnected,
        text: getComputedStyle(cell).fontSize,
        heading: getComputedStyle(cell.querySelector("h1")!).fontSize,
        ruleWidth: rule.borderTopWidth,
        ruleMargin: parseFloat(rule.marginTop),
        headerHeight: document.querySelector(".conversation-header")!.getBoundingClientRect()
          .height,
      };
    });
    expect(metrics.connected).toBe(true);
    expect(metrics.text).toBe("14px");
    expect(parseFloat(metrics.heading)).toBeCloseTo(18.2, 1);
    expect(metrics.ruleWidth).toBe("1px");
    expect(metrics.ruleMargin).toBeLessThanOrEqual(16);
    expect(metrics.headerHeight).toBeLessThanOrEqual(44);
  }).toPass({ timeout: 5000 });
  await expect(page.locator(".composer-footer")).toHaveCount(0);
  await expect(page.locator(".composer-wrap")).not.toContainText("Enter send");
  await expect(page.locator(".cell.assistant hr")).toBeVisible();
  await expect(page.locator(".cell.assistant hr")).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("quiet-conversation-light.png") });
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.screenshot({ path: test.info().outputPath("quiet-conversation-dark.png") });
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  const size = page.getByRole("combobox", { name: "Conversation text size" });
  await expect(size).toHaveAttribute("data-value", "14");
  await chooseDropdown(page, size, "16");
  await page
    .locator(".sidebar-recents")
    .getByRole("link", { name: "Building a Teaching Assistant", exact: true })
    .click();
  await expect(page.locator(".cell.assistant")).toHaveCSS("font-size", "16px");
  await page.reload();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Conversation text size" })).toHaveAttribute(
    "data-value",
    "16",
  );
});

for (const fontSize of [12, 13, 14, 15, 16, 17, 18]) {
  test(`initial bottom and stream follow work at ${fontSize}px`, async ({ page }) => {
    await page.addInitScript((size) => {
      new MutationObserver((_, observer) => {
        if (document.documentElement) {
          document.documentElement.style.setProperty("--conversation-font-size", `${size}px`);
          observer.disconnect();
        }
      }).observe(document, { childList: true });
    }, fontSize);
    await page.reload();
    await expect(page.locator(".cell.assistant")).toBeVisible();
    await expect.poll(() => gap(page)).toBeLessThan(12);
    await page.evaluate(() => window.canvasFixture.grow());
    await expect(page.locator(".cell.assistant")).toContainText("Additional streaming paragraph");
    await expect.poll(() => gap(page)).toBeLessThan(12);
  });
}

test("running chats use a quiet spinner and unread output clears on opening", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await expect(
    page.locator(".conversation-list").getByRole("img", { name: "Running" }),
  ).toHaveCount(1);
  await page.evaluate(() => window.composerFixture.seedSidebar());
  await page.evaluate(() => window.composerFixture.markUnread("sidebar-0-0"));
  await expect(page.getByLabel("Unread", { exact: true })).toHaveCount(2);
  await page
    .locator(".sidebar-recents")
    .getByRole("link", { name: /^Chat 0-0/u })
    .click();
  await expect(page.getByLabel("Unread", { exact: true })).toHaveCount(0);
});

test("sidebar headings and chat titles do not select text on double click", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedSidebar());
  for (const selector of [
    ".sidebar-projects > summary",
    ".sidebar-recents > summary",
    ".sidebar-project > summary",
  ]) {
    await page.locator(selector).first().dblclick();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
    const section = page.locator(selector).first().locator("..");
    if ((await section.getAttribute("open")) === null) await page.locator(selector).first().click();
  }
  await page.locator('.sidebar-recents a[href$="/sidebar-0-0"]').dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
});

test("worktree selection stays subtle, refuses running switches and switches back without moving history", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("button", { name: "main", exact: true }).click();
  await expect(page.getByRole("button", { name: "New worktree", exact: true })).toBeDisabled();
  await expect(page.getByText("Stop the conversation before switching.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("worktree-selection.png") });
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.composerFixture.completeSteps("completed"));
  await page.getByRole("button", { name: "main", exact: true }).click();
  await page.getByRole("button", { name: "New worktree", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.worktreeSwitches))
    .toEqual([{ kind: "new" }]);
  await expect(page.locator(".conversation-branch")).toContainText("harness/one");
  await page.getByRole("button", { name: "Original checkout", exact: true }).click();
  await expect(page.locator(".conversation-branch")).toContainText("main");
  await expect(page.locator(".composer")).toBeVisible();
});
test("opening the worktree picker reads an externally renamed branch", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.completeSteps("completed"));
  await page.getByRole("button", { name: "main", exact: true }).click();
  await page.getByRole("button", { name: "New worktree", exact: true }).click();
  await expect(page.locator(".conversation-branch")).toHaveText("harness/one");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.composerFixture.renameWorktree("feature/renamed"));
  await page.getByRole("button", { name: "harness/one", exact: true }).click();
  await expect(page.locator(".conversation-branch")).toHaveText("feature/renamed");
  await expect(page.locator(".worktree-current strong")).toHaveText("feature/renamed");
  await expect(
    page.locator(".worktree-options").getByRole("button", { name: "harness/one", exact: true }),
  ).toHaveCount(0);
});

test("worktree picker pins the current checkout, limits recent entries and retains older selection", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.completeSteps("completed");
    window.composerFixture.seedRecentWorktrees();
  });
  await page.locator(".conversation-branch").click();
  await expect(page.locator(".worktree-current strong")).toHaveText("harness/recent-6");
  await expect(page.locator(".worktree-recent button[title]")).toHaveText([
    "harness/recent-0",
    "harness/recent-1",
    "harness/recent-2",
    "harness/recent-3",
  ]);
  await expect(page.locator(".worktree-actions").getByRole("button")).toHaveText([
    "Original checkout",
    "New worktree",
  ]);
  const currentStyle = await page.locator(".worktree-current").evaluate((element) => ({
    color: getComputedStyle(element).color,
    opacity: getComputedStyle(element).opacity,
  }));
  expect(currentStyle.opacity).toBe("1");
  expect(currentStyle.color).toBe(
    await page.locator(".worktree-options").evaluate((element) => getComputedStyle(element).color),
  );
  await page.getByRole("button", { name: "Show all worktrees", exact: true }).click();
  await expect(page.locator(".worktree-recent button[title]")).toHaveCount(7);
  await page.getByRole("button", { name: "harness/recent-7", exact: true }).click();
  await expect(page.locator(".worktree-current strong")).toHaveText("harness/recent-7");
  await page.keyboard.press("Escape");
  await page.locator(".conversation-branch").click();
  await expect(page.locator(".worktree-recent button[title]")).toHaveCount(4);
  await page.getByRole("button", { name: "Original checkout", exact: true }).click();
  await expect(page.locator(".worktree-current strong")).toHaveText("main");
  await expect(page.locator(".worktree-recent button[title]")).toHaveCount(5);
  await page.screenshot({ path: test.info().outputPath("worktree-picker.png") });
});

test("worktree conversations share their original sidebar project and navigation reveals that group", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.seedWorktreeSidebar());
  const project = page.locator('.sidebar-project:has(> summary[title="/work/a/repo"])');
  await expect(page.locator(".sidebar-project")).toHaveCount(3);
  await expect(project.locator(".project-conversations").getByRole("link")).toHaveCount(5);
  await expect(project.getByLabel("Worktree", { exact: true })).toHaveCount(5);
  await project.locator(":scope > summary").hover();
  await project.getByRole("button", { name: "Hide project /work/a/repo", exact: true }).click();
  await expect(project).toHaveCount(0);
  await page.locator(".sidebar-recents").getByText("Chat 0-0", { exact: true }).click();
  await expect(project).toHaveCount(1);
  await expect(project.locator(".project-conversations").getByRole("link")).toHaveCount(5);
});

test("worktree manager requires explicit destructive confirmation", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Worktrees", exact: true }).click();
  await expect(page.getByText("D:\\worktrees\\one", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  expect(await page.evaluate(() => window.composerFixture.worktreeDeletes)).toEqual([]);
  await page.getByRole("button", { name: "Delete worktree", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.worktreeDeletes))
    .toEqual([{ path: "D:\\worktrees\\one", force: true }]);
});

test("Worktrees saves its directory without changing other defaults", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  const worktrees = page.getByRole("tab", { name: "Worktrees", exact: true });
  await worktrees.click();
  const field = page.getByRole("textbox", { name: "Worktree directory" });
  await field.fill("/server/custom worktrees");
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites))
    .toEqual([{ worktreeDirectory: "/server/custom worktrees" }]);
  await page.getByRole("checkbox", { name: "Show deferred tool names" }).uncheck();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.length))
    .toBe(2);
  expect(await page.evaluate(() => window.composerFixture.settingsWrites[1])).not.toHaveProperty(
    "worktreeDirectory",
  );
  await worktrees.click();
  await expect(field).toHaveValue("/server/custom worktrees");
  await field.fill("");
  await field.blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toEqual({ worktreeDirectory: null });
});

test("home and New conversation share a draft in the default folder until first send", async ({
  page,
}) => {
  await page.goto(url + "?composer&home");
  const project = page.getByRole("button", { name: "Project folder", exact: true });
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(page.getByRole("heading", { name: "New conversation", exact: true })).toBeVisible();
  await expect(project).toHaveAttribute("title", "D:\\example");
  await expect(project).toHaveText("example");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await message.fill("Keep this draft");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await expect(page).toHaveURL(/\/new$/u);
  await expect(message).toHaveValue("Keep this draft");
  expect(await page.evaluate(() => window.composerFixture.creations)).toEqual([]);
  await message.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([{ text: "Keep this draft", intent: "send" }]);
  expect(await page.evaluate(() => window.composerFixture.creations)).toMatchObject([
    { cwd: "D:\\example" },
  ]);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
});

test("first send opens the created conversation when local storage fills up", async ({ page }) => {
  await page.goto(url + "?composer&home");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("Send anyway");
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await page.getByRole("button", { name: "Project folder" }).click();
  const worktree = page.getByRole("checkbox", { name: "Start in a new Git worktree" });
  await worktree.click();
  await expect(worktree).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toContainText(/worktree/i);
  await message.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls))
    .toEqual([{ text: "Send anyway", intent: "send" }]);
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("heading", { name: "New chat", exact: true })).toBeVisible();
});

test("new chat offers a compact keyboard-accessible worktree checkbox in Git folders", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "New conversation", exact: true }).click();
  await page.getByRole("button", { name: "Project folder" }).click();
  const folder = page.getByRole("textbox", { name: "Project folder", exact: true });
  const worktree = page.getByRole("checkbox", { name: "Start in a new Git worktree" });
  const label = page.locator("label").filter({ has: worktree });
  await folder.fill("/not-git");
  await expect(worktree).toBeDisabled();
  await expect(worktree).toHaveCSS("cursor", "default");
  await expect(label).toHaveCSS("cursor", "default");
  await folder.fill("/source/repository");
  await expect(worktree).toBeEnabled();
  await worktree.hover();
  await expect(worktree).toHaveCSS("cursor", "pointer");
  await expect(label).toHaveCSS("cursor", "pointer");
  const box = (await worktree.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(14);
  expect(box.width).toBeLessThan((await label.boundingBox())!.width * 0.3);
  expect(box.width).toBe(box.height);
  await worktree.press("Space");
  await expect(worktree).toBeChecked();
  await worktree.uncheck();
  await expect(worktree).not.toBeChecked();
  await page.keyboard.press("Escape");
  await sendFirstMessage(page, "Use this directory");
  expect(await page.evaluate(() => window.composerFixture.worktreeSwitches)).toEqual([]);
  expect(await page.evaluate(() => window.composerFixture.creations)).toMatchObject([
    { cwd: "/source/repository" },
  ]);
});

test("feedback icons share Copy’s row and submit the actual conversation route", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => window.composerFixture.showMarkdown());
  const message = page.getByTestId("assistant-message");
  await message.hover();
  const actions = message.locator(".message-actions");
  await expect(actions.getByRole("button", { name: "Copy message" })).toBeVisible();
  await expect(actions.getByRole("button", { name: "Thumbs up", exact: true })).toBeVisible();
  await actions.getByRole("button", { name: "Thumbs down", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Optional feedback comment" })
    .fill("Keep the original API");
  await page.getByRole("button", { name: "Save feedback", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Negative feedback" }).getByRole("status"),
  ).toContainText("saved");
  expect(await page.evaluate(() => window.composerFixture.feedbackCalls)).toEqual([
    expect.objectContaining({
      conversationId: "fixture",
      itemId: "markdown",
      vote: "down",
      comment: "Keep the original API",
    }),
  ]);
});

test("activities label their full subagent chain", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => {
    window.composerFixture.showSubagents();
    window.composerFixture.showOwnedActivity();
  });
  await page.locator(".activities > summary").click();
  const activity = page.locator(".activity");
  await expect(activity.locator(".activity-owner .ancestor a")).toHaveText([
    "Parent conversation",
    "Review authentication",
    "Check tests",
  ]);
});

test("feedback settings confirm local deletion and refresh storage without changing collection", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Feedback", exact: true }).click();
  const collection = page.getByRole("checkbox", {
    name: "Show feedback buttons in conversations",
    exact: true,
  });
  await expect(collection).toBeChecked();
  await expect(
    page.getByText("Also controls collection of local execution data for feedback."),
  ).toBeVisible();
  await expect(page.getByText("Estimated feedback storage: 4,096 bytes")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "2 queued" })).toContainText(
    "1 delivery failures",
  );
  const remove = page.getByRole("button", { name: "Delete all feedback data", exact: true });
  await remove.click();
  const confirmation = page.getByRole("alertdialog", { name: "Delete all feedback data?" });
  await expect(confirmation).toContainText("local captured feedback data and unsent votes");
  await expect(confirmation).toContainText("Conversations are preserved");
  await expect(confirmation).toContainText("Cases already sent to MAI are unaffected");
  expect(await page.evaluate(() => window.composerFixture.feedbackClears)).toBe(0);
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await page.evaluate(() => window.composerFixture.feedbackClears)).toBe(0);
  await expect(remove).toBeFocused();
  await remove.click();
  await confirmation.getByRole("button", { name: "Delete all feedback data", exact: true }).click();
  await expect(page.getByText("Estimated feedback storage: 0 bytes")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "0 queued" })).toContainText(
    "0 delivery failures",
  );
  expect(await page.evaluate(() => window.composerFixture.feedbackClears)).toBe(1);
  await expect(collection).toBeChecked();
});

test("feedback settings preserve storage and show an error when deletion fails", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Feedback", exact: true }).click();
  await page.evaluate(() => {
    window.composerFixture.failFeedbackClear = true;
  });
  await page.getByRole("button", { name: "Delete all feedback data", exact: true }).click();
  await page
    .getByRole("alertdialog", { name: "Delete all feedback data?" })
    .getByRole("button", { name: "Delete all feedback data", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Could not update feedback settings");
  await expect(page.getByText("Estimated feedback storage: 4,096 bytes")).toBeVisible();
});

test("feedback settings save collection choice and hide conversation buttons", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => window.composerFixture.showMarkdown());
  await page.getByTestId("assistant-message").hover();
  await expect(page.getByRole("button", { name: "Thumbs up", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Feedback", exact: true }).click();
  await page.getByRole("checkbox", { name: "Show feedback buttons in conversations" }).uncheck();
  const token = page.locator('input[name="token"]');
  await token.fill("replacement-for-this-endpoint");
  await page.getByRole("button", { name: "Save feedback settings", exact: true }).click();
  await expect(token).toHaveValue("");
  await expect(page.getByRole("status").filter({ hasText: "Token available" })).toContainText(
    "Saved.",
  );
  await page.goBack();
  await expect(page.getByRole("button", { name: "Thumbs up", exact: true })).toHaveCount(0);
});

test("settings saves configurable subagent depth and active child limits", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Defaults", exact: true }).click();
  const depth = page.getByRole("spinbutton", { name: /Subagent depth/ });
  const children = page.getByRole("spinbutton", { name: /Active children per agent/ });
  await expect(depth).toHaveValue("2");
  await expect(children).toHaveValue("3");
  await depth.fill("4");
  await children.fill("5");
  await children.blur();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.settingsWrites.at(-1)))
    .toMatchObject({ subagents: { maxDepth: 4, maxChildren: 5 } });
});

test("question batches allow clearable choices and comments, and show submission errors", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showQuestions());
  const form = page.getByRole("region", { name: "Agent questions" });
  const comments = form.getByRole("textbox");
  await expect(form.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await expect(form.getByText("Question 1 of 3", { exact: true })).toBeVisible();
  await expect(form.getByLabel("Gamma", { exact: true })).toHaveCount(0);
  await form.getByLabel("Alpha", { exact: true }).check();
  await form.getByLabel("Beta", { exact: true }).check();
  await expect(form.getByLabel("Alpha", { exact: true })).not.toBeChecked();
  await form.getByLabel("Beta", { exact: true }).uncheck();
  await comments.fill("Neither option fits");
  await expect(comments).toHaveJSProperty("tagName", "INPUT");
  await comments.press("Enter");
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([]);
  await form.getByRole("button", { name: "Hide questions", exact: true }).click();
  await expect(comments).toBeHidden();
  await expect(form.getByRole("button", { name: "Show questions", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([]);
  await form.getByRole("button", { name: "Show questions", exact: true }).click();
  await expect(comments).toHaveValue("Neither option fits");
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await expect(form.getByText("Question 2 of 3", { exact: true })).toBeVisible();
  await form.getByLabel("Gamma", { exact: true }).check();
  await form.getByLabel("Delta", { exact: true }).check();
  await comments.fill("Both with a comment");
  await form.getByRole("button", { name: "Back", exact: true }).click();
  await expect(comments).toHaveValue("Neither option fits");
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await expect(comments).toHaveValue("Both with a comment");
  await expect(form.getByLabel("Gamma", { exact: true })).toBeChecked();
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await comments.fill("Freeform answer");
  await page.evaluate(() => {
    window.composerFixture.failQuestionResponse = true;
  });
  await form.getByRole("button", { name: "Submit answers" }).click();
  await expect(form.getByRole("alert")).toHaveText("Question response rejected");
  await expect(comments).toHaveValue("Freeform answer");
  await page.evaluate(() => {
    window.composerFixture.failQuestionResponse = false;
  });
  await form.getByRole("button", { name: "Submit answers" }).click();
  await expect(form).toHaveCount(0);
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([
    {
      status: "answered",
      answers: [
        { questionId: "single", selectedOptionIds: [], comment: "Neither option fits" },
        { questionId: "multiple", selectedOptionIds: ["c", "d"], comment: "Both with a comment" },
        { questionId: "freeform", selectedOptionIds: [], comment: "Freeform answer" },
      ],
    },
  ]);
});

test("question dismissal is explicit and does not require filling the form", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showQuestions());
  const form = page.getByRole("region", { name: "Agent questions" });
  await form.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([
    { status: "dismissed" },
  ]);
});

test("read-only child views can dismiss their issued questions", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Show right sidebar", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.showSubagents();
    window.composerFixture.showQuestions("review");
    window.composerFixture.openConversation("review");
  });
  await expect(page.locator(".conversation-header h1")).toHaveText("Review authentication");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
  const form = page.getByRole("region", { name: "Agent questions" });
  await expect(form).toBeVisible();
  await form.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([
    { status: "dismissed" },
  ]);
});

for (const viewport of [
  { width: 1174, height: 887 },
  { width: 900, height: 650 },
]) {
  test(`current question fits without scrolling at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(url + "?composer");
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await page.evaluate(() => window.composerFixture.showQuestions());
    const form = page.getByRole("region", { name: "Agent questions" });
    await expect(form.getByRole("textbox")).toBeVisible();
    await expect(form.getByRole("button", { name: "Next", exact: true })).toBeVisible();
    for (const selector of [
      ".question-request",
      ".conversation-support",
      ".conversation-dock-content",
    ])
      expect(
        await page
          .locator(selector)
          .evaluate((element) => element.scrollHeight - element.clientHeight),
      ).toBeLessThanOrEqual(1);
    const bounds = (await form.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThan(viewport.height);
    if (viewport.width === 1174)
      await page.screenshot({ path: "/tmp/harness-question-layout.png" });
  });
}

test("each question can be explicitly skipped without dismissing the batch", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.evaluate(() => window.composerFixture.showQuestions());
  const form = page.getByRole("region", { name: "Agent questions" });
  await form.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(form.getByText("Question 2 of 3", { exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Back", exact: true }).click();
  await expect(form.getByText("Choose one (skipped)", { exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await form.getByRole("textbox").fill("Only answer this question");
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await form.getByRole("button", { name: "Skip", exact: true }).click();
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([]);
  await form.getByRole("button", { name: "Submit answers", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(await page.evaluate(() => window.composerFixture.questionResponses)).toEqual([
    {
      status: "answered",
      answers: [
        { questionId: "single", skipped: true },
        { questionId: "multiple", selectedOptionIds: [], comment: "Only answer this question" },
        { questionId: "freeform", skipped: true },
      ],
    },
  ]);
});

const imageBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP578LwHwAF4AJH4fprIAAAAABJRU5ErkJggg==";
async function attachFixtureImage(page: Page, event: "paste" | "drop") {
  await page.getByRole("textbox", { name: "Message", exact: true }).evaluate(
    (element, args) => {
      const bytes = Uint8Array.from(atob(args.data), (character) => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "test.png", { type: "image/png" }));
      element.dispatchEvent(
        args.event === "paste"
          ? new ClipboardEvent("paste", {
              bubbles: true,
              cancelable: true,
              clipboardData: transfer,
            })
          : new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    },
    { data: imageBase64, event },
  );
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
}

test("formatted paste uses the plain text selection edit, or literal markup if that's all there is", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("a[]b");
  await message.evaluate((editor: HTMLTextAreaElement) => editor.setSelectionRange(1, 3));
  const code = "  foo()\n  bar()";
  await page.evaluate(async (code) => {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([code], { type: "text/plain" }),
        "text/html": new Blob(["<b>formatted</b>"], { type: "text/html" }),
      }),
    ]);
  }, code);
  await page.keyboard.press("ControlOrMeta+V");
  await expect(message).toHaveValue(`a${code}b`);
  await message.evaluate(async (editor: HTMLTextAreaElement) => {
    editor.setSelectionRange(1, editor.value.length - 1);
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": new Blob(["<b>literal</b>"], { type: "text/html" }) }),
    ]);
  });
  await page.keyboard.press("ControlOrMeta+V");
  await page.keyboard.type("!");
  await expect(message).toHaveValue(/^a.*<b>literal<\/b>.*!b$/s);
});

test("a failed paste opens a dismissible dialog without clearing the draft", async ({ page }) => {
  await page.goto(url + "?composer");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("draft");
  const dialog = page.getByRole("dialog");
  for (const dismiss of ["button", "Escape"]) {
    await message.evaluate((editor) => {
      const data = new DataTransfer();
      data.items.add(new File(["not an image"], "invalid.png", { type: "image/png" }));
      editor.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
      );
    });
    await expect(dialog).toContainText("invalid.png");
    if (dismiss === "button") await dialog.getByRole("button", { name: "Dismiss" }).click();
    else await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(message).toBeFocused();
    await expect(message).toHaveValue("draft");
  }
});

test("real browser clipboard paste attaches an image without native APIs", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(url + "?composer");
  await page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) }),
    ]);
  }, imageBase64);
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
  await expect(page.locator(".composer .image-preview img")).toHaveJSProperty("naturalWidth", 1);
});

for (const mimeType of ["image/png", "", "application/octet-stream"]) {
  test(`paperclip reads image bytes with MIME ${mimeType || "empty"} before the model control`, async ({
    page,
  }) => {
    await page.goto(url + "?composer");
    const paperclip = page.getByRole("button", { name: "Attach images", exact: true });
    const model = page.getByRole("button", { name: "Model and preset: Fixture model" });
    expect((await paperclip.boundingBox())!.x).toBeLessThan((await model.boundingBox())!.x);
    const chooser = page.waitForEvent("filechooser");
    await paperclip.click();
    await (
      await chooser
    ).setFiles({
      name: "screenshot",
      mimeType,
      buffer: Buffer.from(imageBase64, "base64"),
    });
    await expect(page.locator(".composer .image-preview")).toHaveCount(1);
    await expect(page.locator(".composer .image-preview img")).toHaveJSProperty("naturalWidth", 1);
    await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeEnabled();
  });
}

for (const event of ["paste", "drop"] as const) {
  test(`image ${event} supports preview, full viewer, image-only send, and removal`, async ({
    page,
  }) => {
    await page.goto(url + "?composer");
    await attachFixtureImage(page, event);
    await page.getByRole("button", { name: "Open image 1", exact: true }).click();
    const viewer = page.getByRole("dialog", { name: "Image 1", exact: true });
    await expect(viewer).toBeVisible();
    await expect(viewer.locator("img")).toHaveJSProperty("naturalWidth", 1);
    await expect(viewer).toHaveCSS("width", `${page.viewportSize()!.width}px`);
    await viewer.getByRole("button", { name: "Close dialog" }).click();
    await expect(viewer).toBeHidden();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.composerFixture.calls))
      .toEqual([
        {
          text: "",
          intent: "steer",
          images: [{ type: "image", mediaType: "image/png", data: imageBase64 }],
        },
      ]);
    await page.evaluate(() => window.composerFixture.settle(true));
    await expect(page.getByRole("button", { name: "Remove image 1" })).toBeVisible();
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.composerFixture.calls.length)).toBe(2);
    await page.evaluate(() => window.composerFixture.settle());
    await expect(page.locator(".composer .image-preview")).toHaveCount(0);
    await attachFixtureImage(page, event);
    await page.getByRole("button", { name: "Remove image 1" }).click();
    await expect(page.locator(".composer .image-preview")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  });
}

test("pending image reads stay observable after leaving and reopening the chat", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("keep draft");
  await page.evaluate(() => {
    const original = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")!
      .value as FileReader["readAsDataURL"];
    FileReader.prototype.readAsDataURL = function (file) {
      FileReader.prototype.readAsDataURL = original;
      (window as typeof window & { releaseImageRead: () => void }).releaseImageRead = () =>
        original.call(this, file);
    };
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach images", exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: "slow.png",
    mimeType: "image/png",
    buffer: Buffer.from(imageBase64, "base64"),
  });
  await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeDisabled();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.locator('a[href$="/conversations/fixture"]').first().click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(
    "keep draft",
  );
  await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeDisabled();
  await page.evaluate(() =>
    (window as typeof window & { releaseImageRead: () => void }).releaseImageRead(),
  );
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeEnabled();
});

test("accepted image delivery preserves attachments added while sending", async ({ page }) => {
  await page.goto(url + "?composer");
  await attachFixtureImage(page, "paste");
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.composerFixture.calls[0]?.images))
    .toEqual([{ type: "image", mediaType: "image/png", data: imageBase64 }]);
  await expect(page.locator(".composer .image-preview")).toHaveCount(0);
  await attachFixtureImage(page, "paste");
  await page.evaluate(() => window.composerFixture.settle());
  await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeEnabled();
  await expect(page.locator(".composer .image-preview")).toHaveCount(1);
});

test("user and tool image history show previews and full viewer", async ({ page }) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(
    (data) => window.composerFixture.showImages([{ type: "image", mediaType: "image/png", data }]),
    imageBase64,
  );
  await expect(page.locator(".cell.user .image-preview")).toHaveCount(1);
  const trigger = page.locator(".cell.user").getByRole("button", { name: "Open image 1" });
  const viewer = page.getByRole("dialog", { name: "Image 1", exact: true });
  await trigger.click();
  await expect(viewer).toBeVisible();
  await viewer.getByRole("img").click();
  await expect(viewer).toBeVisible();
  await viewer.click({ position: { x: 8, y: 8 } });
  await expect(viewer).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(viewer).toBeVisible();
  await expect(viewer).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  const close = viewer.getByRole("button", { name: "Close dialog" });
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await viewer.focus();
    await close.hover();
    await expect(close).toHaveCSS("background-color", "rgba(255, 255, 255, 0.12)");
    await expect(close.locator("svg")).toHaveCSS("color", "rgb(255, 255, 255)");
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await expect(close).toHaveCSS("background-color", "rgba(255, 255, 255, 0.12)");
    await expect(close.locator("svg")).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect(close).toHaveCSS("outline-color", "rgba(255, 255, 255, 0.5)");
    await expect(close).toHaveCSS("outline-style", "solid");
  }
  await expect(page.getByRole("tooltip", { name: "Close dialog", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await close.click();
  await expect(viewer).toBeHidden();
  await page.getByTestId("tool-call").locator("summary").click();
  await expect(page.getByTestId("tool-call").locator(".image-preview")).toHaveCount(1);
});

test("collapsed Working shows the suffix from its oldest open or focused row", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => {
    window.composerFixture.setWork([]);
    window.composerFixture.appendWork(6);
  });
  const preview = page.getByLabel("Recent work");
  const original = preview.getByTestId("tool-call").first();
  await original.locator(":scope > summary").click();
  await expect(original.getByTestId("tool-output")).toBeVisible();
  await original.evaluate((element) => {
    element.setAttribute("data-intent-owner", "kept");
    const body = element.querySelector('[data-testid="tool-output"]')!;
    body.setAttribute("data-intent-body", "kept");
    const range = document.createRange();
    range.selectNodeContents(body);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  // A DOM range exists before the opening animation reveals selectable text.
  // Establish the actual reading prerequisite before appending work.
  await expect
    .poll(() => page.evaluate(() => window.getSelection()!.toString()))
    .toBe("Readable output with selectable text");
  await page.evaluate(() => window.composerFixture.appendWork(12));
  const retained = page.locator('[data-intent-owner="kept"]');
  await expect(preview.getByTestId("tool-call")).toHaveCount(17);
  await expect(retained).toHaveAttribute("open");
  await expect(retained.locator('[data-intent-body="kept"]')).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
    "Readable output with selectable text",
  );
  expect(await retained.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.evaluate(() => window.composerFixture.appendWork(7, true, true));
  await expect(preview.getByTestId("tool-call")).toHaveCount(17);
  await expect(retained.locator('[data-intent-body="kept"]')).toBeVisible();
  // A nested toggle is not the step's own disclosure.
  await retained.getByTestId("tool-output").evaluate((element) => {
    const nested = document.createElement("details");
    nested.innerHTML = "<summary>Nested disclosure</summary>Nested body";
    element.append(nested);
    nested.open = true;
    nested.open = false;
  });
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  await expect(retained).toBeVisible();
  await retained.locator(":scope > summary").click();
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  await expect(retained).toHaveCount(0);
  await expect(preview.getByTestId("tool-call")).toHaveCount(5);
  // A closed but keyboard-focused row is also an intentional exception.
  await preview.getByTestId("tool-call").first().locator(":scope > summary").focus();
  await page.evaluate(() => window.composerFixture.appendWork(8));
  await expect(preview.getByTestId("tool-call")).toHaveCount(13);
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  await expect(preview.getByTestId("tool-call")).toHaveCount(5);
});

test("context-only work has one Working owner and errors do not classify the group as failed", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() =>
    window.composerFixture.setWork([
      { kind: "context", id: "initial-context", text: "Initial instructions" },
    ]),
  );
  await expect(page.locator(".tool-group-container")).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: /^Working$/ })).toHaveCount(0);
  await page.evaluate(() =>
    window.composerFixture.setWork([
      { kind: "user", id: "user", turnId: "turn", text: "Go", createdAt: 0 },
      { kind: "context", id: "context", text: "Loaded instructions" },
    ]),
  );
  await expect(page.locator(".tool-group-container")).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: /^Working$/ })).toHaveCount(0);
  await page.evaluate(() =>
    window.composerFixture.setWork([
      { kind: "user", id: "user", turnId: "turn", text: "Go", createdAt: 0 },
      { kind: "error", id: "error", text: "Original failure" },
      { kind: "worked", id: "worked", duration: 1234 },
      ...Array.from({ length: 6 }, (_, index) => ({
        kind: "note" as const,
        id: `note-${index}`,
        text: `Note ${index}`,
      })),
    ]),
  );
  await page.evaluate(() => window.composerFixture.completeSteps());
  await expect(page.locator(".tool-group")).not.toContainText("Failed");
  await expect(page.locator(".tool-group-container")).not.toHaveClass(/work-failed/);
  await expect(page.locator(".tool-group")).toContainText("Worked for 1 s");
  await expect(page.getByText(/Worked for/)).toHaveCount(1);
  await page.locator(".tool-group").click();
  await expect(page.locator(".work-items [role=alert]")).toHaveText("Original failure");
});

test("usage facts stay on single lines, share a reading edge and keep the last note reachable at minimum size", async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 520 });
  await page.goto(url + "?composer");
  const trigger = page.getByRole("button", { name: /^Context usage:/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() =>
    window.composerFixture.setCapacity(
      { maxInputTokens: 256_000, contextWindow: 300_000 },
      128_910,
      "test",
      undefined,
      { estimatedTokens: 250_000, thresholdTokens: 250_000 },
    ),
  );
  await trigger.click();
  const popup = page.getByRole("dialog", { name: "Context and usage" });
  const wrapped = await popup.locator("dt, dd").evaluateAll((cells) =>
    cells.flatMap((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return range.getClientRects().length > 1 ? [cell.textContent] : [];
    }),
  );
  expect(wrapped).toEqual([]);
  expect(await popup.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Measure the text, not the grid cells: equal-width boxes can contain misaligned figures.
  const edges = await popup.locator("dd").evaluateAll((values) =>
    values.map((value) => {
      const range = document.createRange();
      range.selectNodeContents(value);
      return range.getBoundingClientRect().right;
    }),
  );
  expect(edges.length).toBeGreaterThan(1);
  expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1);
  await popup.screenshot({ path: test.info().outputPath("usage-facts.png") });
  const note = popup.getByText(/unsent draft/i);
  await popup.hover();
  await page.mouse.wheel(0, await popup.evaluate((element) => element.scrollHeight));
  await expect(note).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

for (const theme of ["light", "dark"] as const) {
  for (const [name, used, capacity, expected, selectedModel, previousInput] of [
    ["estimated", 100, { estimatedTokens: 300, thresholdTokens: 400 }, 75],
    ["unknown", 100, undefined, undefined],
    ["at threshold", 0, { estimatedTokens: 2, thresholdTokens: 0 }, 100],
    [
      "previous measurement",
      undefined,
      { estimatedTokens: 10, thresholdTokens: 20 },
      50,
      "test",
      100,
    ],
    ["other model", 100, { estimatedTokens: 10, thresholdTokens: 20 }, undefined, "test-latest"],
  ] as const) {
    test(`${theme} context ring and usage with ${name}`, async ({ page }) => {
      await page.goto(url + "?composer");
      await page.waitForFunction(() => window.composerFixture !== undefined);
      await page.evaluate(
        ({ capacity, used, selectedModel, previousInput }) =>
          window.composerFixture.setCapacity(
            { maxInputTokens: 1000, contextWindow: 2000 },
            used,
            selectedModel,
            previousInput,
            capacity,
          ),
        {
          capacity,
          used,
          selectedModel,
          previousInput,
        },
      );
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      const trigger = page.getByRole("button", {
        name: `Context usage: ${expected === undefined ? "unknown" : `${expected}% of compaction threshold`}`,
        exact: true,
      });
      await expect(trigger).toBeVisible();
      const ring = trigger.locator(".context-ring");
      await expect(ring).toHaveCSS("width", "16px");
      await expect(ring).toHaveCSS("height", "16px");
      await expect(ring.locator("[stroke-dashoffset]")).toHaveAttribute(
        "stroke-dashoffset",
        String(100 - (expected ?? 0)),
      );
      await trigger.screenshot({ path: test.info().outputPath(`capacity-${theme}-${name}.png`) });
      await trigger.click();
      const facts = page.locator(".context-facts");
      await expect(
        facts.locator("dt", { hasText: "Compaction utilization" }).locator("+ dd"),
      ).toHaveText(expected === undefined ? "Unavailable" : `${expected}% of threshold`);
      const lastRequest = page.locator('dl[aria-label="Last request"]');
      await expect(
        lastRequest
          .locator("dt")
          .filter({ hasText: /^Input$/u })
          .locator("+ dd"),
      ).toHaveText(used === undefined ? "Unavailable" : `${used}`);
      await expect(
        lastRequest.locator("dt", { hasText: "Cached input" }).locator("+ dd"),
      ).toHaveText(used === undefined ? "Not reported" : used === 0 ? "0" : "0 (0%)");
      const conversation = page.locator('dl[aria-label="Entire conversation"]');
      await expect(
        conversation.locator("dt", { hasText: "Cached input" }).locator("+ dd"),
      ).toHaveText("20 (20%)");
      await expect(facts.locator("dt", { hasText: "Input measured" }).locator("+ dd")).toHaveText(
        name === "other model"
          ? "Unavailable"
          : ((used ?? previousInput)?.toString() ?? "Unavailable"),
      );
      if (name === "previous measurement")
        await expect(
          facts.locator("dt", { hasText: "Measured at" }).locator("+ dd"),
        ).not.toBeEmpty();
      await expect(
        conversation.locator("dt", { hasText: "Cache reporting" }).locator("+ dd"),
      ).toHaveText("2 of 3 requests");
      await expect(facts.locator("dt", { hasText: "Input limit" }).locator("+ dd")).toHaveText(
        "1,000",
      );
      await expect(
        facts.locator("dt", { hasText: "Shared context window" }).locator("+ dd"),
      ).toHaveText("2,000");
      if (name === "unknown")
        await page.screenshot({ path: test.info().outputPath(`unknown-context-${theme}.png`) });
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`content links are scoped, underlined, keyboard accessible and use the safe opener in ${theme}`, async ({
    page,
  }) => {
    await page.goto(url + "?composer");
    await page.waitForFunction(() => window.composerFixture !== undefined);
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
      window.composerFixture.mockOpener();
      window.composerFixture.setWork([
        {
          kind: "assistant",
          turnId: "turn",
          text: "[Assistant link](https://example.com/assistant) [Unsupported](file:///etc/passwd)",
          streaming: false,
        },
        {
          kind: "reasoning",
          turnId: "turn",
          id: "links-thought",
          text: "[Reasoning link](http://example.com/reasoning)",
          streaming: false,
          startedAt: 0,
        },
      ]);
    }, theme);
    const link = page.getByRole("link", { name: "Assistant link" });
    await expect(link).toHaveCSS("text-decoration-line", "underline");
    await expect(page.getByRole("link", { name: "Settings", exact: true })).toHaveCSS(
      "text-decoration-line",
      "none",
    );
    await expect(page.getByText("Unsupported", { exact: true })).not.toHaveAttribute("href");
    await expect(page.getByText("Unsupported", { exact: true })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await link.focus();
    await expect(link).toBeFocused();
    await expect(link).toHaveCSS("outline-style", "solid");
    await link.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.composerFixture.openedUrls))
      .toEqual([{ url: "https://example.com/assistant" }]);
    await page.locator(".reasoning > summary").click();
    const reasoning = page.getByRole("link", { name: "Reasoning link" });
    await expect(reasoning).toHaveCSS("text-decoration-line", "underline");
    await page.evaluate(() => window.composerFixture.mockOpener(true));
    await reasoning.click();
    await expect(page.getByRole("alert")).toHaveText("Opener rejected destination");
    await reasoning.evaluate(async (element) => {
      await Promise.all(
        element
          .closest(".collapse-grid")!
          .getAnimations()
          .map((animation) => animation.finished),
      );
    });
    await expect(reasoning).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath(`content-links-${theme}.png`) });
  });

  for (const chrome of ["csd", "native", "fullscreen"] as const) {
    test(`${theme} ${chrome} chrome uses shared sidebar geometry and translucent host interactions`, async ({
      page,
    }) => {
      await page.goto(url + "?composer");
      await page.waitForFunction(() => window.composerFixture !== undefined);
      await page.evaluate(
        ({ theme, chrome }) => {
          document.documentElement.dataset.theme = theme;
          if (chrome === "native") document.documentElement.dataset.windowDecoration = "native";
          if (chrome === "fullscreen")
            document.body.setAttribute("data-tauri-decoration-fullscreen", "");
        },
        { theme, chrome },
      );
      const left = page.getByRole("button", { name: "Hide sidebar", exact: true });
      const right = page.getByRole("button", { name: "Show right sidebar", exact: true });
      await expect(page.locator(".conversation-list")).toHaveCSS("padding-right", "3px");
      await expect(page.locator("main")).toHaveCSS("border-left-width", "1px");
      await expect(left).toHaveAttribute("aria-expanded", "true");
      const geometry = async (button: ReturnType<Page["getByRole"]>) =>
        button.evaluate((element) => ({
          width: element.getBoundingClientRect().width,
          height: element.getBoundingClientRect().height,
        }));
      expect(await geometry(left)).toEqual(await geometry(right));
      expect(await geometry(right)).toEqual({ width: 26, height: 26 });
      const create = page.getByRole("link", { name: "New conversation", exact: true });
      const surface = (control: ReturnType<Page["getByRole"]>) =>
        control.evaluate(async (element) => {
          await Promise.all(element.getAnimations().map((animation) => animation.finished));
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            radius: style.borderRadius,
            outline: style.outline,
            outlineOffset: style.outlineOffset,
          };
        });
      await left.hover();
      const hideHover = await surface(left);
      await create.hover();
      const createHover = await surface(create);
      expect(await geometry(create)).toEqual(await geometry(left));
      await expect(page.getByRole("tooltip")).toHaveText("New conversation");
      await page.screenshot({
        path: test.info().outputPath(`sidebar-hover-${theme}-${chrome}.png`),
      });
      await expect(create).toHaveAttribute("href", /\/new$/u);
      const destination = await create.evaluate((link: HTMLAnchorElement) => link.href);
      await expect(create.locator("button, a")).toHaveCount(0);
      const popupPromise = page.context().waitForEvent("page");
      await create.click({ modifiers: ["ControlOrMeta"] });
      const popup = await popupPromise;
      await popup.waitForURL(destination);
      await popup.close();
      await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
      await page.mouse.move(600, 400);
      await page.keyboard.press("Tab");
      await left.focus();
      await expect(left).toHaveCSS("outline-style", "solid");
      const hideFocus = await surface(left);
      await create.focus();
      await expect(create).toHaveCSS("outline-style", "solid");
      const createFocus = await surface(create);
      await test.info().attach("sidebar-control-surfaces", {
        body: JSON.stringify({ hideHover, createHover, hideFocus, createFocus }),
        contentType: "application/json",
      });
      expect(hideHover.background).toMatch(/(?:rgba\(.+, 0\.08\)|color\(srgb .+ \/ 0\.08\))/);
      expect(createHover).toEqual(hideHover);
      expect(createFocus).toEqual(hideFocus);
      const host = page.getByRole("button", { name: "Switch host: Fixture", exact: true });
      await host.hover();
      await expect(host).toHaveCSS(
        "background-color",
        /(?:rgba\(.+, 0\.08\)|color\(srgb .+ \/ 0\.08\))/,
      );
      await host.focus();
      await expect(host).toHaveCSS("outline-style", "solid");
      await host.press("Enter");
      await expect(host).toHaveAttribute("data-state", "open");
      await expect(host).toHaveCSS(
        "background-color",
        /(?:rgba\(.+, 0\.14\)|color\(srgb .+ \/ 0\.14\))/,
      );
      await page.keyboard.press("Escape");
      await expect(page.locator("main")).toHaveCSS(
        "border-top-left-radius",
        chrome === "csd" ? "12px" : "0px",
      );
      await left.click();
      await expect(page.locator("main")).toHaveCSS("border-top-left-radius", "0px");
      await expect(page.locator("main")).toHaveCSS("border-left-width", "0px");
      const show = page.getByRole("button", { name: "Show sidebar", exact: true });
      await expect(show).toHaveAttribute("aria-expanded", "false");
      expect(await geometry(show)).toEqual(await geometry(right));
      const centerY = (control: ReturnType<Page["getByRole"]>) =>
        control.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return rect.y + rect.height / 2;
        });
      const showCenter = await centerY(show);
      const headerControlCenter = await centerY(right);
      const headerCenter = await centerY(page.locator(".conversation-header").first());
      await test.info().attach("hidden-sidebar-geometry", {
        body: JSON.stringify({ showCenter, headerControlCenter, headerCenter }),
        contentType: "application/json",
      });
      expect(Math.abs(showCenter - headerControlCenter)).toBeLessThanOrEqual(1);
      expect(Math.abs(showCenter - headerCenter)).toBeLessThanOrEqual(1);
      await show.hover();
      expect(await surface(show)).toEqual(hideHover);
      await page.mouse.move(600, 400);
      await page.keyboard.press("Tab");
      await show.focus();
      await expect(show).toHaveCSS("outline-style", "solid");
      expect(await surface(show)).toEqual(hideFocus);
      await right.click();
      await expect(
        page.getByRole("button", { name: "Hide right sidebar", exact: true }),
      ).toHaveAttribute("aria-expanded", "true");
      await page.screenshot({ path: test.info().outputPath(`chrome-${theme}-${chrome}.png`) });
    });
  }
}

test("dismissal refreshes the navigator and clears a selected hidden descendant without deleting history", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => window.composerFixture.showSubagents());
  await page.getByRole("button", { name: "Show right sidebar", exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: "Right sidebar" });
  await sidebar.getByRole("tab", { name: "Subagents", exact: true }).click();
  const tree = sidebar.getByRole("navigation", { name: "Conversation tree" });
  await tree.getByRole("button", { name: /Review authentication/ }).click();
  await expect(sidebar.locator(".side-conversation")).toContainText("Child transcript");
  await tree.getByRole("button", { name: /Check tests/ }).click();
  await expect(sidebar.locator(".side-conversation")).toContainText("Child transcript");
  await page.evaluate(() => window.composerFixture.dismissSubagent("review"));
  await expect(tree.getByRole("button", { name: /Review authentication/ })).toHaveCount(0);
  await expect(tree.getByRole("button", { name: /Check tests/ })).toHaveCount(0);
  await expect(sidebar.locator(".side-conversation")).toHaveText("Select a conversation.");
  await expect(tree.getByRole("button", { name: /Live review/ })).toBeVisible();
});

test("Eval result inspection keeps its owner across rolling previews and outer disclosure", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() => window.composerFixture.showEval());
  const result = page.locator(".eval-result");
  await result.locator(":scope > summary").click();
  await expect(result.getByTestId("tool-output")).toHaveText('{"updated":true}');
  await result.evaluate((element) => {
    element.setAttribute("data-eval-reader", "kept");
    element.querySelector('[data-testid="tool-output"]')!.setAttribute("data-eval-body", "kept");
  });
  await page.evaluate(() => window.composerFixture.appendWork(8));
  await expect(page.getByLabel("Recent work").getByTestId("tool-call")).toHaveCount(9);
  await expect(page.locator('[data-eval-reader="kept"] [data-eval-body="kept"]')).toBeVisible();
  const old = page.locator(".tool-group-container").first();
  await old.locator(".tool-group").click();
  await expect(old.getByLabel("Work details").getByTestId("tool-call")).toHaveCount(12);
  await expect(page.locator('[data-eval-reader="kept"] [data-eval-body="kept"]')).toBeVisible();
  await old.locator(".tool-group").click();
  await expect(old.getByLabel("Work details")).toHaveCount(0);
  await expect(page.locator('[data-eval-reader="kept"] [data-eval-body="kept"]')).toBeVisible();
  await page.evaluate(() => window.composerFixture.splitWorkGroup());
  await expect(old.getByLabel("Recent work")).toHaveCount(0);
  // Canonical removal releases the exception rather than retaining stale keys.
  await page.evaluate(() =>
    window.composerFixture.setWork([
      { kind: "context", id: "replacement", text: "Canonical replacement" },
    ]),
  );
  await expect(page.locator('[data-eval-reader="kept"]')).toHaveCount(0);
  await expect(page.locator(".tool-group-container")).toHaveCount(1);
});

test("empty nonmessage text does not displace the five nonempty Working preview entries", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() =>
    window.composerFixture.setWork([
      ...Array.from({ length: 5 }, (_, index) => ({
        kind: "note" as const,
        id: `content-${index}`,
        text: `Meaningful work ${index}`,
      })),
      { kind: "context", id: "empty-context", text: "  " },
      { kind: "compaction", id: "empty-compaction", text: "" },
      { kind: "provider_output", id: "empty-provider", turnId: "turn", text: "\n" },
      { kind: "plugin_message", id: "empty-plugin", turnId: "turn", pluginId: "fixture", text: "" },
      { kind: "worked", id: "marker", duration: 1000 },
    ]),
  );
  await expect(page.getByLabel("Recent work").locator(".work-step-list > *")).toHaveCount(5);
  await expect(page.getByLabel("Recent work")).toContainText("Meaningful work 0");
  await expect(page.getByLabel("Recent work")).toContainText("Meaningful work 4");
  await expect(page.locator(".tool-group")).toHaveCount(0);
});

test("host settings default off and persist on the selected host without loading guidance", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  const keep = page.getByRole("checkbox", {
    name: /Keep this server running/,
  });
  await expect(keep).not.toBeChecked();
  expect(await page.evaluate(() => window.composerFixture.instructionsReads)).toBe(0);
  await keep.check();
  await expect(page.getByRole("status")).toContainText("Server settings saved.");
  await expect(keep).toBeChecked();
  expect(await page.evaluate(() => window.composerFixture.settingsWrites.at(-1))).toEqual({
    keepServerRunning: true,
  });
  expect(await page.evaluate(() => window.composerFixture.instructionsReads)).toBe(0);
  await page.evaluate(() => window.composerFixture.recreateRouter());
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  await expect(keep).toBeChecked();
});

test("host instructions create missing files, preserve exact untouched CRLF, and save empty text", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "AGENTS.md", exact: true });
  await expect(editor).toHaveValue("");
  const panelWidth = await page
    .getByRole("tabpanel", { name: "Instructions", exact: true })
    .evaluate((element) => element.clientWidth);
  expect((await editor.boundingBox())!.width).toBeGreaterThan(panelWidth * 0.9);
  await expect(page.getByText("No file yet. Save to create it.", { exact: true })).toBeVisible();
  const content = "  λ guidance\n\ntrailing newline\n";
  await editor.fill(content);
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  expect(await page.evaluate(() => window.composerFixture.instructionsText)).toBe(content);
  await expect(page.getByText("No file yet. Save to create it.", { exact: true })).toBeHidden();
  const exact = "  untouched λ\r\n\r\n";
  await page.evaluate((text) => {
    window.composerFixture.instructionsText = text;
    window.composerFixture.recreateRouter();
  }, exact);
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(editor).toHaveValue(exact.replaceAll("\r\n", "\n"));
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  expect(await page.evaluate(() => window.composerFixture.instructionWrites.at(-1)?.content)).toBe(
    exact,
  );
  await editor.fill("");
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  await expect.poll(() => page.evaluate(() => window.composerFixture.instructionsText)).toBe("");
});

test("host instructions preserve dirty edits through settings revalidation and failed saves", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.instructionsText = "Original guidance";
  });
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "AGENTS.md", exact: true });
  await expect(editor).toHaveValue("Original guidance");
  await editor.fill("Keep my unsaved edit");
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  await page.getByRole("checkbox", { name: /Keep this server running/ }).check();
  await expect(page.getByRole("status")).toContainText("Server settings saved.");
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(editor).toHaveValue("Keep my unsaved edit");
  await page.evaluate(() => {
    window.composerFixture.failInstructionsSave = true;
  });
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Instructions save denied");
  await expect(editor).toHaveValue("Keep my unsaved edit");
  expect(await page.evaluate(() => window.composerFixture.instructionsText)).toBe(
    "Original guidance",
  );
  await page.evaluate(() => {
    window.composerFixture.failInstructionsSave = false;
  });
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  expect(await page.evaluate(() => window.composerFixture.instructionsText)).toBe(
    "Keep my unsaved edit",
  );
});

test("host instructions expose read errors locally and allow an explicit retry", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.failInstructionsRead = true;
  });
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Instructions read denied");
  await expect(page.getByRole("tab", { name: "Application", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.composerFixture.failInstructionsRead = false;
  });
  await page.getByRole("button", { name: "Retry loading instructions", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "AGENTS.md", exact: true })).toHaveValue("");
});

test("host instructions and keep-running follow selected execution host rather than a saved client preference", async ({
  page,
}) => {
  await page.goto(url + "?composer");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.evaluate(() => window.composerFixture.selectSettingsHost("first"));
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "AGENTS.md", exact: true });
  await expect(editor).toHaveValue("");
  await editor.fill("First host only");
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  const keep = page.getByRole("checkbox", {
    name: /Keep this server running/,
  });
  await keep.check();
  await expect(page.getByRole("status")).toContainText("Server settings saved.");
  await page.evaluate(() => window.composerFixture.selectSettingsHost("second"));
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  await expect(keep).not.toBeChecked();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(editor).toHaveValue("");
  await editor.fill("Second host only");
  await page.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Instructions saved.");
  await page.evaluate(() => window.composerFixture.selectSettingsHost("first"));
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(editor).toHaveValue("First host only");
  await expect(page.getByText("/fixture/first/.harness/AGENTS.md", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Application", exact: true }).click();
  await expect(keep).toBeChecked();
  expect(await page.evaluate(() => window.composerFixture.instructionWrites)).toEqual([
    { host: "first", content: "First host only" },
    { host: "second", content: "Second host only" },
  ]);
});

test("transcript disclosure kinds can stay open together", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() =>
    window.composerFixture.setWork([
      { kind: "context", id: "context", text: "Loaded project instructions" },
      { kind: "compaction", id: "compaction", text: "Earlier conversation summary" },
      {
        kind: "shell",
        id: "shell",
        command: "echo disclosure",
        text: "Shell output",
        streaming: false,
      },
      {
        kind: "tool",
        callId: "tool",
        name: "read_file",
        args: { path: "file.ts" },
        startedAt: 0,
        status: "ok",
        output: "File contents",
      },
      {
        kind: "reasoning",
        id: "thought",
        turnId: "turn",
        text: "Inspect the transcript\n\n$x$\n\n```\nvalue\n```",
        streaming: false,
        startedAt: 0,
      },
      {
        kind: "plugin_message",
        id: "plugin",
        turnId: "turn",
        pluginId: "fixture",
        text: "Plugin details",
      },
    ]),
  );
  const working = page.locator(".tool-group");
  await working.click();
  const rows = [
    page
      .locator("summary")
      .filter({ hasText: /^Context$/ })
      .locator(".."),
    page
      .locator("summary")
      .filter({ hasText: /^Compacted context$/ })
      .locator(".."),
    page
      .locator("summary")
      .filter({ hasText: /^echo disclosure$/ })
      .locator(".."),
    page.getByTestId("tool-call"),
    page.locator(".reasoning"),
    page
      .locator("summary")
      .filter({ hasText: /^Message from fixture$/ })
      .locator(".."),
  ];
  for (const [index, row] of rows.entries())
    await row.locator(":scope > summary").press(index % 2 ? "Enter" : "Space");
  for (const row of rows) await expect(row).toHaveAttribute("open");
  await expect(page.locator(".reasoning .katex")).toBeVisible();
  await expect(page.locator(".reasoning").getByRole("button", { name: "Copy code" })).toBeVisible();
  await expect(working).toHaveAttribute("aria-expanded", "true");
});

test("completed work summarizes files read and edited and commands run", async ({ page }) => {
  await page.goto(url + "?composer");
  await page.waitForFunction(() => window.composerFixture !== undefined);
  await page.evaluate(() =>
    window.composerFixture.setWork(
      ["read_file", "read_file", "read_file", "edit", "write", "edit", "bash"].map(
        (name, index) => ({
          kind: "tool",
          callId: String(index),
          name,
          args: {},
          startedAt: 0,
          status: "ok",
          output: "",
        }),
      ),
    ),
  );
  await expect(page.locator(".tool-group")).toHaveText(
    "Read 3 files, edited 3 files, ran 1 command",
  );
});

for (const mode of ["custom", "native", "fullscreen"] as const)
  test(`document viewport contains wheel overscroll in ${mode} chrome`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await page.goto(url + "?composer");
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    await page.evaluate((mode) => {
      document.documentElement.dataset.windowDecoration = mode === "native" ? "native" : "custom";
      document.body.toggleAttribute("data-tauri-decoration-fullscreen", mode === "fullscreen");
      window.composerFixture.seedSidebar();
    }, mode);
    const viewport = () =>
      page.evaluate(() => {
        const bounds = (selector: string) => {
          const { x, y, width, height } = document.querySelector(selector)!.getBoundingClientRect();
          return { x, y, width, height };
        };
        return {
          offsets: [
            scrollX,
            scrollY,
            document.documentElement.scrollLeft,
            document.documentElement.scrollTop,
            document.body.scrollLeft,
            document.body.scrollTop,
          ],
          shell: bounds(".window-shell"),
          sidebar: bounds(".sidebar"),
        };
      });
    // Check the viewport policy explicitly; Chromium wheel geometry alone
    // cannot qualify native rubber-banding on a physical touchpad/WebView.
    expect(
      await page.evaluate(() =>
        [document.documentElement, document.body, document.getElementById("root")!].map(
          (element) => {
            const style = getComputedStyle(element);
            return [
              style.overflowX,
              style.overflowY,
              style.overscrollBehaviorX,
              style.overscrollBehaviorY,
            ];
          },
        ),
      ),
    ).toEqual(Array(3).fill(["hidden", "hidden", "none", "none"]));
    const before = await viewport();
    const sidebar = page.locator(".conversation-list");
    await expect
      .poll(() => sidebar.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true);
    await sidebar.evaluate((element) => {
      element.scrollTop = 0;
    });
    await sidebar.hover();
    await page.mouse.wheel(0, 200);
    await expect.poll(() => sidebar.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    for (const end of [false, true]) {
      await sidebar.evaluate((element, end) => {
        element.scrollTop = end ? element.scrollHeight : 0;
      }, end);
      await page.mouse.wheel(end ? 1000 : -1000, end ? 10000 : -10000);
    }
    if (mode === "custom") {
      await page.locator(".window-titlebar").hover();
      await page.mouse.wheel(-1000, -10000);
      await page.mouse.wheel(1000, 10000);
    }
    await page.evaluate(() =>
      window.composerFixture.setWork([
        {
          kind: "assistant",
          id: "scrollable-response",
          turnId: "scrollable-turn",
          streaming: false,
          text: "Scrollable conversation paragraph.\n\n".repeat(100),
        },
      ]),
    );
    const transcript = page.locator(".conversation-scroll");
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true);
    await transcript.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const bottom = await transcript.evaluate((element) => element.scrollTop);
    await transcript.hover();
    await page.mouse.wheel(0, -200);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBeLessThan(bottom);
    await expect.poll(viewport).toEqual(before);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Defaults", exact: true }).click();
    const settings = page.locator("main");
    await expect
      .poll(() => settings.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true);
    await settings.evaluate((element) => {
      element.scrollTop = 0;
    });
    await settings.hover();
    await page.mouse.wheel(0, 200);
    await expect.poll(() => settings.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(viewport).toEqual(before);
  });

test("Escape closes Connections even while hovering its close button", async ({ page }) => {
  await page.goto(url + "?connections");
  const dialog = page.getByRole("dialog", { name: "Connections" });
  await dialog.getByRole("button", { name: "Close dialog" }).hover();
  await expect(page.getByRole("tooltip", { name: "Close dialog" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: /Manage connections/ })).toBeFocused();
});

test("connection inspection and drafts are inert until an explicit save or switch", async ({
  page,
}, info) => {
  await page.goto(url + "?connections");
  const dialog = page.getByRole("dialog", { name: "Connections" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const effects = () => page.evaluate(() => window.connectionEffects);
  await button("Workstation").click();
  await expect(dialog.getByRole("heading", { name: "Workstation" })).toBeVisible();
  await expect(dialog.getByText("dev@workstation", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("overview.png") });
  await button("Edit connection").click();
  const destination = dialog.getByLabel("SSH destination");
  await destination.fill("unsaved@other");
  await button("Back").click();
  await expect(dialog.getByText("dev@workstation", { exact: true })).toBeVisible();
  await button("Add SSH").click();
  await destination.fill("another-machine");
  await button("Back").click();
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  expect(await effects()).toEqual([]);

  await button("Workstation").click();
  await button("Edit connection").click();
  await expect(destination).toHaveValue("dev@workstation");
  await destination.fill("dev@builder");
  await button("Save").click();
  await expect(dialog.getByText("dev@builder", { exact: true })).toBeVisible();
  expect(await effects()).toEqual(["save:remote"]);
  await page.setViewportSize({ width: 720, height: 720 });
  await button("Edit connection").click();
  await page.screenshot({ path: info.outputPath("edit-720.png") });
  await button("Save & test").click();
  await expect(dialog.getByRole("heading", { name: "Workstation" })).toBeVisible();
  await expect(button("Switch to host")).toBeVisible();
  expect(await effects()).toEqual(["save:remote", "save:remote", "connect:remote"]);
  await page.screenshot({ path: info.outputPath("overview-720.png") });
  await dialog.getByText("Server actions", { exact: true }).click();
  const restart = button("Restart server");
  await restart.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Workstation");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(restart).toBeFocused();
  expect(await effects()).not.toContain("restart:remote");
  await restart.click();
  await confirm.getByRole("button", { name: "Restart server" }).click();
  await expect(button("Done")).toBeFocused();
  expect(await effects()).toContain("restart:remote");
  await button("Edit connection").click();
  await button("Save & connect").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Manage connections: Workstation" })).toBeVisible();
});

test("an empty WSL discovery still allows saving a manually named distribution", async ({
  page,
}) => {
  await page.goto(url + "?connections");
  const dialog = page.getByRole("dialog", { name: "Connections" });
  await dialog.getByRole("button", { name: "Add WSL" }).click();
  await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.connectionEffects)).toEqual(["discover"]);
  await dialog.getByLabel("Distribution", { exact: true }).fill("Custom-Distro");
  await dialog.getByLabel("Name", { exact: true }).fill("Build VM");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Build VM" })).toBeVisible();
  await expect(dialog.getByText("Custom-Distro", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Switch to host" })).toBeVisible();
  await dialog.getByRole("button", { name: "Edit connection" }).click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Local", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Build VM", exact: true })).toHaveCount(0);
});

test("cancelling a connection test preserves the editor for recovery", async ({ page }) => {
  await page.goto(url + "?connections");
  const dialog = page.getByRole("dialog", { name: "Connections" });
  await dialog.getByRole("button", { name: "Workstation", exact: true }).click();
  await dialog.getByRole("button", { name: "Edit connection" }).click();
  await page.evaluate(() => {
    window.stallConnection = true;
  });
  await dialog.getByRole("button", { name: "Save & test" }).click();
  await expect
    .poll(() => page.evaluate(() => window.connectionEffects))
    .toContain("connect:remote");
  await dialog.getByRole("button", { name: "Cancel connection" }).click();
  await expect(dialog.getByRole("alert")).toContainText(/cancelled/i);
  await expect(dialog.getByRole("button", { name: "Save & test" })).toBeEnabled();
  await expect(dialog.getByLabel("SSH destination")).toHaveValue("dev@workstation");
  await page.evaluate(() => {
    window.cancelConnectionError = "Could not cancel the connection attempt";
  });
  await dialog.getByRole("button", { name: "Save & test" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => window.connectionEffects.filter((effect) => effect === "connect:remote").length,
      ),
    )
    .toBe(2);
  await dialog.getByRole("button", { name: "Cancel connection" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Could not cancel the connection attempt");
});

test("WSL discovery preselects one distribution but lets the user choose among several", async ({
  page,
}) => {
  await page.goto(url + "?connections");
  const dialog = page.getByRole("dialog", { name: "Connections" });
  const picker = dialog.getByRole("combobox", { name: "Distribution" });
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    window.installedDistributions = ["Ubuntu"];
  });
  await dialog.getByRole("button", { name: "Add WSL" }).click();
  await expect(picker).toContainText("Ubuntu");
  await dialog.getByRole("button", { name: "Back" }).click();
  await page.evaluate(() => {
    window.installedDistributions.push("Debian");
  });
  await dialog.getByRole("button", { name: "Add WSL" }).click();
  await picker.click();
  await expect(page.getByRole("option", { name: "Ubuntu", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "Debian", exact: true }).click();
  await expect(picker).toContainText("Debian");
  expect(await page.evaluate(() => window.connectionEffects)).toEqual(["discover", "discover"]);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Debian", { exact: true })).toBeVisible();
});
