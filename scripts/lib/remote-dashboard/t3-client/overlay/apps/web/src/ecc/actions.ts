import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationMessageContext,
  OrchestrationV2Command,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2ThreadProjection,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";

export interface EccAttachment {
  readonly name: string;
  readonly mime: string;
  readonly data: string;
}

export interface EccThread {
  readonly id: string;
  readonly clientThreadId?: string;
  readonly workingDir?: string;
  readonly [key: string]: unknown;
}

export interface ActionDependencies {
  readonly get: (path: string) => Promise<unknown>;
  readonly post: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  readonly nativeId: (threadId: string) => string | Promise<string>;
  readonly getProjection: (threadId: string) => Promise<OrchestrationV2ThreadProjection>;
  readonly recordThread: (thread: EccThread) => void | Promise<void>;
  readonly nextSequence: () => number;
  readonly getAttachment?: (id: string) => Promise<EccAttachment | undefined>;
}

const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const effortValues = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const tierValues = new Set(["default", "priority", "ultrafast"]);

function requestId(value: string | undefined, label: string): string {
  const id = value ?? crypto.randomUUID();
  if (!uuidPattern.test(id)) throw new Error(`${label}无效，请刷新会话后重试。`);
  return id;
}

function sandboxFor(runtimeMode: RuntimeMode): "read-only" | "workspace-write" {
  return runtimeMode === "approval-required" ? "read-only" : "workspace-write";
}

function modelSettings(selection: ModelSelection | undefined): Record<string, unknown> {
  if (!selection) return {};
  if (selection.instanceId !== "codex") throw new Error("ECC 当前仅支持 Codex 模型。");
  const options = new Map((selection.options ?? []).map(option => [option.id, option.value]));
  const effort = options.get("reasoningEffort");
  const tier = options.get("serviceTier");
  if (effort !== undefined && (typeof effort !== "string" || !effortValues.has(effort))) {
    throw new Error("请选择模型支持的思考强度。");
  }
  const serviceTier = tier === "fast" ? "priority" : tier;
  if (serviceTier !== undefined && (typeof serviceTier !== "string" || !tierValues.has(serviceTier))) {
    throw new Error("请选择模型支持的运行速度。");
  }
  return {
    model: selection.model,
    ...(effort === undefined ? {} : { effort }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
  };
}

function messageContext(text: string, context: OrchestrationMessageContext | undefined) {
  const records = context?.records ?? [];
  const byId = new Map(records.map(record => [record.contextId, record]));
  const rendered = text.replace(
    /\[([^\]]*)\]\(t3-context:\/\/v1\/[a-z-]+\/([a-z0-9_-]+)\)/gi,
    (reference, label: string, id: string) => {
      const record = byId.get(id);
      if (!record) return reference;
      if (record.kind === "skill" && "name" in record && typeof record.name === "string") return "$" + record.name;
      if (record.kind === "mention" && "path" in record && typeof record.path === "string") return record.path;
      return record.label || label;
    },
  );
  const additional = records.flatMap(record => {
    if (["skill", "mention", "image", "file"].includes(record.kind)) return [];
    return [record.label + "\n" + JSON.stringify(record)];
  });
  const skills = [...new Set(records.flatMap(record =>
    record.kind === "skill" && "name" in record && typeof record.name === "string" ? [record.name] : [],
  ))];
  const content = [rendered, ...additional].filter(Boolean).join("\n\n");
  if (content.length > 65_536) throw new Error("消息文字及引用内容合计最多 65,536 个字符。");
  if (skills.length > 8 || skills.some(name => name.length > 160)) throw new Error("每条消息最多选择 8 个技能。");
  return { text: content, skills };
}

