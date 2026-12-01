import {
  ExecutionEnvironmentDescriptor,
  ModelSelection,
  ORCHESTRATION_PROTOCOL_VERSION,
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  ServerAuthDescriptor,
  ServerConfig,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";

type Data = Record<string, unknown>;

export interface EccThread extends Data {
  id: string;
  projectId: string;
  clientThreadId?: string;
  model?: string | null;
  effort?: string | null;
  serviceTier?: string | null;
  sandbox?: string;
  mode?: string;
  active?: boolean;
}

export interface EccBootstrap {
  projects: ReadonlyArray<{ id: string; name: string; path: string }>;
  threads: ReadonlyArray<EccThread>;
  models: ReadonlyArray<Data>;
  modelDefaults?: { model?: string; effort?: string; serviceTier?: string };
  engine?: string;
  csrf?: string;
}

export interface EccSnapshot {
  thread: EccThread;
  turns?: ReadonlyArray<Data>;
  liveTurns?: ReadonlyArray<Data>;
  activeTurn?: string | null;
  requests?: ReadonlyArray<Data>;
  queue?: ReadonlyArray<Data>;
}

const object = (value: unknown): Data =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const records = (value: unknown): Data[] => Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown, fallback = ""): string => typeof value === "string" ? value : fallback;
const nonempty = (value: unknown, fallback: string): string => text(value).trim() || fallback;
const providerId = "codex";
const fallbackTimestamp = "1970-01-01T00:00:00.000Z";

function timestamp(value: unknown, fallback = fallbackTimestamp): string {
  const source = typeof value === "number" && value < 100_000_000_000 ? value * 1000 : value;
  if (typeof source !== "string" && typeof source !== "number") return fallback;
  const date = new Date(source);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

export const environmentDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)({
  environmentId: "ecc-local",
  label: "ECC",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.12",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: false,
    connectionProbe: true,
    fileAttachments: { maxUploadBytes: 5 * 1024 * 1024 },
    issues: false,
    pullRequests: false,
    pullRequestChecks: false,
    serverBrowser: true,
    sideChats: false,
    freshContext: false,
    peerLinks: false,
    threadPinning: true,
    threadStop: true,
    threadSettlement: false,
    threadAutoSettlement: false,
    serverSelfUpdateProgress: false,
    agentActivityPublishing: false,
    voiceTranscription: false,
    cloudVoiceTranscription: false,
    providerWorkspaceSnapshotsOnDemand: true,
    requiredWorktreeBootstrap: true,
  },
});

export const compatAuth = Schema.decodeUnknownSync(ServerAuthDescriptor)({
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "ecc_remote",
});

export function threadRef(thread: EccThread): string {
  return thread.clientThreadId || thread.id;
}

function modelSelection(source: { model?: string | null; effort?: string | null; serviceTier?: string | null }) {
  if (!source.model) return null;
  const options = [];
  if (source.effort) options.push({ id: "reasoningEffort", value: source.effort });
  if (source.serviceTier) options.push({ id: "serviceTier", value: source.serviceTier === "fast" ? "priority" : source.serviceTier });
  return Schema.decodeUnknownSync(ModelSelection)({ instanceId: providerId, model: source.model, options });
}

const effortLabels: Record<string, string> = {
  none: "无", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高", ultra: "极高",
};

