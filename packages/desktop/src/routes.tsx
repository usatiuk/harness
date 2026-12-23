import { SettingsPage, type GatewayCreatedError } from "./routes/settings.tsx";
import { settingsLoader } from "./routes/settings-location.ts";
import { ComposerSettings } from "./components/appearance-controls.tsx";
import { ActionFeedback, type ActionResult } from "./components/action-feedback.tsx";
import type { InstructionsReadResult } from "./components/instructions-settings.tsx";
import TextareaAutosize from "react-textarea-autosize";
import type { ComposerDrafts } from "./composer-drafts.ts";
import { ImagePreviews } from "./components/image-previews.tsx";
import { RetryStatusLine } from "./components/retry-status.tsx";
import {
  readImageFiles,
  readComposerPaths,
  readClipboardFiles,
  needsClipboardRead,
  type ComposerFiles,
} from "./image-files.ts";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { QuestionRequestForm } from "./components/question-request.tsx";
import { questionResponseSchema } from "@harness/protocol";
import { FeedbackControls } from "./components/feedback-controls.tsx";
import { APP_NAME } from "./app-name.ts";
import { NewWorktreeOption, WorktreeControl } from "./components/worktree-controls.tsx";
import { ActivityOwner, SubagentHeading } from "./components/subagent-control.tsx";
import { RightSidebarLayout } from "./components/right-sidebar.tsx";
import { SidebarLayout } from "./components/sidebar.tsx";
import { ModelSelect, modelKey } from "./components/model-select.tsx";
import {
  memo,
  useCallback,
  useMemo,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Link,
  matchPath,
  NavLink,
  Outlet,
  redirect,
  useFetcher,
  useLoaderData,
  useNavigation,
  useNavigate,
  useRouteError,
  useRouteLoaderData,
  useRevalidator,
  useSearchParams,
  useLocation,
  useParams,
  type ActionFunctionArgs,
} from "react-router";
import { open } from "@tauri-apps/plugin-dialog";
import { createSessionRouter, sessionBasename } from "./session-router.tsx";
import { openUrl } from "@tauri-apps/plugin-opener";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { editPresentation } from "@harness/client-features/edit-presentation";
import type { Cell, State } from "@harness/client-features/transcript-reducer";
import type { ClientApproval } from "@harness/approval/client";
import {
  textOf,
  imageContentsSchema,
  type ImageContent,
  type Conversation,
  type ConversationId,
} from "@harness/protocol";
import {
  appAuthLogoutRequest,
  appSettingsUpdateRequest,
  appInstructionsRequest,
  appInstructionsUpdateRequest,
  appProviderConfigUpdateRequest,
  appProviderCreateRequest,
  type AppSettings,
} from "@harness/server/client-protocol";
import type { TranscriptRow, TranscriptStep } from "./transcript.ts";
import { DesktopSession, type ConversationView, type ConversationSnapshot } from "./session.ts";
import {
  Button,
  Input,
  Select,
  SelectItem,
  IconButton,
  PopoverControl,
  Confirmation,
  Dialog,
  CollapseGrid,
  Disclosure,
} from "./ui.tsx";
import { useComposerPreferences } from "./appearance.ts";
import { composerKey } from "./preferences.ts";
import { ContextUsage, LastTurnStats, RequestStats } from "./components/usage-inspector.tsx";
import { ConversationCanvas } from "./components/conversation-canvas.tsx";
import {
  FolderOpen,
  GitBranch,
  LoaderCircle,
  Send,
  Square,
  ChevronDown,
  ChevronRight,
  Settings2,
  Paperclip,
  BookOpen,
  PenLine,
  Code,
  Search,
  Terminal,
  Wrench,
  GitFork,
  Copy,
  Check,
  X,
} from "lucide-react";

const composerFields = [
  "turn",
  "pendingInput",
  "agentContext",
  "contextMeasurements",
  "cacheRead",
  "usage",
  "cost",
  "costIncomplete",
  "usageIncomplete",
  "lastTurn",
] as const satisfies readonly (keyof State)[];
type RootData = { settings: AppSettings };
const basename = (path: string | null): string =>
  path === null ? "Conversation" : (path.split(/[/\\]/u).filter(Boolean).at(-1) ?? path);
const field = (data: FormData, name: string): string => {
  const value = data.get(name);
  if (typeof value !== "string") throw new Error(`Missing ${name}`);
  return value;
};
// The RPC patches top-level settings. Nested settings (e.g. approval) are atomic;
// an edit must not send any unrelated model, host, or permission preferences.
function defaultSettingsPatch(
  setting: string,
  data: FormData,
  savedModel: AppSettings["settings"]["model"] | undefined,
) {
  function modelValue(name: string, presetName?: string) {
    const selection = field(data, name);
    if (!selection) return null;
    const [provider, model] = selection.split("\u0000");
    const preset = presetName
      ? field(data, presetName) || null
      : savedModel?.provider === provider && savedModel?.model === model
        ? (savedModel?.preset ?? null)
        : null;
    return { provider, model, preset };
  }
  switch (setting) {
    case "model":
      return { model: modelValue("model") };
    case "sandbox":
      return { sandbox: field(data, "sandbox") };
    case "showToolNames":
      return { showToolNames: data.has("showToolNames") };
    case "approval":
      return {
        approval: {
          inWorkspace: field(data, "inWorkspace"),
          outOfWorkspace: field(data, "outOfWorkspace"),
          humanApprovalTimeoutSeconds: Number(field(data, "humanApprovalTimeoutSeconds")),
        },
      };
    case "autoApproval": {
      const enabled = field(data, "autoApproval");
      if (enabled !== "true" && enabled !== "false")
        throw new Error("Invalid auto approver setting");
      return {
        autoApproval: {
          enabled: enabled === "true",
          timeoutSeconds: Number(field(data, "autoApprovalTimeoutSeconds")),
          model: modelValue("reviewerModel", "reviewerPreset"),
        },
      };
    }
    case "conversationTitleModel":
      return { conversationTitleModel: modelValue("titleModel", "titlePreset") };
    case "subagents":
      return {
        subagents: {
          maxDepth: Number(field(data, "subagentMaxDepth")),
          maxChildren: Number(field(data, "subagentMaxChildren")),
        },
      };
    case "timeouts":
      return {
        timeouts: {
          hostStartupSeconds: Number(field(data, "hostStartupSeconds")),
          shellSeconds: Number(field(data, "shellSeconds")),
          providerDiscoverySeconds: Number(field(data, "providerDiscoverySeconds")),
          codeCpuSeconds: Number(field(data, "codeCpuSeconds")),
        },
      };
    case "modelRetries":
      return {
        modelRetries: {
          attempts: Number(field(data, "modelRetriesAttempts")),
          backoffMs: Number(field(data, "modelRetriesBackoffMs")),
        },
      };
    case "compactionThresholdTokens": {
      const threshold = field(data, "compactionThresholdTokens");
      return { compactionThresholdTokens: threshold === "" ? null : Number(threshold) };
    }
    default:
      throw new Error(`Unknown default setting: ${setting}`);
  }
}
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const conversationLabel = (conversation: Conversation, view?: ConversationSnapshot): string => {
  const title = view?.conversation.title ?? conversation.title;
  if (title) return title;
  const user = view?.state.cells.findLast((cell) => cell.kind === "user");
  return user?.kind === "user"
    ? user.text.split("\n")[0]!.slice(0, 64)
    : `${basename(conversation.workspaceRoot)} · ${new Date(conversation.createdAt).toLocaleString()}`;
};