async function storedAttachments(
  attachments: ReadonlyArray<ChatAttachment>,
  lookup: ActionDependencies["getAttachment"],
): Promise<Array<EccAttachment>> {
  if (attachments.length > 4) throw new Error("每条消息最多添加 4 个附件。");
  let total = 0;
  return Promise.all(attachments.map(async attachment => {
    if (attachment.sizeBytes > 5 * 1024 * 1024) throw new Error("单个附件最多 5 MiB。");
    total += attachment.sizeBytes;
    if (total > 10 * 1024 * 1024) throw new Error("附件总大小最多 10 MiB。");
    const saved = await lookup?.(attachment.id);
    if (!saved) throw new Error(`附件「${attachment.name}」尚未准备完成，请重新添加后发送。`);
    return saved;
  }));
}

function normalizeAnswers(answers: Readonly<Record<string, unknown>>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(answers).map(([id, answer]) => {
    if (typeof answer === "string") return [id, [answer]];
    if (Array.isArray(answer) && answer.every(value => typeof value === "string")) return [id, answer];
    if (answer && typeof answer === "object" && "answers" in answer &&
        Array.isArray(answer.answers) && answer.answers.every(value => typeof value === "string")) {
      return [id, answer.answers];
    }
    if (answer && typeof answer === "object" && "selectedOptionValues" in answer) {
      const selected = Array.isArray(answer.selectedOptionValues) ? answer.selectedOptionValues : [];
      const custom = "customAnswer" in answer && typeof answer.customAnswer === "string" ? answer.customAnswer : "";
      const values = [...selected, custom].filter(value => typeof value === "string" && value.trim());
      return [id, values];
    }
    throw new Error("补充回答格式无效，请重新选择或输入答案。");
  }));
}

function createdThread(result: unknown): EccThread {
  if (!result || typeof result !== "object" || !("thread" in result)) throw new Error("ECC 未返回会话资料。");
  const thread = result.thread;
  if (!thread || typeof thread !== "object" || !("id" in thread) || typeof thread.id !== "string") {
    throw new Error("ECC 返回的会话编号无效。");
  }
  return thread as EccThread;
}