function descriptors(model: Data, defaults: EccBootstrap["modelDefaults"]): ProviderOptionDescriptor[] {
  const values = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
  const efforts = values.map(value => typeof value === "string" ? { reasoningEffort: value } : object(value));
  const ids = efforts.map(effort => text(effort.reasoningEffort)).filter(Boolean);
  const preferredEffort = defaults?.effort || text(model.defaultReasoningEffort);
  const effort = ids.includes(preferredEffort) ? preferredEffort : ids[0];
  const result: ProviderOptionDescriptor[] = [];
  if (ids.length) result.push({
    id: "reasoningEffort", label: "思考强度", role: "reasoning", type: "select", currentValue: effort,
    options: efforts.filter(option => ids.includes(text(option.reasoningEffort))).map(option => ({
      id: text(option.reasoningEffort), label: effortLabels[text(option.reasoningEffort)] || text(option.reasoningEffort),
      ...(text(option.description).trim() ? { description: text(option.description) } : {}),
      isDefault: option.reasoningEffort === effort,
    })),
  });
  const advertised = Array.isArray(model.serviceTiers) && model.serviceTiers.length
    ? records(model.serviceTiers)
    : (Array.isArray(model.additionalSpeedTiers) ? model.additionalSpeedTiers : []).map(id => ({ id }));
  const tiers = [...new Set(["default", ...advertised.map(tier => tier.id === "fast" ? "priority" : text(tier.id))])]
    .filter(tier => ["default", "priority", "ultrafast"].includes(tier));
  const preferredTier = defaults?.serviceTier || text(model.defaultServiceTier, "default");
  const tier = tiers.includes(preferredTier) ? preferredTier : "default";
  if (tiers.length > 1) result.push({
    id: "serviceTier", label: "速度", type: "select", currentValue: tier,
    options: tiers.map(id => ({ id, label: ({ default: "标准", priority: "快速", ultrafast: "极速" })[id] || id, isDefault: id === tier })),
  });
  return result;
}

export function serverConfig(bootstrap: EccBootstrap) {
  const defaults = bootstrap.modelDefaults;
  const configuredModel = defaults?.model || text(bootstrap.models.find(model => model.isDefault)?.model) || text(bootstrap.models[0]?.model);
  const selection = modelSelection({ ...defaults, model: configuredModel });
  const cwd = bootstrap.projects[0]?.path || "/";
  return {
    ...Schema.decodeUnknownSync(ServerConfig)({
      environment: environmentDescriptor,
      auth: compatAuth,
      cwd,
      keybindingsConfigPath: cwd + "/.codex/config.toml",
      keybindings: [], issues: [], availableEditors: [],
      observability: { logsDirectoryPath: cwd, localTracingEnabled: false, otlpTracesEnabled: false, otlpMetricsEnabled: false },
      settings: {
        defaultModelSelection: selection,
        defaultRuntimeMode: "auto-accept-edits",
        defaultThreadEnvMode: "local",
        newWorktreesStartFromOrigin: false,
        enableProviderUpdateChecks: false,
        enableAgentBrowserAccess: false,
        workflowsEnabled: true,
      },
      shellResumeCompletionMarker: true,
      threadResumeCompletionMarker: true,
      threadSnapshotPagination: false,
      providers: [{
        instanceId: providerId, driver: providerId, displayName: "Codex", enabled: true, installed: true,
        version: null, status: bootstrap.engine === "ready" ? "ready" : "warning",
        auth: { status: bootstrap.engine === "ready" ? "authenticated" : "unknown" },
        checkedAt: new Date().toISOString(),
        supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
        showInteractionModeToggle: true,
        supportsConversationRollback: false,
        setup: { canAuthenticate: false, canInstall: false },
        models: bootstrap.models.map(model => {
          const slug = nonempty(model.model, text(model.id));
          return {
            slug, name: nonempty(model.displayName, slug), isCustom: false,
            isDefault: configuredModel === slug,
            capabilities: { optionDescriptors: descriptors(model, defaults) },
          };
        }),
        skills: [], slashCommands: [],
      }],
    }),
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  };
}

