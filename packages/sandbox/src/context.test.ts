import { requestGuidance } from "@harness/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  textOf,
  type ConversationId,
  type ModelProvider,
  type ModelRequest,
} from "@harness/protocol";
import { LocalExecutionContext } from "@harness/execution";
import { HarnessService } from "@harness/service";
import { InMemoryStore } from "@harness/store";
import { FakeProvider, textStep, unusedCodeEvaluator } from "@harness/testkit";

const state = vi.hoisted(() => ({
  root: "",
  folder: "/workspaces/project",
  exitCode: 0,
  exec: [] as string[],
  probes: 0,
}));
vi.mock("@microsoft/mxc-sdk/v1", async (original) => ({
  ...(await original<typeof import("@microsoft/mxc-sdk/v1")>()),
  getAvailableBackends: () => [{ backend: "processcontainer" }],
  getPlatformSupport: () => ({ availableMethods: ["bubblewrap", "seatbelt"] }),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: () => ({ status: 0, stderr: "", stdout: "" }),
}));
vi.mock("./devcontainer.ts", async (original) => ({
  ...(await original<typeof import("./devcontainer.ts")>()),
  containerRoot: async () => state.root,
  provisionDevcontainer: async () => ({
    containerId: "container",
    remoteUser: "developer",
    remoteWorkspaceFolder: state.folder,
  }),
  removeSandbox: async () => 1,
  stopSandbox: async () => 1,
}));
vi.mock("./docker-cli.ts", () => ({
  captureText: async (_bin: string, args: string[]) => {
    state.exec = args;
    if (args.includes("-w")) state.probes++;
    return { stdout: "", stderr: "", exitCode: state.exitCode };
  },
}));
const { sandboxPlugin } = await import("./plugin.ts");
const { NativeExecutionContext } = await import("./native.ts");
const { DockerExecutionContext } = await import("./docker.ts");
const plugin = sandboxPlugin.create({ get: async <C>() => ({}) as C });
const instructions = async (execution: unknown) => {
  const items = await plugin.contextItems!(
    { service: () => execution, active: async () => [] },
    {
      type: "agentRequest",
      conversationId: "root" as ConversationId,
      model: { provider: "fake", model: "fake" },
      toolNames: [],
    },
  );
  return textOf(items.flatMap((item) => (item.type === "context" ? item.content : [])));
};
const roots: string[] = [];
async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-sandbox-context-")));
  roots.push(root);
  return root;
}
afterEach(async () => {
  state.folder = "/workspaces/project";
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("active sandbox instructions", () => {
  it("identifies an unconfined execution service", async () => {
    expect(await instructions(new LocalExecutionContext(null))).toContain("none");
  });

  it("reports the active native filesystem and network permissions", async () => {
    const root = await workspace();
    const text = await instructions(
      new NativeExecutionContext(root, { workspaceWrite: false, network: false }),
    );
    expect(text).toContain(`Workspace: ${root} (read-only)`);
    expect(text).toContain("network access: disabled");
  });

  it.each([0, 1])(
    "reports mapped Docker workspace and actual access (exit %s)",
    async (exitCode) => {
      state.root = await workspace();
      await mkdir(join(state.root, "subdir"));
      state.exitCode = exitCode;
      const execution = new DockerExecutionContext(join(state.root, "subdir"), {
        configPath: ".devcontainer/devcontainer.json",
      });
      try {
        const text = await instructions(execution);
        expect(state.exec).toEqual([
          "exec",
          "-u",
          "developer",
          "container",
          "test",
          "-w",
          "/workspaces/project/subdir",
        ]);
        expect(text).toContain(
          `/workspaces/project/subdir (${exitCode === 0 ? "writable" : "not writable"}`,
        );
        expect(text).toContain("Host escape is unavailable");
        expect(text).toContain("filesystem and mount configuration");
      } finally {
        await execution.dispose();
      }
    },
  );

  it("surfaces a failed Docker access probe instead of claiming a read-only workspace", async () => {
    state.root = await workspace();
    state.exitCode = 2;
    const execution = new DockerExecutionContext(state.root, {
      configPath: ".devcontainer/devcontainer.json",
    });
    try {
      await expect(instructions(execution)).rejects.toThrow("check workspace access failed");
    } finally {
      await execution.dispose();
    }
  });

  it("refreshes guidance after a Docker rebuild or backend switch without probing unchanged turns", async () => {
    const root = (state.root = await workspace());
    state.exitCode = 0;
    state.probes = 0;
    const fake = new FakeProvider(Array.from({ length: 6 }, () => textStep("done")));
    const stream = fake.stream.bind(fake);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = Object.assign(fake, {
      stream(request: ModelRequest) {
        requests.push(request);
        return stream();
      },
    });
    const service = new HarnessService({
      codeEvaluator: unusedCodeEvaluator,
      store: new InMemoryStore(),
      home: join(root, "home"),
      plugins: [sandboxPlugin, { id: "fake", providers: () => [provider] }],
    });
    const conversation = await service.createConversation({
      cwd: root,
      overrides: {
        model: { provider: "fake", model: "fake" },
        plugins: {
          sandbox: { backend: "docker" },
        },
      },
    });
    try {
      await service.send(conversation.id, "go");
      await service.whenIdle(conversation.id);
      await service.send(conversation.id, "continue");
      await service.whenIdle(conversation.id);
      expect(state.probes).toBe(1);
      expect(requests).toHaveLength(2);
      expect(textOf(requestGuidance(requests[1]))).toContain("/workspaces/project (writable");
      const execution = service.service(conversation.id, "execution");
      if (!(execution instanceof DockerExecutionContext)) throw new Error("expected Docker");
      await execution.stop();
      await service.send(conversation.id, "just reply in chat");
      await service.whenIdle(conversation.id);
      state.folder = "/workspaces/rebuilt";
      await execution.rebuild();
      await service.send(conversation.id, "inspect rebuilt workspace");
      await service.whenIdle(conversation.id);
      expect(state.probes).toBe(2);
      await service.setPluginConfig(conversation.id, "sandbox", { backend: "none" });
      await service.deactivateSession(conversation.id, { force: true });
      await service.prepare(conversation.id);
      for (const prompt of ["check new backend", "continue"]) {
        await service.send(conversation.id, prompt);
        await service.whenIdle(conversation.id);
      }
      expect(requests).toHaveLength(6);
      const notices = requests[5]!.items.flatMap(({ item }) =>
        item.type === "context" && item.key === "sandbox" ? [textOf(item.content)] : [],
      );
      expect(notices).toHaveLength(4);
      expect(notices[0]).toContain("/workspaces/project (writable");
      expect(notices[1]).toContain("stopped");
      expect(notices[2]).toContain("/workspaces/rebuilt (writable");
      expect(notices[3]).toContain("none");
    } finally {
      await service.deactivateSession(conversation.id, { force: true });
    }
  });
});