export function createActions(dependencies: ActionDependencies) {
  const { post, nativeId, getProjection, recordThread, nextSequence, getAttachment } = dependencies;
  const pathFor = async (threadId: string, action: string) =>
    "/api/remote/threads/" + encodeURIComponent(await nativeId(threadId)) + "/" + action;

  async function sendMessage(threadId: string, message: {
    readonly messageId?: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly delivery?: "queue" | "steer";
  }) {
    const content = messageContext(message.text, message.context);
    return post(await pathFor(threadId, "message"), {
      id: requestId(message.messageId, "消息编号"),
      ...content,
      attachments: await storedAttachments(message.attachments, getAttachment),
      ...modelSettings(message.modelSelection),
      delivery: message.delivery ?? "queue",
    });
  }

  async function launch(input: OrchestrationV2ThreadLaunchInput): Promise<OrchestrationV2ThreadLaunchResult> {
    const clientThreadId = requestId(input.threadId ?? input.commandId, "会话编号");
    if (input.workspaceStrategy.type === "existing_worktree") {
      throw new Error("请为 ECC 会话选择本地项目或新的工作树。");
    }
    // Prepare files before creating a thread so an unavailable upload keeps the editable draft.
    if (input.initialMessage) {
      await storedAttachments(input.initialMessage.attachments, getAttachment);
      messageContext(input.initialMessage.text, input.initialMessage.context);
    }
    const thread = createdThread(await post("/api/remote/threads", {
      creationId: clientThreadId,
      clientThreadId,
      projectId: input.projectId,
      name: input.title,
      ...modelSettings(input.modelSelection),
      mode: input.interactionMode,
      sandbox: sandboxFor(input.runtimeMode),
      workspace: input.workspaceStrategy.type === "worktree" ? "worktree" : "project",
      ...(input.workspaceStrategy.type === "worktree" ? { baseBranch: input.workspaceStrategy.baseRef } : {}),
    }));
    await recordThread(thread);
    if (input.initialMessage) {
      await sendMessage(thread.id, {
        ...input.initialMessage,
        messageId: input.initialMessage.messageId ?? input.commandId,
        modelSelection: input.modelSelection,
      });
    }
    return {
      threadId: clientThreadId as ThreadId,
      projection: await getProjection(thread.id),
      resumed: false,
      sequence: nextSequence(),
    };
  }

  async function dispatch(command: OrchestrationV2Command): Promise<OrchestrationV2DispatchCommandResult> {
    switch (command.type) {
      case "message.dispatch":
        if (command.dispatchMode.type === "restart_active" || command.freshContext || command.outputSchema) {
          throw new Error("此操作需要开启新的 ECC 会话。");
        }
        await sendMessage(command.threadId, {
          ...command,
          delivery: command.dispatchMode.type === "steer_active" ? "steer" : "queue",
        });
        break;
      case "thread.stop":
      case "run.interrupt":
        await post(await pathFor(command.threadId, "interrupt"), {});
        break;
      case "thread.metadata.update":
        if (command.branch !== undefined || command.worktreePath !== undefined || command.continuation !== undefined || command.regenerateTitle) {
          throw new Error("ECC 现有会话支持修改标题。切换工作区请创建新会话。");
        }
        if (command.title !== undefined) {
          await recordThread(createdThread(await post(await pathFor(command.threadId, "rename"), { name: command.title })));
        }
        break;
      case "thread.pin":
      case "thread.unpin":
        await recordThread(createdThread(await post(await pathFor(command.threadId, "pin"), { pinned: command.type === "thread.pin" })));
        break;
      case "thread.archive":
      case "thread.unarchive":
        await recordThread(createdThread(await post(await pathFor(command.threadId, "archive"), { archived: command.type === "thread.archive" })));
        break;
      case "thread.model-selection.set":
        await recordThread(createdThread(await post(await pathFor(command.threadId, "settings"), modelSettings(command.modelSelection))));
        break;
      case "thread.runtime-mode.set":
        await recordThread(createdThread(await post(await pathFor(command.threadId, "settings"), { sandbox: sandboxFor(command.runtimeMode) })));
        break;
      case "thread.interaction-mode.set":
        await recordThread(createdThread(await post(await pathFor(command.threadId, "settings"), { mode: command.interactionMode })));
        break;
      case "runtime-request.respond": {
        if (command.attachmentsByQuestionId && Object.values(command.attachmentsByQuestionId).some(attachments => attachments.length)) {
          throw new Error("请在补充回答中填写文字，并通过消息输入框添加附件。");
        }
        const decision = command.decision === "acceptAlways" ? "acceptForSession" : command.decision;
        await post(await pathFor(command.threadId, "approval"), {
          id: command.requestId,
          ...(decision === undefined ? {} : { decision }),
          ...(command.answers === undefined ? {} : { answers: normalizeAnswers(command.answers) }),
        });
        break;
      }
      case "queued-run.cancel":
        await post(await pathFor(command.threadId, "queue/cancel"), { id: command.runId });
        break;
      case "thread.fork": {
        if (command.sideChat || command.sourcePoint.type === "checkpoint") {
          throw new Error("ECC 支持从会话或指定轮次创建分支。");
        }
        const thread = createdThread(await post(await pathFor(command.sourceThreadId, "fork"), {
          clientThreadId: requestId(command.targetThreadId, "会话分支编号"),
          ...(command.title ? { name: command.title } : {}),
          ...(command.sourcePoint.type === "run" ? { turnId: command.sourcePoint.runId } : {}),
        }));
        await recordThread(thread);
        break;
      }
      case "thread.visit":
      case "thread.created.record":
        // Navigation visits do not alter the Codex session or start a new turn.
        break;
      default:
        throw new Error("ECC 暂不支持此操作（" + command.type + "）。");
    }
    return { sequence: nextSequence() };
  }

  return { launch, dispatch };
}