function threadRow(thread: EccThread, detail?: { runId?: string; count?: number; pending?: Data | null }) {
  const id = threadRef(thread);
  const createdAt = timestamp(thread.createdAt);
  const updatedAt = timestamp(thread.updatedAt, createdAt);
  const pending = detail?.pending || null;
  return {
    id, projectId: thread.projectId, title: nonempty(thread.name, nonempty(thread.preview, "新会话")),
    providerInstanceId: providerId,
    modelSelection: modelSelection(thread) || { instanceId: providerId, model: "default", options: [] },
    runtimeMode: thread.sandbox === "read-only" ? "approval-required" : "auto-accept-edits",
    interactionMode: thread.mode === "plan" ? "plan" : "default",
    branch: text(thread.branch) || null,
    worktreePath: thread.workspace === "worktree" ? text(thread.workingDir) || null : null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user", creationSource: "web",
    latestRunId: detail?.runId || null,
    activeRunId: thread.active ? detail?.runId || null : null,
    status: pending ? "waiting" : thread.active ? "running" : thread.preview || detail?.count ? "completed" : "idle",
    pendingRuntimeRequest: pending,
    latestVisibleMessage: null,
    latestUserMessageAt: thread.preview ? updatedAt : null,
    hasActionableProposedPlan: false,
    itemCount: detail?.count || 0, visibleItemCount: detail?.count || 0,
    createdAt, updatedAt, archivedAt: thread.archived ? updatedAt : null,
    settledOverride: null, settledAt: null,
    pinnedAt: thread.pinned ? updatedAt : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function shellSnapshot(bootstrap: Pick<EccBootstrap, "projects" | "threads" | "modelDefaults">, sequence: number) {
  const rows = bootstrap.threads.map(thread => threadRow(thread));
  return Schema.decodeUnknownSync(OrchestrationV2ShellSnapshotJson)({
    schemaVersion: 1, snapshotSequence: sequence,
    projects: bootstrap.projects.map(project => ({
      id: project.id, title: project.name, workspaceRoot: project.path,
      repositoryIdentity: null, defaultModelSelection: modelSelection(bootstrap.modelDefaults || {}),
      defaultThreadEnvMode: "local", scripts: [],
      createdAt: fallbackTimestamp, updatedAt: fallbackTimestamp,
    })),
    threads: rows.filter(row => row.archivedAt === null),
    archivedThreads: rows.filter(row => row.archivedAt !== null),
  });
}

function mergedTurns(snapshot: EccSnapshot): Data[] {
  const turns = new Map<string, Data>();
  const settled = new Set((snapshot.turns || []).filter(turn => turn.status !== "inProgress").map(turn => text(turn.id)));
  const current = (snapshot.liveTurns || []).filter(turn => !settled.has(text(turn.id)));
  for (const turn of [...(snapshot.turns || []), ...current]) {
    const id = text(turn.id);
    const prior = turns.get(id);
    const items = new Map<string, Data>();
    for (const item of [...records(prior?.items), ...records(turn.items)]) items.set(text(item.id), item);
    turns.set(id, { ...prior, ...turn, items: [...items.values()] });
  }
  return [...turns.values()];
}

function turnStatus(turn: Data): string {
  if (turn.status === "inProgress") return "running";
  if (["completed", "failed", "interrupted", "cancelled"].includes(text(turn.status))) return text(turn.status);
  return "completed";
}

function itemBody(item: Data): Data {
  switch (item.type) {
    case "userMessage": {
      const content = records(item.content);
      return {
        type: "user_message", messageId: item.id,
        text: content.filter(part => part.type === "text").map(part => text(part.text)).join("\n"),
        attachments: content.filter(part => part.attachmentUrl).map(part => ({
          type: part.type === "localImage" ? "image" : "file",
          id: text(part.attachmentUrl).split("/").at(-1),
          name: nonempty(part.attachmentName, "附件"),
          mimeType: part.type === "localImage" ? "image/png" : "application/octet-stream",
          sizeBytes: part.type === "localImage" ? 0 : 1,
        })),
        inputIntent: "turn_start", createdBy: "user", creationSource: "web",
      };
    }
    case "agentMessage":
      return { type: "assistant_message", messageId: item.id, text: text(item.text), streaming: item.status === "inProgress" };
    case "reasoning":
      return {
        type: "reasoning",
        text: [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])]
          .map(part => typeof part === "string" ? part : text(object(part).text)).join("\n") || text(item.text),
        streaming: item.status === "inProgress",
      };
    case "commandExecution":
      return { type: "command_execution", input: text(item.command), output: text(item.aggregatedOutput),
        ...(Number.isInteger(item.exitCode) ? { exitCode: item.exitCode } : {}) };
    case "fileChange": {
      const changes = records(item.changes);
      return { type: "file_change", fileName: nonempty(changes[0]?.path, "文件修改"),
        changes: changes.map(change => ({ path: nonempty(change.path, "文件"), operation: nonempty(object(change.kind).type, text(change.kind, "update")), diffStr: text(change.diff) })) };
    }
    case "webSearch":
      return { type: "web_search", patterns: [text(item.query)].filter(Boolean), results: [] };
    case "plan":
      return { type: "proposed_plan", planId: item.id, markdown: text(item.text), streaming: item.status === "inProgress" };
    case "contextCompaction":
      return { type: "compaction", driver: providerId, ...(item.summary ? { summary: text(item.summary) } : {}) };
    default:
      return { type: "dynamic_tool", toolName: nonempty(item.tool, nonempty(item.type, "工具")),
        input: item.arguments || item.input || {}, output: item.result || item.output || item.content || null };
  }
}

