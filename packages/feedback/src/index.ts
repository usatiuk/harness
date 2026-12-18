import { mkdir, readdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { readGlobalSettings, updateGlobalPluginConfig } from "@harness/config";
import type { Store, ConversationId, ItemId } from "@harness/protocol";
import type { SecretStore } from "@harness/secrets";
import type { HarnessRpcSession } from "@harness/service";
import {
  feedbackSettingsSchema,
  feedbackStatusRequest,
  feedbackConfigureRequest,
  feedbackVoteRequest,
  feedbackRetryRequest,
  feedbackDecisionsRequest,
  feedbackClearRequest,
} from "./client.ts";

import {
  feedbackBranch,
  feedbackDecisions,
  nativeChatRequest,
  MAX_EVIDENCE_BYTES,
  EVIDENCE_KEY,
} from "./evidence.ts";
export { evidenceRecorder } from "./evidence.ts";

const execute = promisify(execFile);
export const feedbackTokenKey = (endpoint: string): string =>
  `feedback:${encodeURIComponent(endpoint.replace(/\/+$/u, ""))}:token`;
const MAX_BYTES = MAX_EVIDENCE_BYTES;
export const feedbackPlugin = {
  id: "feedback",
  configScope: "global" as const,
  configSchema: feedbackSettingsSchema,
  create: () => ({ id: "feedback" }),
};
interface Pending {
  endpoint: string;
  body: unknown;
  status: "queued" | "delivered";
  attempts: number;
  error?: string;
}

/** Durable local outbox, separate from the canonical immutable execution log. */
export class FeedbackRuntime {
  private readonly directory: string;
  private timer: ReturnType<typeof setInterval> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private closing = false;
  constructor(
    private readonly home: string,
    private readonly store: Store,
    private readonly secrets: SecretStore,
  ) {
    this.directory = join(home, "feedback");
  }
  async start(): Promise<void> {
    await mkdir(join(this.directory, "delivered"), { recursive: true, mode: 0o700 });
    this.timer = setInterval(() => {
      void this.retry().catch(() => {
        /* RPC exposes queue status; durable entries survive. */
      });
    }, 15000);
    this.timer.unref();
    void this.retry().catch(() => {});
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    await this.tail;
  }
  private async config() {
    return feedbackSettingsSchema.parse(
      (await readGlobalSettings(this.home)).plugins?.["feedback"] ?? {},
    );
  }
  async captureEnabled(): Promise<boolean> {
    return (await this.config()).enabled;
  }
  private async files(): Promise<string[]> {
    const entries = await readdir(this.directory, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  }
  private async paths() {
    return (await readdir(this.directory)).filter((name) => /^[a-f\d-]{36}\.json$/u.test(name));
  }
  private async save(id: string, value: Pending) {
    const temporary = join(this.directory, `${id}.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    if (value.status === "delivered") {
      // Keep only a small idempotency receipt; originals remain in Harness/MAI.
      const body = value.body as {
        id: string;
        selected_item_id: string;
        conversation_id: string;
        vote: string;
        comment: string;
      };
      await writeFile(
        temporary,
        JSON.stringify({
          ...value,
          body: {
            id: body.id,
            selected_item_id: body.selected_item_id,
            conversation_id: body.conversation_id,
            vote: body.vote,
            comment: body.comment,
          },
        }),
        { mode: 0o600 },
      );
      await rename(temporary, join(this.directory, "delivered", `${id}.json`));
      await rm(join(this.directory, `${id}.json`), { force: true });
    } else await rename(temporary, join(this.directory, `${id}.json`));
  }
  async status() {
    const config = await this.config();
    let pending = 0,
      failed = 0;
    let storageBytes = await this.store.getPluginStateSize(EVIDENCE_KEY);
    for (const path of await this.files()) storageBytes += (await stat(path)).size;
    for (const path of await this.paths()) {
      const entry = JSON.parse(await readFile(join(this.directory, path), "utf8")) as Pending;
      if (entry.status === "queued") {
        pending++;
        if (entry.error) failed++;
      }
    }
    return {
      ...config,
      configured: Boolean(await this.secrets.get(feedbackTokenKey(config.endpoint))),
      pending,
      failed,
      storageBytes,
    };
  }
  retry(): Promise<void> {
    const run = this.tail.then(async () => {
      const config = await this.config();
      if (!config.enabled || this.closing) return;
      for (const path of await this.paths()) {
        if (this.closing) return;
        const entry = JSON.parse(await readFile(join(this.directory, path), "utf8")) as Pending;
        if (entry.status === "delivered") continue;
        // A settings edit cannot silently reroute previously captured private evidence.
        if (entry.endpoint !== config.endpoint) continue;
        const token = await this.secrets.get(feedbackTokenKey(entry.endpoint));
        if (!token) continue;
        entry.attempts++;
        try {
          const response = await fetch(`${entry.endpoint.replace(/\/$/u, "")}/api/cases`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify(entry.body),
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const result = (await response.json()) as { id?: string };
          if (result.id !== path.slice(0, -5)) throw new Error("Unexpected case acknowledgement");
          entry.status = "delivered";
          delete entry.error;
        } catch (error) {
          entry.error =
            error instanceof Error && /^HTTP \d+$/u.test(error.message)
              ? error.message
              : "Delivery failed; retained locally";
        }
        await this.save(path.slice(0, -5), entry);
      }
    });
    this.tail = run.catch(() => {});
    return run;
  }
  register(session: HarnessRpcSession): void {
    session.onRequest(feedbackStatusRequest, () => this.status());
    session.onRequest(feedbackConfigureRequest, async ({ token, ...config }) => {
      if (token !== null) await this.secrets.set(feedbackTokenKey(config.endpoint), token);
      await updateGlobalPluginConfig(this.home, "feedback", config, { replace: true });
      return null;
    });
    session.onRequest(feedbackRetryRequest, async () => {
      await this.retry();
      return null;
    });
    session.onRequest(feedbackClearRequest, async () => {
      await this.store.deletePluginState(EVIDENCE_KEY);
      for (const path of await this.files()) await rm(path, { force: true });
      return null;
    });
    session.onRequest(feedbackDecisionsRequest, (params) =>
      session.runAttached(params.conversationId as ConversationId, async () => {
        const branch = await feedbackBranch(
          this.store,
          params.conversationId as ConversationId,
          params.itemId as ItemId,
        );
        return {
          version: 1 as const,
          conversationId: params.conversationId,
          itemId: params.itemId,
          ...(await feedbackDecisions(this.store, branch, 3 * 1024 * 1024)),
        };
      }),
    );
    session.onRequest(feedbackVoteRequest, async (params) => {
      const config = await this.config();
      if (!config.enabled || !(await this.secrets.get(feedbackTokenKey(config.endpoint))))
        throw new Error("Feedback is disabled or not configured");
      const conversationId = params.conversationId as ConversationId;
      return session.runAttached(conversationId, async () => {
        const filename = join(this.directory, `${params.id}.json`);
        try {
          const saved = await readFile(
            join(this.directory, "delivered", `${params.id}.json`),
            "utf8",
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return readFile(filename, "utf8");
          });
          const old = JSON.parse(saved) as Pending;
          const body = old.body as {
            selected_item_id: string;
            vote: string;
            comment: string;
            conversation_id: string;
          };
          if (
            body.selected_item_id !== params.itemId ||
            body.vote !== params.vote ||
            body.comment !== params.comment ||
            body.conversation_id !== params.conversationId
          )
            throw new Error("Feedback identity reused with different intent");
          return {
            id: params.id,
            status: old.status,
            url: `${old.endpoint}/#/feedback/${encodeURIComponent(params.id)}`,
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const branch = await feedbackBranch(this.store, conversationId, params.itemId as ItemId);
        const { conversation, selected, decision, trace, annotatedTranscript, links } = branch;
        let repository: unknown = { status: "not_available" };
        if (conversation.workspaceRoot) {
          try {
            const options = {
              cwd: conversation.workspaceRoot,
              timeout: 3000,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
            };
            const [revision, status, patch] = await Promise.all([
              execute("git", ["rev-parse", "HEAD"], options),
              execute("git", ["status", "--porcelain=v1"], options),
              execute("git", ["diff", "HEAD", "--no-ext-diff", "--no-textconv"], options),
            ]);
            repository = {
              revision: revision.stdout.trim(),
              status: status.stdout,
              patch: patch.stdout,
              untracked_contents: "not captured",
              replay: "not guaranteed",
            };
          } catch {
            repository = { status: "capture_unavailable_or_over_limit" };
          }
        }
        const originalOutputs = annotatedTranscript.filter(
          (item) => branch.attemptId && links.get(item.id) === branch.attemptId,
        );
        const effective = trace?.request as
          { items?: { item: unknown; payload?: unknown }[] } | undefined;
        const exportedRequest = effective
          ? { ...effective, items: effective.items?.map(({ item }) => ({ item })) }
          : null;
        // Opaque provider-native reasoning stays in Harness. Chat request bodies
        // contain explicit text and function calls; other native formats are not SFT inputs here.
        const body = {
          version: 1,
          id: params.id,
          vote: params.vote,
          comment: params.comment,
          conversation_id: params.conversationId,
          selected_item_id: selected.id,
          evidence: {
            conversation,
            selected,
            decision,
            invocation_id: branch.attemptId ?? null,
            effective_request: exportedRequest,
            native_request: nativeChatRequest(trace),
            transcript: annotatedTranscript,
            original_outputs: originalOutputs,
            repository,
            limitations: [
              trace?.limitation ?? "Historical invocation input unavailable",
              "Reasoning content is provider-exposed text or summary; opaque artifacts are not internal reasoning",
              "No environment variables, credential headers or opaque provider payloads exported; non-chat native body remains in Harness",
            ],
          },
        };
        if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES)
          throw new Error("Evidence exceeds 32 MiB; vote was not saved");
        const earlier = await feedbackDecisions(
          this.store,
          branch,
          MAX_BYTES - Buffer.byteLength(JSON.stringify(body)) - 64,
        );
        const enriched = {
          ...body,
          evidence: {
            ...body.evidence,
            decisions: earlier.decisions,
            limitations: [...body.evidence.limitations, ...earlier.limitations],
          },
        };
        if (Buffer.byteLength(JSON.stringify(enriched)) > MAX_BYTES) {
          enriched.evidence.decisions = [];
          enriched.evidence.limitations = [
            ...body.evidence.limitations.slice(0, -1),
            "Opaque artifacts excluded. Earlier decisions omitted: 32 MiB capture limit.",
          ];
        }
        await this.save(params.id, {
          endpoint: config.endpoint,
          body: enriched,
          status: "queued",
          attempts: 0,
        });
        void this.retry().catch(() => {});
        return {
          id: params.id,
          status: "queued" as const,
          url: `${config.endpoint}/#/feedback/${encodeURIComponent(params.id)}`,
        };
      });
    });
  }
}