export function createDesktopRouter(
  session: DesktopSession,
  drafts: ComposerDrafts,
  connections: { controls: ReactNode; local: boolean; label: ReactNode; restart(): Promise<void> },
) {
  const routeKey = session.storageKey("route");
  const routeBase = sessionBasename(routeKey);
  const { getDraft, updateDraft, subscribeDrafts, submitDraft, restoreDraft } = drafts;
  const draftKey = (id: string) => session.storageKey(`draft:${id}`);
  const useLive = (): void => {
    useSyncExternalStore(session.subscribe, session.snapshot);
  };

  async function action({
    request,
  }: ActionFunctionArgs): Promise<ActionResult | GatewayCreatedError | Response> {
    try {
      const data = await request.formData();
      const intent = field(data, "intent");
      switch (intent) {
        case "fork": {
          const result = await session.domain.forkBefore(
            field(data, "conversationId") as ConversationId,
            field(data, "itemId") as import("@harness/protocol").ItemId,
          );
          updateDraft(draftKey(result.conversation.id), (draft) => ({
            ...draft,
            text: textOf(result.draft),
            images: result.draft.filter((block): block is ImageContent => block.type === "image"),
          }));
          await session.refreshSidebar();
          return redirect(`/conversations/${result.conversation.id}`);
        }
        case "rename":
          await session.client.setTitle(field(data, "conversationId"), field(data, "title"));
          return { ok: true };
        case "approval": {
          const decision = field(data, "decision");
          if (decision !== "allow" && decision !== "deny")
            throw new Error("Invalid approval decision");
          await session.plugins.approvals.respond(field(data, "requestId"), decision);
          return { ok: true };
        }
        case "question": {
          const response =
            data.get("dismiss") === "true"
              ? { status: "dismissed" as const }
              : questionResponseSchema.parse(JSON.parse(field(data, "response")));
          await session.plugins.questions.respond(field(data, "requestId"), response);
          return { ok: true };
        }
        case "older":
          await session.older(field(data, "conversationId"));
          return { ok: true };
        case "stop":
          await session.domain.deliver(
            field(data, "conversationId") as ConversationId,
            "",
            "interrupt",
          );
          return { ok: true };
        case "model": {
          const [provider, model] = field(data, "model").split("\u0000");
          if (!provider || !model) throw new Error("Select a model");
          await session.domain.setModel(field(data, "conversationId") as ConversationId, {
            provider,
            model,
          });
          return { ok: true };
        }
        case "preset": {
          const id = field(data, "conversationId") as ConversationId;
          const view = await session.load(id);
          await session.domain.setPreset(
            id,
            view.conversation.config.model,
            field(data, "preset") || undefined,
          );
          return { ok: true };
        }
        case "sandbox": {
          const id = field(data, "conversationId") as ConversationId;
          const view = await session.load(id);
          if (view.state.turn.status === "running")
            throw new Error("Stop the running turn before changing sandbox");
          await session.domain.setPluginConfig(
            id,
            "sandbox",
            { backend: field(data, "sandbox") },
            { saveGlobal: true },
          );
          const result = await session.client.reload(id, true);
          if (result.status === "busy")
            throw new Error("Conversation became busy; stop it and apply the sandbox again");
          return { ok: true };
        }
        case "rebuild":
          await session.plugins.rebuildSandbox(field(data, "conversationId") as ConversationId);
          return { ok: true };
        case "sandbox-stop":
          await session.plugins.stopSandbox(field(data, "conversationId") as ConversationId);
          return { ok: true };
        case "activity-kill":
          await session.plugins
            .activities(field(data, "conversationId") as ConversationId)
            .kill(field(data, "activityId"));
          return { ok: true };
        case "login": {
          await session.login(
            {
              provider: field(data, "provider"),
              key: data.has("key") ? field(data, "key") : null,
              flow: field(data, "flow"),
            },
            request.signal,
          );
          return {
            ok: true,
            restartRequired: true,
            message: "Signed in. Restart Harness to apply the provider.",
          };
        }
        case "logout":
          await session.client.peer.request(appAuthLogoutRequest, {
            provider: field(data, "provider"),
          });
          return {
            ok: true,
            restartRequired: true,
            message: "Stored credentials removed. Restart Harness to apply the change.",
          };
        case "add-litellm": {
          const id = field(data, "id").trim();
          await session.client.peer.request(appProviderCreateRequest, {
            id,
            type: "litellm",
            label: field(data, "label").trim() || id,
            config: { baseUrl: field(data, "baseUrl").trim(), apiKey: { stored: true } },
          });
          const key = field(data, "key");
          if (key) {
            try {
              await session.login({ provider: id, key, flow: "browser" }, request.signal);
            } catch (error) {
              return {
                ok: false,
                gatewayCreated: true,
                message: `Provider saved, but the API key was not stored: ${errorMessage(error)}. Use its sign-in field to try again.`,
              };
            }
          }
          return {
            ok: true,
            restartRequired: true,
            message: "LiteLLM saved. Restart the server to load its models.",
          };
        }
        case "provider-settings": {
          const provider = session.settings?.providers.find(
            (entry) => entry.id === field(data, "provider"),
          );
          if (!provider) throw new Error("Unknown provider connection");
          const patch: Record<string, boolean> = {};
          for (const setting of provider.settings) {
            const value = field(data, `setting:${setting.key}`);
            if (value !== "true" && value !== "false")
              throw new Error(`Invalid ${setting.title} setting`);
            if ((value === "true") !== setting.value) patch[setting.key] = value === "true";
          }
          if (!Object.keys(patch).length)
            return { ok: true, message: "Provider settings unchanged." };
          await session.client.peer.request(appProviderConfigUpdateRequest, {
            provider: provider.id,
            patch,
          });
          return {
            ok: true,
            restartRequired: true,
            message: "Provider settings saved. Restart the server to apply the change.",
          };
        }
        case "worktree-directory":
          await session.client.peer.request(appSettingsUpdateRequest, {
            worktreeDirectory: field(data, "worktreeDirectory").trim() || null,
          });
          return { ok: true, message: "Worktree directory saved." };
        case "server-settings":
          await session.client.peer.request(appSettingsUpdateRequest, {
            keepServerRunning: data.get("keepServerRunning") === "on",
          });
          return { ok: true, message: "Server settings saved." };
        case "instructions":
          await session.client.peer.request(appInstructionsUpdateRequest, {
            content: field(data, "content"),
          });
          return {
            ok: true,
            message: "Instructions saved. Applies to new or reloaded conversations.",
          };
        case "settings": {
          const setting = field(data, "setting");
          const patch = defaultSettingsPatch(setting, data, session.settings?.settings.model);
          await session.client.peer.request(
            appSettingsUpdateRequest,
            appSettingsUpdateRequest.params.parse(patch),
          );
          return {
            ok: true,
            message:
              setting === "compactionThresholdTokens"
                ? "Settings saved. Restart the server to apply compaction changes to already-loaded conversations."
                : "Settings saved.",
          };
        }
        default:
          throw new Error(`Unknown action: ${String(intent)}`);
      }
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  }

  function RestartButton() {
    const returnFocus = useRef<HTMLDivElement>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const [confirmRestart, setConfirmRestart] = useState(false);
    return (
      <div className="restart" ref={returnFocus} tabIndex={-1}>
        <p className="muted">
          Restart saves history and stops all conversations, commands and pending approvals.
        </p>
        <Button
          disabled={busy}
          onClick={() => {
            const running = [...session.views.values()].some(
              (view) =>
                view.state.turn.status === "running" ||
                session.plugins.runningActivities(view.conversation.id) > 0,
            );
            if (running) {
              setConfirmRestart(true);
              return;
            }
            setBusy(true);
            void connections.restart().catch((cause: unknown) => {
              setError(errorMessage(cause));
              setBusy(false);
            });
          }}
        >
          {busy ? "Restarting…" : "Restart Harness"}
        </Button>
        <Confirmation
          acceptedFocusRef={returnFocus}
          open={confirmRestart}
          onOpenChange={setConfirmRestart}
          title="Restart Harness?"
          description="Restart saves history and stops all conversations, commands and pending approvals."
          confirmLabel="Restart Harness"
          onConfirm={() => {
            setBusy(true);
            void connections.restart().catch((cause: unknown) => {
              setError(errorMessage(cause));
              setBusy(false);
            });
          }}
        />
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>
    );
  }
  function Approval({ approval }: { approval: ClientApproval }) {
    const fetcher = useFetcher<ActionResult>();
    return (
      <section className="approval" aria-label="Approval request">
        <strong>Allow {approval.call.name}?</strong>
        {approval.relationship && <span className="muted">{approval.relationship}</span>}
        <pre>
          {typeof approval.call.args === "string"
            ? approval.call.args
            : JSON.stringify(approval.call.args, null, 2)}
        </pre>
        <fetcher.Form method="post" action="/actions" className="button-row">
          <Input type="hidden" name="intent" value="approval" />
          <Input type="hidden" name="requestId" value={approval.requestId} />
          <Button type="submit" name="decision" value="deny" disabled={fetcher.state !== "idle"}>
            Deny
          </Button>
          <Button
            type="submit"
            variant="accent"
            name="decision"
            value="allow"
            disabled={fetcher.state !== "idle"}
          >
            Allow
          </Button>
        </fetcher.Form>
        <ActionFeedback data={fetcher.data} />
      </section>
    );
  }
  function savePreference(key: string, value: string): boolean {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
      return false;
    }
  }
  function Layout() {
    const { pathname, search } = useLocation();
    useEffect(() => {
      savePreference(routeKey, pathname + search);
    }, [pathname, search]);
    useSyncExternalStore(session.subscribeSidebar, session.sidebarSnapshot);
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    const navigation = useNavigation();
    const loadingConversation =
      navigation.state === "loading" &&
      matchPath(`${routeBase}/conversations/:conversationId`, navigation.location.pathname) !==
        null;
    const renderConversation = (conversation: Conversation) => {
      const view = session.views.get(conversation.id);
      const status = view?.approvals.size
        ? "Approval needed"
        : view?.state.turn.status === "running"
          ? "Running"
          : view?.state.turn.status === "failed"
            ? "Failed"
            : "";
      return (
        <NavLink
          key={conversation.id}
          to={`/conversations/${conversation.id}`}
          title={conversation.workspaceRoot ?? undefined}
        >
          <span className="conversation-title">{conversationLabel(conversation, view)}</span>
          {conversation.originalWorkspaceRoot &&
            conversation.workspaceRoot !== conversation.originalWorkspaceRoot && (
              <GitBranch size={12} aria-label="Worktree" />
            )}
          {status === "Running" ? (
            <LoaderCircle
              size={12}
              className="conversation-running loading-icon"
              role="img"
              aria-label="Running"
            />
          ) : (
            status && (
              <span
                className={`conversation-status-mark ${view?.approvals.size ? "approval-status" : view?.state.turn.status === "failed" ? "failed-status" : ""}`}
                aria-label={status}
                title={status}
              />
            )
          )}
          {session.unread.has(conversation.id) && (
            <span className="conversation-status-mark" aria-label="Unread" title="Unread" />
          )}
        </NavLink>
      );
    };
    return (
      <SidebarLayout
        key={session.storageKey("sidebar-groups")}
        session={session}
        controls={connections.controls}
        renderConversation={renderConversation}
      >
        <main>
          {session.disconnected && (
            <div className="connection-error" role="alert">
              <strong>{session.disconnected}</strong>
              <RestartButton />
            </div>
          )}
          {loadingConversation && (
            <div className="navigation-status" role="status">
              Loading conversation…
            </div>
          )}
          {loadingConversation &&
            [...session.views.values()].flatMap((view) =>
              [...view.approvals.values()].map((approval) => (
                <Approval key={approval.requestId} approval={approval} />
              )),
            )}
          <Outlet />
        </main>
      </SidebarLayout>
    );
  }
  function SandboxOptions({ selected }: { selected: string }) {
    const labels = { none: "None", native: "Native", docker: "Docker / devcontainer" };
    const backends = session.settings?.sandboxBackends;
    return (
      <>
        {backends?.map((backend) => (
          <SelectItem key={backend} value={backend}>
            {labels[backend]}
          </SelectItem>
        ))}
        {selected === "native" && backends && !backends.includes("native") && (
          <SelectItem disabled value="native">
            Native — unavailable
          </SelectItem>
        )}
      </>
    );
  }
  function ModelPicker({
    selection,
    preset,
    onModel,
    onPreset,
    creating,
    modelDisabled = false,
    presetDisabled = false,
    children,
  }: {
    selection: string;
    preset: string;
    onModel: (value: string) => void;
    onPreset: (value: string) => void;
    creating?: boolean;
    modelDisabled?: boolean;
    presetDisabled?: boolean;
    children?: ReactNode;
  }) {
    const model = selection.split("\u0000")[1];
    const catalog = session.domain
      .availableModels()
      .find((entry) => modelKey(entry.provider, entry.model) === selection);
    const presets = catalog?.presets ?? [];
    return (
      <PopoverControl
        label="Model and preset"
        layout="inspector"
        align="start"
        trigger={
          <Button
            variant="ghost"
            className="composer-chip"
            aria-label={
              creating
                ? "Choose model"
                : `Model and preset: ${catalog?.label ?? model}${preset ? ` · ${preset}` : ""}`
            }
          >
            <span>
              {catalog?.label ?? model}
              {preset
                ? ` · ${presets.find((entry) => entry.value === preset)?.label ?? preset}`
                : ""}
            </span>
            <ChevronDown size={12} aria-hidden="true" />
          </Button>
        }
      >
        <div className="picker-form">
          <label>
            Model
            <ModelSelect
              label={creating ? "New conversation model" : "Conversation model"}
              models={session.domain.availableModels()}
              providers={session.settings?.providers ?? []}
              value={selection}
              disabled={modelDisabled}
              onValueChange={onModel}
            />
          </label>
          <p className="field-hint">
            {catalog?.contextWindow
              ? `${catalog.contextWindow.toLocaleString()} context`
              : catalog?.maxInputTokens
                ? catalog.maxInputTokens.toLocaleString() + " input tokens"
                : "Context capacity unknown"}
            {catalog?.reasoning?.supported ? " · Reasoning supported" : ""}
          </p>
        </div>
        {(presets.length > 0 || preset) && (
          <div className="picker-form">
            <label>
              Preset
              <Select
                aria-label={creating ? "New conversation preset" : "Conversation preset"}

                value={preset ?? ""}
                disabled={presetDisabled}
                onValueChange={onPreset}
              >
                <SelectItem value="">Default</SelectItem>
                {preset && !presets.some((entry) => entry.value === preset) && (
                  <SelectItem value={preset}>{preset} — unavailable</SelectItem>
                )}
                {presets.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value}>
                    {entry.label ?? entry.value}
                  </SelectItem>
                ))}
              </Select>
            </label>
          </div>
        )}
        {children}
      </PopoverControl>
    );
  }
  function NewConversation() {
    const [search] = useSearchParams();
    const { key } = useLocation();
    return <ConversationSetup key={key} projectDirectory={search.get("cwd")} />;
  }
  function ConversationSetup({ projectDirectory }: { projectDirectory: string | null }) {
    const { settings } = useRouteLoaderData<RootData>("app")!;
    const navigate = useNavigate();
    const mounted = useRef(false);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    const [cwd, changeDirectory] = useState(
      projectDirectory ??
        localStorage.getItem(session.storageKey("last-directory")) ??
        settings.cwd,
    );
    const worktreeKey = (path: string) => session.storageKey("draft-worktree:" + path);
    const restoreWorktree = (path: string) => localStorage.getItem(worktreeKey(path)) === "1";
    const [newWorktree, setNewWorktree] = useState(() => restoreWorktree(cwd));
    function setCwd(path: string) {
      changeDirectory(path);
      setNewWorktree(restoreWorktree(path));
    }
    const navigation = useNavigation();
    const defaultModel = settings.settings.model ?? session.domain.defaultModel();
    const [selection, setSelection] = useState(modelKey(defaultModel.provider, defaultModel.model));
    const [preset, setPreset] = useState(defaultModel.preset ?? "");
    const available = session.domain
      .availableModels()
      .some((model) => modelKey(model.provider, model.model) === selection);
    const [backend, setBackend] = useState<string>(settings.settings.sandbox);
    const [toolMode, setToolMode] = useState<string>(settings.settings.toolMode);
    const [error, setError] = useState<string>();
    const disabled =
      !cwd.trim() ||
      !available ||
      !settings.sandboxBackends.some((mode) => mode === backend) ||
      navigation.state !== "idle" ||
      Boolean(session.disconnected);
    const folder = (
      <>
        <div className="folder-field">
          <label>
            Project folder
            <Input value={cwd} onChange={(event) => setCwd(event.target.value)} required />
          </label>
          {connections.local && (
            <Button
              type="button"
              onClick={() => {
                void open({ directory: true, multiple: false, title: "Choose project folder" })
                  .then((path) => {
                    if (typeof path === "string") setCwd(path);
                  })
                  .catch((cause: unknown) => setError(errorMessage(cause)));
              }}
            >
              <FolderOpen size={15} aria-hidden="true" /> Choose folder…
            </Button>
          )}
          {!connections.local && (
            <p className="muted">Enter a project path on {connections.label}.</p>
          )}
        </div>
        <NewWorktreeOption
          session={session}
          cwd={cwd}
          selected={newWorktree}
          setSelected={(selected) => {
            if (selected && !savePreference(worktreeKey(cwd), "1")) {
              setError("Local storage is full. The new worktree option was not selected.");
              return;
            }
            if (!selected) localStorage.removeItem(worktreeKey(cwd));
            setError(undefined);
            setNewWorktree(selected);
          }}
        />
      </>
    );
    const controls = (
      <>
        <PopoverControl
          label="Project folder"
          align="start"
          trigger={
            <Button
              variant="ghost"
              size="sm"
              className="composer-chip"
              aria-label="Project folder"
              aria-description={newWorktree ? "New Git worktree" : undefined}
              title={cwd}
            >
              {newWorktree && <GitBranch size={14} aria-hidden="true" />}
              <FolderOpen size={14} />
              <span>{basename(cwd) || "Choose folder"}</span>
              <ChevronDown size={12} />
            </Button>
          }
        >
          <div className="picker-form">{folder}</div>
        </PopoverControl>
        <ModelPicker
          creating
          selection={selection}
          preset={preset}
          onModel={(next) => {
            setSelection(next);
            setPreset("");
          }}
          onPreset={setPreset}
        />
        <PopoverControl
          label="New conversation execution"
          align="start"
          trigger={
            <Button variant="ghost" className="composer-chip" aria-label="Choose execution options">
              {backend === "docker" ? "Docker" : backend === "native" ? "Native" : "None"}
              <ChevronDown size={12} aria-hidden="true" />
            </Button>
          }
        >
          <div className="form-grid">
            <label>
              Sandbox
              <Select value={backend} onValueChange={(next) => setBackend(next)}>
                <SandboxOptions selected={backend} />
              </Select>
            </label>
            <label>
              Tool interface
              <Select value={toolMode} onValueChange={(next) => setToolMode(next)}>
                <SelectItem value="hybrid">Hybrid</SelectItem>
                <SelectItem value="code-only">Code only</SelectItem>
              </Select>
            </label>
          </div>
        </PopoverControl>
      </>
    );
    const notices = (
      <>
        {!available && (
          <p role="status" className="muted">
            The selected model is unavailable in this server. Restart after connecting its provider,
            or select an available model. <Link to="/settings">Connect a provider</Link>
          </p>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {backend === "docker" && (
          <p className="muted">Docker uses this folder’s devcontainer configuration.</p>
        )}
      </>
    );
    return (
      <ConversationCanvas
        rows={[]}
        running={false}
        renderRow={() => null}
        history={null}
        header={
          <header className="conversation-header">
            <div className="conversation-heading">
              <div className="conversation-title-display">
                <h1>New conversation</h1>
              </div>
            </div>
          </header>
        }
        dock={
          <Composer
            start={{
              key: draftKey("new:" + cwd),
              disabled,
              notices,
              controls,
              create: async (moveTo) => {
                const [provider, model] = selection.split("\u0000");
                await session.client.peer.request(
                  appSettingsUpdateRequest,
                  appSettingsUpdateRequest.params.parse({
                    model: { provider, model, preset: preset || null },
                    sandbox: backend,
                    toolMode,
                  }),
                );
                if (mounted.current) void router.revalidate();
                const id = await session.create(
                  cwd,
                  selection,
                  backend,
                  toolMode,
                  preset,
                  newWorktree,
                  (id) => {
                    moveTo(draftKey(id));
                    localStorage.removeItem(worktreeKey(cwd));
                    savePreference(session.storageKey("last-directory"), cwd);
                    if (mounted.current && router.state.navigation.state === "idle")
                      void navigate("/conversations/" + id, { replace: true });
                  },
                );
                await session.load(id);
                return id;
              },
            }}
          />
        }
      />
    );
  }

  function ConversationControls({ view }: { view: ConversationSnapshot }) {
    const model = useFetcher<ActionResult>();
    const preset = useFetcher<ActionResult>();
    const sandbox = useFetcher<ActionResult>();
    const control = useFetcher<ActionResult>();
    const [pendingSandbox, setPendingSandbox] = useState<FormData>();
    const sandboxTrigger = useRef<HTMLButtonElement>(null);
    const id = view.conversation.id;
    const selected = view.conversation.config.model;

    const backend =
      (view.conversation.config.plugins?.["sandbox"] as { backend?: string } | undefined)
        ?.backend ?? "none";
    const running = view.state.turn.status === "running";
    const disabled = Boolean(session.disconnected);
    return (
      <>
        <div className="conversation-controls">
          <ModelPicker
            selection={modelKey(selected.provider, selected.model)}
            preset={selected.preset ?? ""}
            modelDisabled={disabled || model.state !== "idle"}
            presetDisabled={disabled || preset.state !== "idle"}
            onModel={(next) =>
              void model.submit(
                { intent: "model", conversationId: id, model: next },
                { method: "post", action: "/actions" },
              )
            }
            onPreset={(next) =>
              void preset.submit(
                { intent: "preset", conversationId: id, preset: next },
                { method: "post", action: "/actions" },
              )
            }
          >
            <ActionFeedback data={model.data} />
            <ActionFeedback data={preset.data} />
          </ModelPicker>
          <PopoverControl
            label="Sandbox controls"
            layout="inspector"
            align="start"
            trigger={
              <Button
                ref={sandboxTrigger}
                variant="ghost"
                className="composer-chip"
                aria-label={`Sandbox: ${backend}`}
              >
                {backend === "docker" ? "Docker" : backend === "native" ? "Native" : "None"}
                <ChevronDown size={12} aria-hidden="true" />
              </Button>
            }
          >
            <sandbox.Form method="post" action="/actions" className="picker-form">
              <Input type="hidden" name="intent" value="sandbox" />
              <Input type="hidden" name="conversationId" value={id} />
              <label>
                Sandbox
                <Select
                  aria-label="Conversation sandbox"
                  name="sandbox"
                  value={backend}
                  disabled={running || disabled || sandbox.state !== "idle"}
                  onValueChange={(next) => {
                    const data = new FormData();
                    data.set("intent", "sandbox");
                    data.set("conversationId", id);
                    data.set("sandbox", next);
                    if (session.plugins.runningActivities(id) > 0) setPendingSandbox(data);
                    else void sandbox.submit(data, { method: "post", action: "/actions" });
                  }}
                >
                  <SandboxOptions selected={backend} />
                </Select>
              </label>
            </sandbox.Form>
            {running && <p className="muted">Stop the running turn before changing sandbox.</p>}
            {backend === "docker" && (
              <control.Form method="post" action="/actions" className="picker-form">
                <Input type="hidden" name="conversationId" value={id} />
                <div className="button-row">
                  <Button
                    type="submit"
                    name="intent"
                    value="rebuild"
                    disabled={disabled || control.state !== "idle"}
                  >
                    Rebuild
                  </Button>
                  <Button
                    type="submit"
                    variant="danger"
                    name="intent"
                    value="sandbox-stop"
                    disabled={disabled || control.state !== "idle"}
                  >
                    Stop container
                  </Button>
                </div>
                <p className="muted">Affects conversations sharing this container.</p>
              </control.Form>
            )}
            <ActionFeedback data={sandbox.data} />
            <ActionFeedback data={control.data} />
          </PopoverControl>
        </div>
        <Confirmation
          returnFocusRef={sandboxTrigger}
          open={Boolean(pendingSandbox)}
          onOpenChange={(open) => {
            if (!open) setPendingSandbox(undefined);
          }}
          title="Change sandbox?"
          description="Changing sandbox stops this conversation’s background work."
          confirmLabel="Change sandbox"
          onConfirm={() => {
            if (!pendingSandbox) throw new Error("Missing sandbox confirmation intent");
            void sandbox.submit(pendingSandbox, { method: "post", action: "/actions" });
          }}
        />
        <div className="control-feedback">
          <ActionFeedback data={model.data?.ok === false ? model.data : undefined} />
          <ActionFeedback data={preset.data?.ok === false ? preset.data : undefined} />
          <ActionFeedback data={sandbox.data?.ok === false ? sandbox.data : undefined} />
          <ActionFeedback data={control.data?.ok === false ? control.data : undefined} />
        </div>
      </>
    );
  }

  function toolIcon(name: string) {
    if (["write", "edit", "apply_patch"].includes(name)) return PenLine;
    if (name === "read" || name === "read_file") return BookOpen;
    if (name === "glob" || name === "grep" || name === "tool_search") return Search;
    if (name === "eval") return Code;
    if (name === "bash" || name === "powershell" || name === "exec") return Terminal;
    return Wrench;
  }

  function argumentPreview(cell: Extract<Cell, { kind: "tool" }>, boundary?: "begin" | "result") {
    return (
      boundary === "result"
        ? (cell.output ?? "")
        : typeof cell.args === "string"
          ? cell.args
          : JSON.stringify(cell.args)
    )
      .slice(0, 300)
      .replace(/\s+/g, " ");
  }

  const ToolCall = memo(function ToolCall({
    cell,
    boundary,
  }: {
    cell: Extract<Cell, { kind: "tool" }>;
    boundary?: "begin" | "result" | undefined;
  }) {
    const ToolIcon = toolIcon(cell.name);
    return (
      <Disclosure
        className={`cell tool ${boundary ? `eval-${boundary}` : ""} ${cell.status === "error" && boundary !== "begin" ? "failed" : ""}`}
        data-testid="tool-call"
        unmountOnExit
        scrollShadows
        title={
          <>
            <ToolIcon size={13} aria-hidden="true" className="tool-icon muted" />
            {cell.status === "error" && boundary !== "begin" && (
              <span className="tool-failure">Failed</span>
            )}
            <strong>{boundary ? `eval ${boundary}` : cell.name}</strong>
            <span className="tool-argument-preview">{argumentPreview(cell, boundary)}</span>
            {boundary !== "begin" && cell.approval?.responder === "auto" && (
              <RequestStats
                label={cell.approval.decision === "allow" ? "Auto-approved" : "Auto-denied"}
                title="Initial review"
                model={cell.approval.model?.model}
                usage={cell.approval.reviewUsage}
              />
            )}
            {cell.approvalProgress?.status === "reviewing" && (
              <span className="tool-status muted">awaiting approval</span>
            )}
          </>
        }
      >
        <ToolBody cell={cell} boundary={boundary} />
      </Disclosure>
    );
  });

  function ToolBody({
    cell,
    boundary,
  }: {
    cell: Extract<Cell, { kind: "tool" }>;
    boundary?: "begin" | "result" | undefined;
  }) {
    const edit = editPresentation(cell);
    const showDetails = !edit || cell.status !== "ok";
    const timeoutSettings = cell.output?.includes("(MCP tool execution limit)")
      ? "mcp"
      : cell.output?.includes("Code Mode CPU limit") || cell.approval?.reason?.includes("timed out")
        ? "defaults"
        : undefined;
    return (
      <>
        {cell.parentCallId && <p className="muted">Invoked by {cell.parentCallId}</p>}
        {edit &&
          edit.files.map((file, index) => (
            <section className="edit-diff" key={`${file.path}:${index}`}>
              <strong>{file.path}</strong>
              <pre>
                {file.lines.map((line, lineIndex) => (
                  <span key={lineIndex} className={`diff-${line.kind}`}>
                    {line.text}
                    {"\n"}
                  </span>
                ))}
              </pre>
            </section>
          ))}
        {showDetails && boundary !== "result" && (
          <>
            <h3>Arguments</h3>
            <pre>
              {typeof cell.args === "string" ? cell.args : JSON.stringify(cell.args, null, 2)}
            </pre>
          </>
        )}
        {showDetails && boundary !== "begin" && (
          <>
            <h3>Output</h3>
            <pre data-testid="tool-output">{cell.output ?? "Waiting for output…"}</pre>
            {cell.status === "error" && timeoutSettings && (
              <Link to={`/settings/${timeoutSettings}`}>Timeout settings</Link>
            )}
            {cell.images && <ImagePreviews images={cell.images} />}
          </>
        )}
        {cell.approval && cell.approval.responder !== "auto" && (
          <p className="muted">
            {cell.approval.decision === "allow" ? "Allowed" : "Denied"} by {cell.approval.responder}
          </p>
        )}
      </>
    );
  }

  function ActiveDuration({
    startedAt,
    label,
  }: {
    startedAt: number;
    label: "Thinking" | "Working";
  }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(timer);
    }, []);
    const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
    return (
      <>
        {label} for {seconds} s
      </>
    );
  }

  function hasWorkContent({ cell }: TranscriptStep) {
    if (cell.kind === "worked") return false;
    if (cell.kind === "tool") return true;
    if (cell.kind === "shell")
      return cell.streaming || cell.command.trim() !== "" || cell.text.trim() !== "";
    if (cell.kind === "plugin_message" && cell.images?.length) return true;
    return cell.text.trim() !== "";
  }

  function WorkItems({
    steps,
    onIntent,
  }: {
    steps: TranscriptStep[];
    onIntent?: (key: string, retained: boolean) => void;
  }) {
    const retain = (
      owner: HTMLElement,
      target: EventTarget,
      disclosure = false,
      focus: EventTarget | null = document.activeElement,
    ) => {
      if (!(target instanceof HTMLElement)) return;
      let entry = target;
      while (entry.parentElement && entry.parentElement !== owner) entry = entry.parentElement;
      if (entry.parentElement !== owner || (disclosure && entry !== target)) return;
      const key = steps[Array.prototype.indexOf.call(owner.children, entry)]?.key;
      if (key)
        onIntent?.(
          key,
          (entry instanceof HTMLDetailsElement && entry.open) ||
            (focus instanceof Node && entry.contains(focus)),
        );
    };
    return (
      <div
        className="work-step-list"
        ref={(owner) => {
          if (!owner || !onIntent) return;
          // Native capture observes the step's own toggle, not nested details.
          const toggle = (event: Event) => {
            if (event.target) retain(owner, event.target, true);
          };
          owner.addEventListener("toggle", toggle, true);
          return () => owner.removeEventListener("toggle", toggle, true);
        }}
        onFocusCapture={(event) => retain(event.currentTarget, event.target)}
        onBlurCapture={(event) =>
          retain(event.currentTarget, event.target, false, event.relatedTarget)
        }
      >
        {steps.map((step) =>
          step.cell.kind === "tool" ? (
            <ToolCall
              key={step.key}
              cell={step.cell}
              boundary={"boundary" in step ? step.boundary : undefined}
            />
          ) : step.cell.kind === "reasoning" ? (
            <Reasoning key={step.key} cell={step.cell} />
          ) : (
            <TranscriptCell key={step.key} cell={step.cell} />
          ),
        )}
      </div>
    );
  }

  const StepGroup = memo(function StepGroup({
    row,
    latest,
    followedByOutput,
  }: {
    row: Extract<TranscriptRow, { kind: "steps" }>;
    latest: boolean;
    followedByOutput: boolean;
  }) {
    const [open, setOpen] = useState(false);
    const [retained, setRetained] = useState<Set<string>>(() => new Set());
    const retain = (key: string, keep: boolean) =>
      setRetained((previous) => {
        if (previous.has(key) === keep) return previous;
        const next = new Set(previous);
        if (keep) next.add(key);
        else next.delete(key);
        return next;
      });
    const calls = row.steps.filter(
      (step) => step.cell.kind === "tool" && !("boundary" in step && step.boundary === "result"),
    ).length;
    const working =
      row.observedTiming !== undefined && row.observedTiming.completedAt === undefined;
    // Completed tool-only history has comparable server timestamps. Historical
    // reasoning starts do not; live groups use desktop-observed timing instead.
    const historicalTools = row.steps.every(({ cell }) => cell.kind === "tool");
    const start =
      row.observedTiming?.startedAt ??
      (historicalTools
        ? row.steps.reduce(
            (time, { cell }) => (cell.kind === "tool" ? Math.min(time, cell.startedAt) : time),
            Infinity,
          )
        : undefined);
    const end =
      row.observedTiming?.completedAt ??
      (historicalTools
        ? row.steps.reduce<number | undefined>(
            (time, { cell }) =>
              time === undefined || cell.kind !== "tool" || cell.completedAt === undefined
                ? undefined
                : Math.max(time, cell.completedAt),
            0,
          )
        : undefined);
    const terminal = row.steps.findLast(({ cell }) => cell.kind === "worked")?.cell;
    const duration =
      terminal?.kind === "worked"
        ? Math.round(terminal.duration / 1000)
        : start === undefined || end === undefined
          ? undefined
          : Math.round((end - start) / 1000);
    const label = working ? (
      row.observedTiming ? (
        <ActiveDuration startedAt={row.observedTiming.startedAt} label="Working" />
      ) : (
        "Working"
      )
    ) : duration === undefined ? (
      "Worked"
    ) : (
      `Worked for ${duration} s`
    );
    useEffect(() => {
      setOpen(false);
    }, [latest, followedByOutput, working]);

    let reads = 0;
    let edits = 0;
    let commands = 0;
    if (!working) {
      for (const step of row.steps) {
        const { cell } = step;
        if (cell.kind !== "tool" || cell.status !== "ok") continue;
        if (["read", "read_file"].includes(cell.name)) reads++;
        else if (cell.name === "write" || cell.name === "edit") edits++;
        else if (cell.name === "apply_patch") edits += editPresentation(cell)?.files.length || 1;
        else if (["bash", "zsh", "powershell", "exec"].includes(cell.name)) commands++;
      }
    }
    const summary = [
      reads && `read ${reads} file${reads === 1 ? "" : "s"}`,
      edits && `edited ${edits} file${edits === 1 ? "" : "s"}`,
      commands && `ran ${commands} command${commands === 1 ? "" : "s"}`,
    ]
      .filter(Boolean)
      .join(", ");
    const title = summary ? (
      summary[0]!.toUpperCase() + summary.slice(1)
    ) : (
      <span>
        {label}
        {calls ? ` · ${calls} tool ${calls === 1 ? "call" : "calls"}` : ""}
      </span>
    );
    const steps = row.steps.filter(hasWorkContent);
    const previewStart =
      latest && steps.length
        ? steps.findIndex((step, index) => index >= steps.length - 5 || retained.has(step.key))
        : steps.length;
    return (
      <div className="cell tool-group-container">
        {open || previewStart > 0 ? (
          <button
            type="button"
            className="tool-group work-group-title"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <ChevronRight aria-hidden="true" size={14} className="disclosure-chevron" />
            {title}
          </button>
        ) : (
          <div className="work-group-title">{title}</div>
        )}
        <div
          className="work-items"
          aria-label={
            open ? "Work details" : previewStart < steps.length ? "Recent work" : undefined
          }
        >
          <CollapseGrid open={open} unmountOnExit>
            <WorkItems steps={steps.slice(0, previewStart)} />
          </CollapseGrid>
          {previewStart < steps.length && (
            <WorkItems steps={steps.slice(previewStart)} onIntent={retain} />
          )}
        </div>
      </div>
    );
  });

  function ReasoningSummary({ label, text }: { label: ReactNode; text: string }) {
    const position = useRef({ text: "", start: 0, width: 0 });
    const observe = useCallback(
      (element: HTMLSpanElement | null) => {
        if (!element || text.trim() === "") return;
        const labelElement = element.querySelector<HTMLElement>(".reasoning-label")!;
        // React leaves this span empty; the ref owns its measured text.
        const excerpt = element.querySelector<HTMLElement>(".reasoning-excerpt > span")!;
        const content = text.replace(/\s+/gu, " ");
        const probe = document.createElement("span");
        probe.className = "reasoning-measure";
        probe.setAttribute("aria-hidden", "true");
        probe.inert = true;
        const probeLabel = labelElement.cloneNode(true) as HTMLElement;
        probeLabel.removeAttribute("class");
        probeLabel.style.display = "inline-block";
        probeLabel.style.whiteSpace = "nowrap";
        const probeText = document.createTextNode("");
        probe.append(probeLabel, probeText);
        document.body.append(probe);
        let measuredWidth = -1;
        let measuredLabelWidth = -1;
        const measure = () => {
          const style = getComputedStyle(element);
          // clientWidth rounding can otherwise fit a spurious third line.
          const width = parseFloat(style.width);
          const labelWidth = labelElement.getBoundingClientRect().width;
          if (!width || (width === measuredWidth && labelWidth === measuredLabelWidth)) return;
          measuredWidth = width;
          measuredLabelWidth = labelWidth;
          Object.assign(probe.style, {
            width: `${width}px`,
            font: style.font,
            lineHeight: style.lineHeight,
            letterSpacing: style.letterSpacing,
          });
          probeLabel.textContent = labelElement.textContent;
          const maxHeight = Math.ceil(parseFloat(style.lineHeight) * 2);
          const previous = position.current;
          let start =
            text.startsWith(previous.text) && width === previous.width ? previous.start : 0;
          start = Math.max(start, content.length - 2000);
          probeText.data = ` · ${content.slice(start)}`;
          // Keep the first visible line fixed while the second fills. Only a
          // third line advances the window, always to a browser-wrapped line.
          while (probe.clientHeight > maxHeight) {
            const range = document.createRange();
            range.setStart(probeText, 3);
            range.setEnd(probeText, 4);
            const firstTop = range.getBoundingClientRect().top;
            range.setStart(probeText, probeText.length - 1);
            range.setEnd(probeText, probeText.length);
            const lastTop = range.getBoundingClientRect().top;
            // Text can start below the label (for example, a long word).
            // Compare glyph positions, and always move past its first line.
            const lineHeight = parseFloat(style.lineHeight);
            const lineTop = Math.max(firstTop + lineHeight, lastTop - lineHeight) - lineHeight / 2;
            let low = 3;
            let high = probeText.length;
            while (low < high) {
              const middle = Math.floor((low + high) / 2);
              range.setStart(probeText, middle);
              range.setEnd(probeText, middle + 1);
              if (range.getBoundingClientRect().top < lineTop) low = middle + 1;
              else high = middle;
            }
            start += low - 3;
            probeText.data = ` · ${content.slice(start)}`;
          }
          position.current = { text, start, width };
          excerpt.textContent = content.slice(start);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        observer.observe(labelElement);
        return () => {
          observer.disconnect();
          probe.remove();
        };
      },
      [text],
    );
    return (
      <span className="reasoning-summary" ref={observe}>
        <span className="reasoning-label">{label}</span>
        {text.trim() !== "" && (
          <span className="preview-reasoning">
            <span className="reasoning-excerpt">
              <span />
            </span>
          </span>
        )}
      </span>
    );
  }

  const Reasoning = memo(function Reasoning({
    cell,
  }: {
    cell: Extract<Cell, { kind: "reasoning" }>;
  }) {
    const duration =
      cell.observedTiming && cell.completedAt !== undefined
        ? Math.round((cell.completedAt - cell.startedAt) / 1000)
        : undefined;
    const label = cell.streaming ? (
      cell.observedTiming ? (
        <ActiveDuration startedAt={cell.startedAt} label="Thinking" />
      ) : (
        "Thinking"
      )
    ) : duration === undefined ? (
      "Thought"
    ) : (
      `Thought for ${duration} s`
    );
    return (
      <Disclosure
        className="cell reasoning"
        unmountOnExit
        scrollShadows
        title={<ReasoningSummary label={label} text={cell.text} />}
      >
        <TranscriptMarkdown text={cell.text} />
      </Disclosure>
    );
  });

  const TranscriptCell = memo(function TranscriptCell({
    cell,
    intermediate = false,
    readOnly = false,
  }: {
    cell: Cell;
    intermediate?: boolean;
    readOnly?: boolean;
  }) {
    if (cell.kind === "tool") return <ToolCall cell={cell} />;
    if (cell.kind === "provider_output" && cell.cacheWarning)
      return (
        <div className="cell">
          <RequestStats label="Agent" title="Agent request" {...cell.cacheWarning} />
        </div>
      );
    if (cell.kind === "reasoning") return <Reasoning cell={cell} />;
    if (cell.kind === "plugin_message")
      return (
        <Disclosure scrollShadows title={<>Message from {cell.pluginId}</>}>
          <pre>{cell.text}</pre>
          {cell.images && <ImagePreviews images={cell.images} />}
        </Disclosure>
      );
    if (cell.kind === "compaction" || cell.kind === "context")
      return (
        <Disclosure
          className="cell"
          scrollShadows
          title={<>{cell.kind === "compaction" ? "Compacted context" : "Context"}</>}
        >
          <pre>{cell.text}</pre>
        </Disclosure>
      );
    if (cell.kind === "worked")
      return <div className="cell muted">Worked for {Math.round(cell.duration / 1000)}s</div>;
    if (cell.kind === "user")
      return (
        <article className="cell user">
          <div className="user-text">
            <span>{cell.text}</span>
            {cell.images && <ImagePreviews images={cell.images} />}
          </div>
          {!readOnly && <ForkBefore itemId={cell.id} />}
        </article>
      );
    if (cell.kind === "assistant")
      return (
        <article
          className={`cell assistant ${intermediate ? "assistant-intermediate" : ""}`}
          data-testid="assistant-message"
          aria-busy={cell.streaming}
        >
          <div className="message-content">
            <TranscriptMarkdown text={cell.text} />
          </div>
          {!cell.streaming && (
            <div className="message-actions">
              <CopyText label="Copy message" read={() => cell.text} />
              <FeedbackControls session={session} itemId={cell.id} />
            </div>
          )}
        </article>
      );
    if (cell.kind === "error")
      return (
        <div className="cell error" role="alert">
          {cell.text}
        </div>
      );
    if (cell.kind === "shell")
      return (
        <Disclosure className="cell" scrollShadows title={<>{cell.command}</>}>
          <pre>{cell.text}</pre>
        </Disclosure>
      );
    return <div className="cell muted">{cell.text}</div>;
  });
  function TranscriptMarkdown({ text }: { text: string }) {
    return (
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { trust: false, maxExpand: 1000, maxSize: 20 }]]}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    );
  }

  function CodeBlock({ children }: { children?: ReactNode }) {
    const block = useRef<HTMLPreElement>(null);
    return (
      <div className="transcript-code">
        <pre ref={block}>{children}</pre>
        {/* mdast-util-to-hast adds one final newline to nonempty code blocks. */}
        <CopyText label="Copy code" read={() => block.current!.textContent.replace(/\n$/u, "")} />
      </div>
    );
  }

  const markdownComponents = {
    a: TranscriptLink,
    pre: CodeBlock,
    table: ({ children }: { children?: ReactNode }) => (
      <div className="transcript-table-scroll">
        <table>{children}</table>
      </div>
    ),
  };

  function TranscriptLink({
    href,
    children,
  }: {
    href?: string | undefined;
    children?: React.ReactNode;
  }) {
    const [error, setError] = useState<string>();
    const browserUrl = href && /^https?:\/\//u.test(href) ? href : undefined;
    return (
      <>
        <a
          className="content-link"
          aria-disabled={browserUrl ? undefined : true}
          href={browserUrl}
          onClick={(event) => {
            event.preventDefault();
            if (browserUrl)
              void openUrl(browserUrl).catch((cause: unknown) => setError(errorMessage(cause)));
          }}
        >
          {children}
        </a>
        {error && (
          <span role="alert" className="error">
            {error}
          </span>
        )}
      </>
    );
  }
  function Activity({
    view,
    id,
    title,
    owner,
  }: {
    view: ConversationSnapshot;
    id: string;
    title: string;
    owner: string;
  }) {
    const [output, setOutput] = useState("");
    const [error, setError] = useState<string>();
    const disconnected = Boolean(session.disconnected);
    useEffect(() => {
      if (disconnected) return;
      let disposed = false;
      let pending = false;
      const refresh = async () => {
        if (pending) return;
        pending = true;
        try {
          const content = await session.plugins.activities(view.conversation.id).peek(id);
          if (!disposed) {
            setOutput(textOf(content));
            setError(undefined);
          }
        } catch (cause) {
          if (!disposed) setError(errorMessage(cause));
        } finally {
          pending = false;
        }
      };
      void refresh();
      const timer = setInterval(() => void refresh(), 1000);
      return () => {
        disposed = true;
        clearInterval(timer);
      };
    }, [view.conversation.id, id, disconnected]);
    const kill = useFetcher<ActionResult>();
    return (
      <Disclosure
        className="activity"
        name="conversation-activity"
        title={
          <>
            <span className="activity-title">{title}</span>
            <ActivityOwner session={session} id={owner} />
            <span className="activity-preview muted">
              {output.replace(/\s+/g, " ").slice(-300)}
            </span>
            <span className="muted">running</span>
            <IconButton
              icon={Square}
              label="Stop activity"
              className="activity-stop"
              size="sm"
              disabled={kill.state !== "idle" || disconnected}
              onClick={() =>
                void kill.submit(
                  { intent: "activity-kill", conversationId: view.conversation.id, activityId: id },
                  { method: "post", action: "/actions" },
                )
              }
            />
          </>
        }
      >
        <pre>{output || "Waiting for output…"}</pre>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </Disclosure>
    );
  }
  const Composer = memo(
    function Composer({
      view,
      start,
    }:
      | { view: ConversationSnapshot; start?: never }
      | {
          view?: never;
          start: {
            key: string;
            disabled: boolean;
            notices: ReactNode;
            controls: ReactNode;
            create: (moveTo: (key: string) => void) => Promise<ConversationId>;
          };
        }) {
      useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
      const stop = useFetcher<ActionResult>();
      const key = view ? draftKey(view.conversation.id) : start.key;
      const pendingInput = view?.state.pendingInput ?? [];
      const {
        text,
        images,
        reading: readingImages,
        error: attachmentError,
        storageFull,
        pending,
        deliveryError,
        recoverable,
      } = useSyncExternalStore(subscribeDrafts, () => getDraft(key));
      const setAttachmentError = (error: string) =>
        updateDraft(key, (draft) => ({ ...draft, error }));
      const updateImages = (update: (images: ImageContent[]) => ImageContent[]) => {
        updateDraft(key, (draft) => ({ ...draft, images: update(draft.images) }));
      };
      const readAndAddFiles = async (read: () => Promise<ComposerFiles>) => {
        updateDraft(key, (draft) => ({ ...draft, reading: draft.reading + 1 }));
        try {
          const added = await read();
          updateDraft(key, (draft) => {
            const images = [...draft.images, ...added.images];
            const checked = imageContentsSchema.safeParse(images);
            if (!checked.success) throw new Error(checked.error.issues[0]!.message);
            const text = [draft.text, ...added.paths].filter(Boolean).join("\n");
            return { ...draft, text, images, error: "" };
          });
        } catch (error) {
          setAttachmentError(errorMessage(error));
        } finally {
          updateDraft(key, (draft) => ({ ...draft, reading: draft.reading - 1 }));
        }
      };
      const addImages = (files: File[]) =>
        readAndAddFiles(async () => ({ images: await readImageFiles(files), paths: [] }));
      const onNativeDrop = useEffectEvent((paths: string[]) => {
        void readAndAddFiles(() => readComposerPaths(paths));
      });
      useEffect(() => {
        if (!isTauri()) return;
        let disposed = false;
        let unlisten: (() => void) | undefined;
        void getCurrentWebview()
          .onDragDropEvent((event) => {
            if (!disposed && event.payload.type === "drop") onNativeDrop(event.payload.paths);
          })
          .then((cleanup) => {
            if (disposed) cleanup();
            else unlisten = cleanup;
          })
          .catch((error) => {
            if (!disposed) updateDraft(key, (draft) => ({ ...draft, error: errorMessage(error) }));
          });
        return () => {
          disposed = true;
          unlisten?.();
        };
      }, [key]);
      const imagePicker = useRef<HTMLInputElement>(null);
      const textarea = useRef<HTMLTextAreaElement>(null);
      const [, setComposerWidth] = useState(0);
      useEffect(() => {
        // Autosize handles window resize, but sidebars can change only this width.
        const observer = new ResizeObserver(([entry]) => {
          if (entry) setComposerWidth(entry.contentRect.width);
        });
        observer.observe(textarea.current!);
        return () => observer.disconnect();
      }, []);
      const running = view?.state.turn.status === "running";
      const preferences = useComposerPreferences();
      const defaultDelivery = running ? "steer" : "send";
      const busy = pending !== null || stop.state !== "idle";
      const disabled =
        (!text.trim() && images.length === 0) ||
        start?.disabled ||
        busy ||
        readingImages > 0 ||
        Boolean(session.disconnected);
      const stopping = running && !text.trim() && images.length === 0;
      const hasPendingInput = pendingInput.length > 0;
      const backgroundInput = pendingInput.filter((input) => input.source.kind === "plugin");
      const submit = (delivery: "send" | "queue" | "steer") => {
        if (disabled) return;
        void submitDraft(
          key,
          async ({ text, images }, moveTo) => {
            const id = view ? view.conversation.id : await start.create(moveTo);
            await session.deliver(id, text.trim(), delivery, images);
          },
          (error) =>
            session.client.peer.ready
              ? errorMessage(error)
              : "Connection lost. Delivery outcome is unknown; reconnect and check the conversation before sending again.",
        );
        textarea.current?.focus();
      };
      const interrupt = () => {
        if (!view || !running || stop.state !== "idle" || session.disconnected) return;
        const data = new FormData();
        data.set("intent", "stop");
        data.set("conversationId", view.conversation.id);
        void stop.submit(data, { method: "post", action: "/actions" });
      };
      return (
        <div className="composer-wrap">
          <div
            className="composer"
            inert={!!start && busy}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              void addImages(Array.from(event.dataTransfer.files));
            }}
            onPaste={(event) => {
              const clipboard = event.clipboardData;
              const files = Array.from(clipboard.files);
              if (files.length > 0) {
                event.preventDefault();
                void addImages(files);
                return;
              }
              const plain = clipboard.getData("text/plain");
              if (
                typeof navigator.clipboard?.read === "function" &&
                needsClipboardRead(clipboard.types, clipboard.getData("text/uri-list"), plain)
              ) {
                event.preventDefault();
                void readAndAddFiles(readClipboardFiles);
                return;
              }
              const editor = textarea.current;
              if (plain || !editor || event.target !== editor) return;
              const type = clipboard.types.find(
                (type) =>
                  type.startsWith("text/") && type !== "text/plain" && type !== "text/uri-list",
              );
              const markup = type && clipboard.getData(type);
              if (!markup) return;
              // WebKit may withhold plain text on paste but supply it to the native edit.
              // Use literal markup only when that edit would insert nothing.
              editor.addEventListener(
                "beforeinput",
                (edit) => {
                  if (edit.inputType !== "insertFromPaste" || edit.data) return;
                  edit.preventDefault();
                  editor.setRangeText(markup, editor.selectionStart, editor.selectionEnd, "end");
                  updateDraft(key, (draft) => ({ ...draft, text: editor.value }));
                },
                // A cancelled paste must not leave its markup for a later edit.
                { once: true, signal: AbortSignal.timeout(0) },
              );
            }}
          >
            {images.length > 0 && (
              <ImagePreviews
                images={images}
                onRemove={(index) =>
                  updateImages((current) => current.filter((_, position) => position !== index))
                }
              />
            )}
            <Dialog.Root open={!!attachmentError} onOpenChange={() => setAttachmentError("")}>
              <Dialog.Content maxWidth="26rem" returnFocusRef={textarea}>
                <Dialog.Title>Couldn’t add to message</Dialog.Title>
                <Dialog.Description>{attachmentError}</Dialog.Description>
                <Dialog.Close>
                  <Button>Dismiss</Button>
                </Dialog.Close>
              </Dialog.Content>
            </Dialog.Root>
            {pendingInput.length > 0 && (
              <div className="pending-input">
                {pendingInput
                  .filter((input) => input.source.kind === "user")
                  .map((input, index) => (
                    <div key={index}>
                      {input.intent}: {input.text}
                    </div>
                  ))}
                {backgroundInput.length > 0 && (
                  <Disclosure
                    title={
                      <>
                        {backgroundInput.length} background{" "}
                        {backgroundInput.length === 1 ? "message" : "messages"} queued
                      </>
                    }
                  >
                    {backgroundInput.map((input, index) => (
                      <div key={index}>
                        {input.source.kind === "plugin" && (
                          <strong>{input.source.pluginId}: </strong>
                        )}
                        {input.text}
                      </div>
                    ))}
                  </Disclosure>
                )}
              </div>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submit(defaultDelivery);
              }}
            >
              <TextareaAutosize
                className="input"
                ref={textarea}
                name="text"
                aria-label="Message"
                autoFocus={!!start}
                placeholder={view ? "Ask a follow-up…" : "Message Harness…"}
                value={text}
                rows={2}
                onChange={(event) => {
                  const text = event.currentTarget.value;
                  updateDraft(key, (draft) => ({ ...draft, text }));
                }}
                onKeyDown={(event) => {
                  const action = composerKey(
                    {
                      ...event,
                      isComposing:
                        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229,
                    },
                    preferences,
                    running,
                  );
                  if (!action || action === "newline") return;
                  event.preventDefault();
                  if (action === "interrupt") interrupt();
                  else submit(action);
                }}
              />
            </form>
            <div className="composer-actions">
              <input
                ref={imagePicker}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  void addImages(files);
                }}
              />
              <IconButton
                label="Attach images"
                icon={Paperclip}
                onClick={() => imagePicker.current?.click()}
              />
              {view ? <ConversationControls view={view} /> : start.controls}
              <PopoverControl
                label="Composer settings"
                layout="inspector"
                trigger={<IconButton label="Composer settings" icon={Settings2} />}
              >
                <h3>Composer settings</h3>
                <ComposerSettings />
              </PopoverControl>
              <div className="composer-send">
                {view && (
                  <ContextUsage
                    state={view.state}
                    models={session.domain.availableModels()}
                    selected={view.conversation.config.model}
                  />
                )}
                <Button
                  variant="accent"
                  size="sm"
                  className="composer-primary"
                  title={
                    stopping
                      ? hasPendingInput
                        ? "Interrupt current turn; pending messages run next (Esc)"
                        : "Stop current turn (Esc)"
                      : undefined
                  }
                  disabled={
                    stopping ? stop.state !== "idle" || Boolean(session.disconnected) : disabled
                  }
                  onClick={() => (stopping ? interrupt() : submit(defaultDelivery))}
                >
                  {stopping || stop.state !== "idle" ? (
                    <Square size={12} aria-hidden="true" />
                  ) : (
                    <Send size={14} aria-hidden="true" />
                  )}
                  {stop.state !== "idle"
                    ? hasPendingInput
                      ? "Interrupting…"
                      : "Stopping…"
                    : pending !== null && !stopping
                      ? "Sending…"
                      : stopping
                        ? hasPendingInput
                          ? "Interrupt"
                          : "Stop"
                        : running
                          ? "Steer"
                          : "Send"}
                </Button>
              </div>
            </div>
            {start?.notices}
            {storageFull && (
              <p role="alert" className="error">
                Draft storage is full. Your latest text is only in memory; send or copy it before
                closing.
              </p>
            )}
            {deliveryError && (
              <p role="alert" className="error">
                {deliveryError}
              </p>
            )}
            {recoverable.length > 0 && (
              <Button size="sm" onClick={() => restoreDraft(key)}>
                Restore previous draft
              </Button>
            )}
            <ActionFeedback data={stop.data} />
          </div>
          {view && preferences.showStats && (
            <div className="composer-footer">
              <LastTurnStats state={view.state} />
            </div>
          )}
        </div>
      );
    },
    ({ view: previous }, { view: next }) =>
      !!previous &&
      !!next &&
      previous.conversation === next.conversation &&
      composerFields.every((field) => Object.is(previous.state[field], next.state[field])),
  );

  const EarlierHistory = memo(function EarlierHistory({
    conversationId,
    cursor,
  }: {
    conversationId: string;
    cursor: string | null;
  }) {
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    const older = useFetcher<ActionResult>();
    const marker = useRef<HTMLDivElement>(null);
    const pending = useRef(false);
    const disconnected = Boolean(session.disconnected);
    const failed = older.data?.ok === false;
    const hasEarlier = Boolean(cursor);
    useEffect(() => {
      if (older.state === "idle") pending.current = false;
    }, [older.state]);
    const load = () => {
      if (pending.current || older.state !== "idle" || !cursor || disconnected) return;
      pending.current = true;
      void older.submit(
        { intent: "older", conversationId: conversationId },
        { method: "post", action: "/actions" },
      );
    };
    const loadAutomatically = useEffectEvent(() => {
      if (!failed) load();
    });
    useEffect(() => {
      const element = marker.current;
      if (!element || !hasEarlier || disconnected) return;
      const root = element.closest(".conversation-scroll");
      if (!root) throw new Error("History marker requires a conversation scroller");
      let visible = false;
      const observer = new IntersectionObserver(
        (entries) => {
          visible = entries.some((entry) => entry.isIntersecting);
          if (visible) loadAutomatically();
        },
        { root, rootMargin: "200px 0px" },
      );
      // Collapsed steps may add no height. A new upward scroll can request the
      // next page, but completing a request must not drain history on its own.
      const onWheel = (event: Event) => {
        if (visible && (event as WheelEvent).deltaY < 0) loadAutomatically();
      };
      observer.observe(element);
      root.addEventListener("wheel", onWheel, { passive: true });
      return () => {
        observer.disconnect();
        root.removeEventListener("wheel", onWheel);
      };
    }, [hasEarlier, disconnected]);
    if (!cursor) return <span className="muted">Start of conversation</span>;
    return (
      <div ref={marker} className="earlier-history">
        {older.state !== "idle" ? (
          <span className="muted" role="status">
            Loading earlier messages…
          </span>
        ) : (
          <button className="history-continuation muted" onClick={load} disabled={disconnected}>
            Earlier messages
          </button>
        )}
        {failed && (
          <>
            <ActionFeedback data={older.data} />
            <Button size="sm" onClick={load} disabled={older.state !== "idle" || disconnected}>
              Retry loading earlier messages
            </Button>
          </>
        )}
      </div>
    );
  });

  function CopyText({ label, read }: { label: string; read: () => string }) {
    const [status, setStatus] = useState<"copied" | { error: string }>();
    const copied = status === "copied";
    useEffect(() => {
      if (!copied) return;
      const timer = setTimeout(() => setStatus(undefined), 750);
      return () => clearTimeout(timer);
    }, [copied]);
    return (
      <>
        <IconButton
          icon={copied ? Check : Copy}
          label={copied ? "Copied" : label}
          size="sm"
          onClick={() => {
            void navigator.clipboard.writeText(read()).then(
              () => setStatus("copied"),
              (cause: unknown) => setStatus({ error: `Copy failed: ${errorMessage(cause)}` }),
            );
          }}
        />
        {status && !copied && (
          <span className="error" role="alert">
            {status.error}
          </span>
        )}
      </>
    );
  }

  function ForkBefore({ itemId }: { itemId: string }) {
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    const view = useLoaderData<ConversationView>();
    const fork = useFetcher<ActionResult>();
    return (
      <div className="message-actions">
        <fork.Form method="post" action="/actions">
          <Input type="hidden" name="intent" value="fork" />
          <Input type="hidden" name="conversationId" value={view.conversation.id} />
          <Input type="hidden" name="itemId" value={itemId} />
          <IconButton
            icon={GitFork}
            label="Fork before this message"
            type="submit"
            size="sm"
            disabled={
              fork.state !== "idle" || !session.client.peer.ready || Boolean(session.disconnected)
            }
          />
        </fork.Form>
        <ActionFeedback data={fork.data} />
      </div>
    );
  }

  const ConversationHeading = memo(function ConversationHeading({
    conversation,
    label,
    running,
  }: {
    conversation: Conversation;
    label: string;
    running: boolean;
  }) {
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    const rename = useFetcher<ActionResult>();
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState("");
    const pencil = useRef<HTMLButtonElement>(null);
    const busy = rename.state !== "idle";
    const close = () => {
      setEditing(false);
      requestAnimationFrame(() => pencil.current?.focus());
    };
    useEffect(() => {
      if (rename.state === "idle" && rename.data?.ok) {
        setEditing(false);
        requestAnimationFrame(() => pencil.current?.focus());
      }
    }, [rename.state, rename.data]);
    return (
      <div className="conversation-heading">
        <div className="conversation-title-display" hidden={editing}>
          <h1>{label}</h1>
          <IconButton
            ref={pencil}
            icon={PenLine}
            label="Rename conversation"
            className="conversation-rename"
            size="sm"
            disabled={!session.client.peer.ready || Boolean(session.disconnected)}
            onClick={() => {
              setDraft(label);
              setEditing(true);
            }}
          />
          <WorktreeControl session={session} conversation={conversation} running={running} />
        </div>
        {editing && (
          <>
            <rename.Form method="post" action="/actions" className="conversation-title-form">
              <Input type="hidden" name="intent" value="rename" />
              <Input type="hidden" name="conversationId" value={conversation.id} />
              <Input
                autoFocus
                aria-label="Conversation title"
                name="title"
                value={draft}
                maxLength={200}
                required
                disabled={busy}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !busy) {
                    event.preventDefault();
                    close();
                  }
                }}
              />
              <IconButton
                icon={Check}
                label="Save title"
                type="submit"
                size="sm"
                disabled={busy || !draft.trim()}
              />
              <IconButton
                icon={X}
                label="Cancel rename"
                size="sm"
                disabled={busy}
                onClick={close}
              />
            </rename.Form>
            <ActionFeedback data={rename.data?.ok === false ? rename.data : undefined} />
          </>
        )}
      </div>
    );
  });

  function ConversationPage() {
    const attachment = useLoaderData<ConversationView>();
    const view = useSyncExternalStore(attachment.subscribe, attachment.snapshot);
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    useEffect(() => {
      session.setActiveConversation(view.conversation.id);
      return () => session.setActiveConversation(null);
    }, [view.conversation.id]);
    return (
      <RightSidebarLayout
        key={view.subagent?.ancestors[0]?.id ?? view.conversation.id}
        session={session}
        view={view}
        label={conversationLabel(view.conversation, view)}
        renderConversation={(child) => <ConversationContent attachment={child} side />}
      >
        {(toggle) => <ConversationContent attachment={attachment} toggle={toggle} />}
      </RightSidebarLayout>
    );
  }

  function ConversationContent({
    attachment,
    side = false,
    toggle,
  }: {
    attachment: ConversationView;
    side?: boolean;
    toggle?: ReactNode;
  }) {
    const view = useSyncExternalStore(attachment.subscribe, attachment.snapshot);
    useSyncExternalStore(session.subscribeConnection, session.connectionSnapshot);
    const questionRequests = [...view.questions.values()].map((request) => (
      <QuestionRequestForm key={request.id} request={request} />
    ));
    const latestWork = useMemo(
      () => view.transcript.rows.findLastIndex((row) => row.kind === "steps"),
      [view.transcript.rows],
    );
    const latestWorkKey = view.transcript.rows[latestWork]?.key;
    const nextRow = view.transcript.rows[latestWork + 1];
    const followedByOutput = nextRow?.kind === "cell" && nextRow.cell.kind === "assistant";
    const lastByTurn = useMemo(() => {
      const last = new Map<string, Cell>();
      for (const cell of view.state.cells) {
        if (cell.kind === "provider_output" && cell.cacheWarning) continue;
        if ("turnId" in cell && cell.turnId) last.set(cell.turnId, cell);
      }
      return last;
    }, [view.state.cells]);
    const renderRow = useCallback(
      (row: TranscriptRow) =>
        row.kind === "steps" ? (
          <StepGroup
            row={row}
            latest={row.key === latestWorkKey}
            followedByOutput={row.key === latestWorkKey && followedByOutput}
          />
        ) : (
          <TranscriptCell
            cell={row.cell}
            readOnly={side || Boolean(view.subagent)}
            intermediate={
              row.cell.kind === "assistant" &&
              (lastByTurn.get(row.cell.turnId) !== row.cell ||
                (view.state.turn.status === "running" && view.state.turn.id === row.cell.turnId))
            }
          />
        ),
      [latestWorkKey, followedByOutput, lastByTurn, view.state.turn, view.subagent, side],
    );
    const activities = view.state.activities.filter((activity) => activity.status === undefined);
    return (
      <ConversationCanvas
        key={view.conversation.id}
        rows={view.transcript.rows}
        running={view.state.turn.status === "running"}
        pendingWork={
          view.state.turn.status === "running" &&
          (view.state.modelRetry ? (
            <RetryStatusLine retry={view.state.modelRetry} />
          ) : (
            !view.transcript.rows.some(
              (row) =>
                row.kind === "steps" &&
                row.observedTiming?.completedAt === undefined &&
                row.observedTiming !== undefined,
            ) &&
            !view.state.cells.some(
              (cell) =>
                cell.kind !== "user" && "turnId" in cell && cell.turnId === view.state.turn.id,
            ) && (
              <div className="cell" role="status">
                <div className="work-group-title">Working</div>
              </div>
            )
          ))
        }
        header={
          side ? null : (
            <header className="conversation-header">
              {view.subagent ? (
                <SubagentHeading subagent={view.subagent} />
              ) : (
                <ConversationHeading
                  key={view.conversation.id}
                  conversation={view.conversation}
                  label={conversationLabel(view.conversation, view)}
                  running={view.state.turn.status === "running"}
                />
              )}
              {toggle}
            </header>
          )
        }
        history={
          <EarlierHistory
            key={view.conversation.id}
            conversationId={view.conversation.id}
            cursor={view.cursor}
          />
        }
        renderRow={renderRow}
        activityOverlay={
          !side &&
          !view.subagent && (
            <div className="activities-slot">
              {activities.length > 0 && (
                <Disclosure
                  className="activities"
                  title={`Activities (${activities.length} running)`}
                >
                  {activities.map((activity) => (
                    <Activity
                      key={activity.id}
                      view={view}
                      id={activity.id}
                      title={activity.title}
                      owner={activity.conversationId}
                    />
                  ))}
                </Disclosure>
              )}
            </div>
          )
        }
        dock={
          side || view.subagent ? (
            <div className="conversation-support approvals">{questionRequests}</div>
          ) : (
            <>
              <div className="conversation-support">
                {view.state.sandbox?.message && (
                  <p
                    role="status"
                    className={
                      view.state.sandbox.phase === "error"
                        ? "error sandbox-status"
                        : "sandbox-status muted"
                    }
                  >
                    {view.state.sandbox.message}
                  </p>
                )}
                <div className="approvals">
                  {questionRequests}
                  {[...view.approvals.values()].map((approval) => (
                    <Approval key={approval.requestId} approval={approval} />
                  ))}
                </div>
              </div>
              <Composer key={view.conversation.id} view={view} />
            </>
          )
        }
      />
    );
  }

  function Settings() {
    useLive();
    const { settings } = useRouteLoaderData<RootData>("app")!;
    return (
      <SettingsPage
        key={session.storageKey("settings")}
        session={session}
        settings={settings}
        connections={connections}
        restartButton={<RestartButton />}
        sandboxOptions={<SandboxOptions selected={settings.settings.sandbox} />}
      />
    );
  }
  function RouteError() {
    const error = useRouteError();
    const revalidator = useRevalidator();
    const { conversationId } = useParams();
    const [conversation, setConversation] = useState<Conversation>();
    useEffect(() => {
      let current = true;
      if (conversationId)
        void session.domain
          .getConversation(conversationId as ConversationId)
          .then((value) => {
            if (current) setConversation(value);
          })
          .catch(() => undefined);
      return () => {
        current = false;
      };
    }, [conversationId]);
    return (
      <section className="page">
        <h1>Could not open this view</h1>
        {conversation?.originalWorkspaceRoot && (
          <WorktreeControl
            session={session}
            conversation={conversation}
            running={false}
            onSwitched={() => void revalidator.revalidate()}
          />
        )}
        <p className="error" role="alert">
          {errorMessage(error)}
        </p>
        <Button
          type="button"
          disabled={revalidator.state !== "idle"}
          onClick={() => {
            void revalidator.revalidate();
          }}
        >
          Retry conversation
        </Button>
        <Link to="/new">New conversation</Link>
        <RestartButton />
      </section>
    );
  }
  const router = createSessionRouter(
    [
      {
        id: "app",
        path: "/",
        Component: Layout,
        shouldRevalidate: ({ formAction, formData, defaultShouldRevalidate }) => {
          const intent = formData?.get("intent");
          // These actions do not change the settings/provider snapshot.
          if (
            formAction === `${routeBase}/actions` &&
            (intent === "stop" || intent === "instructions")
          )
            return false;
          return defaultShouldRevalidate;
        },
        loader: async (): Promise<RootData> => {
          const [settings] = await Promise.all([
            session.readSettings(),
            session.recents.loaded || session.recents.loading || session.recents.error
              ? undefined
              : session.refreshSidebar(),
          ]);
          return { settings };
        },
        ErrorBoundary: RouteError,
        HydrateFallback: () => <div className="startup">Loading {APP_NAME}…</div>,
        children: [
          { index: true, Component: NewConversation },
          { path: "new", Component: NewConversation },
          {
            path: "conversations/:conversationId",
            Component: ConversationPage,
            loader: ({ params }) => session.load(params.conversationId!),
            ErrorBoundary: RouteError,
          },
          { path: "settings/:section?", Component: Settings, loader: settingsLoader },
          {
            path: "instructions",
            loader: async (): Promise<InstructionsReadResult> => {
              try {
                return {
                  ok: true,
                  document: await session.client.peer.request(appInstructionsRequest, {}),
                };
              } catch (error) {
                return { ok: false, message: errorMessage(error) };
              }
            },
          },
          { path: "actions", action },
        ],
      },
    ],
    routeKey,
  );
  return router;
}