function requestKind(request: Data): string {
  const method = text(request.method);
  if (method.includes("requestUserInput")) return "user_input";
  if (method.includes("fileChange") || method === "applyPatchApproval") return "file-change";
  if (method.includes("permissions")) return "permission";
  if (method.includes("elicitation")) return "mcp-elicitation";
  return "command";
}

function requestBody(request: Data): Data {
  const params = object(request.params);
  const kind = requestKind(request);
  if (kind === "user_input") return {
    type: "user_input_request", requestId: request.id,
    questions: records(params.questions).map(question => ({
      id: question.id, header: nonempty(question.header, "问题"), question: nonempty(question.question, "请补充说明"),
      options: records(question.options).map(option => ({ label: nonempty(option.label, "选项"), description: nonempty(option.description, text(option.label, "选项")), value: text(option.label) })),
      allowCustomAnswer: true, required: true,
    })),
  };
  const labels: Record<string, string> = { accept: "允许", acceptForSession: "本次会话始终允许", decline: "拒绝", cancel: "取消" };
  const options = (Array.isArray(params.availableDecisions) ? params.availableDecisions : [])
    .filter((decision): decision is string => typeof decision === "string" && Object.hasOwn(labels, decision))
    .map(decision => ({ decision, label: labels[decision] }));
  return {
    type: "approval_request", requestId: request.id, requestKind: kind,
    prompt: text(params.command) || text(params.message) || text(params.description) || text(params.title) || "请确认本次操作",
    reason: text(params.reason), ...(options.length ? { options } : {}),
  };
}

