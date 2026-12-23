import { chooseDropdown } from "../dropdown.ts";
import { test, expect } from "@playwright/test";
import { build } from "vite";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";

let server: Server;
let url: string;
test.beforeAll(async () => {
  const result = await build({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "error",
    build: {
      write: false,
      rollupOptions: { input: fileURLToPath(new URL("mcp-fixture.ts", import.meta.url)) },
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
        `<!doctype html><html><head>${css}</head><body><div id="root"><main style="height:100%"><div id="fixture"></div></main></div><script type="module" src="/${entry.fileName}"></script></body></html>`,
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

test("Escape on the focused close button returns to the MCP editor trigger", async ({ page }) => {
  await page.goto(url);
  const add = page.getByRole("button", { name: "Add server", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Close dialog" }).focus();
  await expect(page.getByRole("tooltip", { name: "Close dialog" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
});

test("edits stdio and HTTP/OAuth servers with shared permissions and separate masked credentials", async ({
  page,
}) => {
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Default tool permissions" })).toBeVisible();
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Add MCP server" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("add-mcp-server.png") });
  await page.getByLabel("Server ID", { exact: true }).fill("local");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Tool execution (seconds)")).toBeHidden();
  await dialog.getByText("Timeouts", { exact: true }).click();
  await expect(dialog.getByLabel("Tool execution (seconds)")).toHaveAttribute(
    "placeholder",
    /Inherited/,
  );
  await dialog.getByLabel("Tool execution (seconds)").fill("600");
  await dialog.getByLabel("Tool execution (seconds)").press("Tab");
  await page.getByLabel("Executable", { exact: true }).fill("node");
  await page.getByLabel("Arguments (one per line)").fill("server.js\n--verbose");
  await page.getByText("Advanced local settings", { exact: true }).click();
  await page.getByRole("button", { name: "Add value", exact: true }).click();
  await page.getByLabel("Host variable name", { exact: true }).fill("TOKEN");
  await page.getByText("Tool permissions", { exact: true }).click();
  await page.getByLabel("Exact MCP tool name").fill("mutate");
  await chooseDropdown(
    page,
    page
      .locator("fieldset")
      .filter({ has: page.locator("legend", { hasText: "Tool overrides" }) })
      .getByRole("combobox")
      .last(),
    "ask-human",
  );
  await page.getByRole("button", { name: "Add tool rule" }).click();
  await page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Saved");
  await page.getByRole("button", { name: "Test saved connection" }).click();
  await expect(page.getByRole("status")).toContainText("ready · 2 tools");
  await page.getByRole("button", { name: "Close dialog" }).click();
  const local = page.getByRole("listitem").filter({ hasText: "local" });
  await expect(local).toContainText("disabled");
  await expect(local.getByRole("button", { name: "Edit local" })).toBeFocused();
  await local.getByRole("button", { name: "Edit local" }).press("Enter");
  await expect(page.getByLabel("Executable", { exact: true })).toHaveValue("node");
  await dialog.getByText("Timeouts", { exact: true }).click();
  await expect(dialog.getByLabel("Tool execution (seconds)")).toHaveValue("600");
  await chooseDropdown(page, page.getByLabel("Transport", { exact: true }), "http");
  await chooseDropdown(page, page.getByLabel("Authentication", { exact: true }), "oauth");
  await expect(page.getByRole("button", { name: "Sign in with OAuth" })).toHaveCount(0);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await page.getByLabel("Server ID", { exact: true }).fill("hosted");
  await chooseDropdown(page, page.getByLabel("Transport", { exact: true }), "http");
  await page.getByLabel("HTTP endpoint", { exact: true }).fill("https://example.com/mcp");
  await chooseDropdown(page, page.getByLabel("Authentication", { exact: true }), "oauth");
  await expect(page.getByLabel("Credential slot", { exact: true })).not.toBeVisible();
  await page.getByText("Advanced OAuth settings", { exact: true }).click();
  await page.getByLabel("Pre-registered client ID", { exact: true }).fill("registered");
  const secret = page
    .locator("fieldset")
    .filter({ has: page.locator("legend", { hasText: "OAuth client secret" }) });
  await chooseDropdown(page, secret.getByLabel("Source", { exact: true }), "secret");
  await secret.getByLabel("Credential slot", { exact: true }).fill("client-key");
  await page.getByText("Custom headers", { exact: true }).click();
  await page.getByRole("button", { name: "Add value", exact: true }).click();
  await page.getByLabel("Host variable name", { exact: true }).fill("CUSTOM_HEADER");
  await page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Saved");
  await page.getByText("Manage stored credentials", { exact: true }).click();
  await page.getByLabel("Slot", { exact: true }).fill("client-key");
  await page.getByLabel("Credential", { exact: true }).fill("private-value");
  await page.getByRole("button", { name: "Replace credential" }).click();
  await expect(page.getByLabel("Credential", { exact: true })).toHaveValue("");
  await expect(page.locator("body")).not.toContainText("private-value");
  const saved = await page.evaluate(
    () =>
      window.mcpFixture.calls.filter((call) => call.method === "plugin.mcp.settings.set").at(-1)
        ?.params,
  );
  expect(saved).toMatchObject({
    config: {
      servers: {
        local: {
          tools: { mutate: "ask-human" },
          transport: { env: { VARIABLE: { type: "env", name: "TOKEN" } } },
        },
        hosted: {
          transport: {
            auth: {
              type: "oauth",
              clientId: "registered",
              clientSecret: { type: "secret", slot: "client-key" },
            },
            headers: { "X-Header": { type: "env", name: "CUSTOM_HEADER" } },
          },
        },
      },
    },
  });
  await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mcpFixture.opened))
    .toEqual(["https://example.com/authorize?state=fixture-state"]);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.getByRole("button", { name: "Edit hosted" })).toBeFocused();
  const callbackUrl = "http://127.0.0.1:4321/auth/callback?state=fixture-state&code=one";
  await page.getByLabel("Redirected URL", { exact: true }).fill(callbackUrl);
  await page.getByRole("button", { name: "Complete sign-in", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Signed in");
  await page.getByRole("button", { name: "Edit hosted" }).click();
  expect(
    await page.evaluate(
      () => window.mcpFixture.calls.find((c) => c.method === "plugin.mcp.auth.complete")?.params,
    ),
  ).toEqual({ attemptId: "fixture-attempt", callbackUrl });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Signed out");
  await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel sign-in" })).toBeEnabled();
  await page.evaluate(() => {
    window.mcpFixture.finishBrowserSignIn();
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("button", { name: "Complete sign-in" })).toHaveCount(0);
  await expect(
    page.getByText("Signed in; test the saved connection", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
  await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Complete sign-in", exact: true })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("mcp-settings.png"), fullPage: true });
  await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel sign-in", exact: true })).toBeVisible();
  const after = await page.evaluate(() => window.mcpFixture.calls.length);
  await page.evaluate(() => window.mcpFixture.unmount());
  await expect
    .poll(() => page.evaluate((index) => window.mcpFixture.calls.slice(index), after))
    .toContainEqual({ method: "plugin.mcp.auth.cancel", params: { attemptId: "fixture-attempt" } });
});

test("cancels an owned OAuth attempt when saving removes its server", async ({ page }) => {
  await page.goto(url);
  for (const id of ["other", "hosted"]) {
    await page.getByRole("button", { name: "Add server", exact: true }).click();
    await page.getByLabel("Server ID", { exact: true }).fill(id);
    await chooseDropdown(page, page.getByLabel("Transport", { exact: true }), "http");
    await page.getByLabel("HTTP endpoint", { exact: true }).fill("https://example.com/mcp");
    await chooseDropdown(page, page.getByLabel("Authentication", { exact: true }), "oauth");
    await page.getByRole("button", { name: "Save server", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Saved");
    if (id === "other") await page.getByRole("button", { name: "Close dialog" }).click();
  }
  await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel sign-in", exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.mcpFixture.otherSigningIn = true;
  });
  await page.getByRole("button", { name: "Remove server", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel sign-in", exact: true })).toHaveCount(0);
  await page.evaluate(() => window.mcpFixture.unmount());
  expect(
    await page.evaluate(() =>
      window.mcpFixture.calls.filter((call) => call.method === "plugin.mcp.auth.cancel"),
    ),
  ).toEqual([{ method: "plugin.mcp.auth.cancel", params: { attemptId: "fixture-attempt" } }]);
});

test("keeps bearer setup to a password field and hides slot configuration", async ({ page }) => {
  await page.goto(url);
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await page.getByLabel("Server ID", { exact: true }).fill("bearer");
  await chooseDropdown(page, page.getByLabel("Transport", { exact: true }), "http");
  await page.getByLabel("HTTP endpoint", { exact: true }).fill("https://example.com/mcp");
  await chooseDropdown(page, page.getByLabel("Authentication", { exact: true }), "bearer");
  await expect(page.getByLabel("Credential slot", { exact: true })).not.toBeVisible();
  await page.getByLabel("Bearer token", { exact: true }).fill("private-bearer");
  await page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(page.getByLabel("Bearer token", { exact: true })).toHaveValue("");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.mcpFixture.calls.filter((call) => call.method === "plugin.mcp.credentials.set"),
      ),
    )
    .toContainEqual({
      method: "plugin.mcp.credentials.set",
      params: { serverId: "bearer", slot: "api-key", value: "private-bearer" },
    });
  await page.screenshot({ path: test.info().outputPath("mcp-basic.png"), fullPage: true });
  await page.getByText("Manage stored credentials", { exact: true }).click();
  await page.getByLabel("Slot", { exact: true }).fill("custom-header");
  await page.getByLabel("Credential", { exact: true }).fill("private-header");
  const writesBefore = await page.evaluate(
    () =>
      window.mcpFixture.calls.filter((call) => call.method === "plugin.mcp.credentials.set").length,
  );
  await page.getByRole("button", { name: "Save server", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Saved");
  expect(
    await page.evaluate(
      () =>
        window.mcpFixture.calls.filter((call) => call.method === "plugin.mcp.credentials.set")
          .length,
    ),
  ).toBe(writesBefore);
  await page.getByRole("button", { name: "Replace credential", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.mcpFixture.calls
            .filter((call) => call.method === "plugin.mcp.credentials.set")
            .at(-1)?.params,
      ),
    )
    .toEqual({ serverId: "bearer", slot: "custom-header", value: "private-header" });
  await expect(page.getByRole("button", { name: "Restart server", exact: true })).toBeVisible();
});
