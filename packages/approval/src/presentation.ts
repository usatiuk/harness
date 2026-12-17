import { z } from "zod";
import { usageSchema } from "@harness/protocol";
import type {
  HarnessEvent,
  InteractionRequest,
  ModelConfig,
  ToolCall,
  ToolSchema,
} from "@harness/protocol";
import type { Relationship } from "@harness/execution";

export const toolPermissionSchema = z.enum(["allow", "ask", "ask-human", "deny"]);
export type ToolPermission = z.infer<typeof toolPermissionSchema>;
const effect = toolPermissionSchema;
export const humanApprovalTimeoutSchema = z.number().positive().max(2_147_483).default(900);
const toolRule = z.union([
  effect,
  z.strictObject({ inWorkspace: effect.optional(), outOfWorkspace: effect.optional() }),
]);

/**
 * Approval as attribute-based policy: the substrate emits a `relationship`, config
 * maps `(tool, relationship) → effect`. The defaults give the v0 behaviour — act
 * freely inside the workspace, ask before reaching outside it or when scope is unknown.
 * `unknown` deliberately inherits the out-of-workspace rule, preserving one conservative
 * configuration path for command and custom-shaped tools. A per-tool entry overrides the
 * relationship default; most-specific wins.
 */
export const approvalConfigSchema = z.strictObject({
  inWorkspace: effect.default("allow"),
  outOfWorkspace: effect.default("ask"),
  tools: z.record(z.string(), toolRule).default({}),
  humanApprovalTimeoutSeconds: humanApprovalTimeoutSchema,
});

export type ApprovalConfig = z.infer<typeof approvalConfigSchema>;

export interface ApprovalRequest extends InteractionRequest {
  kind: "approval";
  call: ToolCall;
  relationship?: Relationship;
  allowAutoApproval?: boolean;
  description?: string;
  input?: ToolSchema;
}

export type ApprovalResponder = "auto" | "human" | "policy";

const reviewUsageSchema = usageSchema.extend({
  cachedReadTokens: usageSchema.shape.cachedReadTokens.nullable(),
});

export interface ApprovalResponse {
  decision: "allow" | "deny";
  responder?: Exclude<ApprovalResponder, "policy">;
  reason?: string;
  model?: ModelConfig;
  /** First review request, before any file inspection. */
  reviewUsage?: z.infer<typeof reviewUsageSchema>;
}

export interface ApprovalAnnotation extends Omit<ApprovalResponse, "responder"> {
  responder: ApprovalResponder;
  relationship?: Relationship;
}

export interface ApprovalDecidedEvent {
  type: "approval.decided";
  conversationId?: string;
  callId: string;
  decision: "allow" | "deny";
  responder: ApprovalResponder;
  model?: ModelConfig;
  reason?: string;
}

export const isApprovalDecidedEvent = (
  event: HarnessEvent,
): event is HarnessEvent & ApprovalDecidedEvent => event.type === "approval.decided";

export const approvalResponseSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  responder: z.enum(["auto", "human"]).optional(),
  reason: z.string().optional(),
  reviewUsage: reviewUsageSchema.optional(),
  model: z
    .object({ provider: z.string(), model: z.string(), preset: z.string().optional() })
    .optional(),
});

const approvalAnnotationSchema = approvalResponseSchema.extend({
  responder: z.enum(["auto", "human", "policy"]),
  relationship: z.enum(["in-workspace", "out-of-workspace", "unknown"]).optional(),
});

export const isApprovalRequest = (request: unknown): request is ApprovalRequest => {
  if (!request || typeof request !== "object") return false;
  const value = request as Partial<ApprovalRequest>;
  return (
    value.kind === "approval" &&
    !!value.call &&
    typeof value.call.name === "string" &&
    typeof value.call.callId === "string" &&
    (value.relationship === undefined ||
      value.relationship === "in-workspace" ||
      value.relationship === "out-of-workspace" ||
      value.relationship === "unknown")
  );
};

export const approvalAnnotationOf = (
  annotations: Record<string, unknown> | undefined,
): ApprovalAnnotation | undefined => {
  const value = annotations?.["approval"];
  const parsed = approvalAnnotationSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return {
    decision: parsed.data.decision,
    responder: parsed.data.responder,
    ...(parsed.data.reviewUsage && { reviewUsage: parsed.data.reviewUsage }),
    ...(parsed.data.relationship ? { relationship: parsed.data.relationship } : {}),
    ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
    ...(parsed.data.model
      ? {
          model: {
            provider: parsed.data.model.provider,
            model: parsed.data.model.model,
            ...(parsed.data.model.preset ? { preset: parsed.data.model.preset } : {}),
          },
        }
      : {}),
  };
};