export function threadProjection(snapshot: EccSnapshot) {
  const thread = snapshot.thread;
  const id = threadRef(thread);
  const turns = mergedTurns(snapshot);
  const updatedAt = timestamp(thread.updatedAt, timestamp(thread.createdAt));
  const selection = modelSelection(thread) || { instanceId: providerId, model: "default", options: [] };
  let ordinal = 0;
  const items: Data[] = [];
  const base = (itemId: string, runId: string | null, status: string, at: string) => ({
    id: itemId, threadId: id, runId, nodeId: null, providerThreadId: null, providerTurnId: null,
    nativeItemRef: null, parentItemId: null, ordinal: ordinal++, status, title: null,
    startedAt: at, completedAt: ["running", "waiting", "pending"].includes(status) ? null : at, updatedAt: at,
  });
  const runs: Array<Data & { id: string; status: string }> = turns.map((turn, index) => {
    const status = turnStatus(turn);
    const runId = nonempty(turn.id, `${id}:turn:${index}`);
    const at = timestamp(turn.startedAt || turn.createdAt, updatedAt);
    for (const item of records(turn.items)) {
      const itemId = nonempty(item.id, `${runId}:item:${ordinal}`);
      const body = itemBody({ ...item, id: itemId });
      const messageStreaming = status === "running" && !item.status && ["agentMessage", "reasoning", "plan"].includes(text(item.type));
      const itemStatus = item.status === "inProgress" || messageStreaming ? "running" : ["failed", "interrupted", "cancelled"].includes(text(item.status)) ? text(item.status) : "completed";
      if (body.type === "assistant_message" || body.type === "reasoning" || body.type === "proposed_plan") body.streaming = itemStatus === "running";
      items.push({ ...base(itemId, runId, itemStatus, at), ...body });
    }
    const user = records(turn.items).find(item => item.type === "userMessage");
    return {
      id: runId, threadId: id, ordinal: index + 1, providerInstanceId: providerId, modelSelection: selection,
      providerThreadId: null, userMessageId: user?.id || `${runId}:user`, rootNodeId: null, activeAttemptId: null,
      status, requestedAt: at, startedAt: at, completedAt: status === "running" ? null : timestamp(turn.completedAt, at),
      checkpointId: null, contextHandoffId: null,
    };
  });
  for (const message of snapshot.queue || []) {
    if (!["queued", "failed", "uncertain"].includes(text(message.state))) continue;
    const messageId = text(message.id);
    const runId = `queued:${messageId}`;
    const at = timestamp(message.createdAt, updatedAt);
    const pending = message.state === "queued";
    runs.push({
      id: runId, threadId: id, ordinal: runs.length + 1, providerInstanceId: providerId, modelSelection: selection,
      providerThreadId: null, userMessageId: messageId, rootNodeId: null, activeAttemptId: null,
      status: pending ? "queued" : "failed", requestedAt: at, startedAt: null,
      completedAt: pending ? null : at, checkpointId: null, contextHandoffId: null,
    });
    items.push({
      ...base(messageId, runId, pending ? "pending" : "failed", at),
      type: "user_message", messageId, text: text(message.text), attachments: [],
      inputIntent: "queued_turn", createdBy: "user", creationSource: "web",
    });
    if (!pending && message.error) items.push({
      ...base(`${messageId}:error`, runId, "failed", at), type: "error",
      failure: { class: "unknown", message: text(message.error).slice(0, 4096), code: null, retryable: null },
    });
  }
  const active = Boolean(snapshot.activeTurn || runs.some(run => run.status === "running"));
  const runtimeRequests = (snapshot.requests || []).map(request => {
    const params = object(request.params);
    const requestId = nonempty(request.id, `${id}:request:${ordinal}`);
    const at = timestamp(params.startedAtMs, updatedAt);
    const runId = text(params.turnId) || text(snapshot.activeTurn) || runs.at(-1)?.id || null;
    items.push({ ...base(`${requestId}:card`, runId, "waiting", at), ...requestBody({ ...request, id: requestId }) });
    return {
      id: requestId, nodeId: `request:${requestId}`, providerTurnId: null, nativeRequestRef: null,
      kind: requestKind(request), status: "pending",
      responseCapability: { type: "live", providerSessionId: `ecc:${thread.id}` },
      createdAt: at, resolvedAt: null,
    };
  });
  const firstRequest = runtimeRequests[0];
  const row = threadRow({ ...thread, active }, { runId: runs.at(-1)?.id, count: items.length,
    pending: firstRequest ? { id: firstRequest.id, kind: firstRequest.kind, createdAt: firstRequest.createdAt } : null });
  return Schema.decodeUnknownSync(OrchestrationV2ThreadProjectionJson)({
    thread: row, runs, attempts: [], nodes: [], subagents: [], providerSessions: [], providerThreads: [], providerTurns: [],
    runtimeRequests, messages: [], plans: [], turnItems: items,
    checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [],
    visibleTurnItems: items.map((item, position) => ({ position, visibility: "local", sourceThreadId: id, sourceItemId: item.id, item })),
    updatedAt,
  });
}
