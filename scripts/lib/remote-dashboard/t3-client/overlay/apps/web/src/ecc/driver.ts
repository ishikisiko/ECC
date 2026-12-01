import {
  ORCHESTRATION_V2_WS_METHODS as orch, WS_METHODS as ws, WsRpcGroup,
  type OrchestrationV2ThreadLaunchInput, type OrchestrationV2Command,
} from "@t3tools/contracts";
import { ConnectionTransientError, type ConnectionCatalogEntry, type EnvironmentConnectionLease } from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { RpcSchema } from "effect/rpc";
import { bootstrap, eccGet, eccPost } from "./api";
import { createActions } from "./actions";
import { preparedAttachments } from "./uploads";
import { previewHandlers } from "./preview";
import { workflowHandlers } from "./workflows";
import {
  environmentDescriptor, serverConfig, shellSnapshot, threadProjection, threadRef,
  type EccBootstrap, type EccSnapshot, type EccThread,
} from "./projection";

type Rows = Pick<EccBootstrap, "projects" | "threads">;
type Refs = { available: boolean; current: string | null; defaultBranch: string | null; branches: string[] };
type FlowItem = { kind: "synchronized" } | { kind: "snapshot"; snapshot: ReturnType<typeof shellSnapshot> }
  | { kind: "snapshot"; snapshotSequence: number; projection: ReturnType<typeof threadProjection> };

const errorFrom = (value: unknown) => value instanceof Error ? value : new Error(String(value));
const request = <A>(call: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: call, catch: errorFrom });
const projectPath = (id: string, action: string) => `/api/remote/projects/${encodeURIComponent(id)}/${action}`;
const threadPath = (id: string) => `/api/remote/threads/${encodeURIComponent(id)}`;

function updates<A>(path: string, decode: (value: A, full: boolean) => FlowItem) {
  return Stream.unwrap(Effect.gen(function* () {
    const queue = yield* Queue.sliding<FlowItem>(8);
    const stream = new EventSource(path);
    let synchronized = false;
    function receive(event: MessageEvent<string>) {
      try {
        const item = decode(JSON.parse(event.data) as A, event.type === "snapshot");
        Queue.offerUnsafe(queue, item);
        if (!synchronized) {
          synchronized = true;
          Queue.offerUnsafe(queue, { kind: "synchronized" });
        }
      } catch (error) {
        console.error("ECC 会话同步失败", errorFrom(error).message);
      }
    }
    stream.addEventListener("snapshot", receive);
    stream.addEventListener("update", receive);
    yield* Effect.addFinalizer(() => Effect.sync(() => stream.close()));
    return Stream.fromQueue(queue);
  }));
}

function makeSession(initial: EccBootstrap): EnvironmentConnectionLease["session"] {
  let rows: Rows = initial;
  let catalog = serverConfig(initial);
  let sequence = Date.now();
  const nextSequence = () => ++sequence;
  const recordThread = (thread: EccThread) => {
    rows = { ...rows, threads: [...rows.threads.filter(previous => previous.id !== thread.id), thread] };
  };
  const nativeId = (id: string) => rows.threads.find(thread => threadRef(thread) === id)?.id ?? id;
  const findWorkspace = (cwd?: string) => {
    const thread = rows.threads.find(entry => entry.workingDir === cwd && entry.workspace === "worktree");
    const project = rows.projects.find(entry => entry.path === cwd || entry.id === thread?.projectId);
    return { project, thread };
  };

  async function refreshCatalog() {
    const data = await bootstrap<EccBootstrap>();
    rows = data;
    catalog = serverConfig(data);
    return catalog;
  }

  function shell() {
    return shellSnapshot({ ...rows, modelDefaults: initial.modelDefaults }, nextSequence());
  }

  async function refreshProviders(input: { cwd?: string; modelCatalogOnly?: boolean; refreshModels?: boolean }) {
    if (input.refreshModels) await refreshCatalog();
    const { project, thread } = findWorkspace(input.cwd);
    if (!project || input.modelCatalogOnly) return { providers: catalog.providers };
    const query = thread ? "?thread=" + encodeURIComponent(thread.id) : "";
    const data = await eccGet<{ skills: ReadonlyArray<{ name: string; description?: string; path?: string }> }>(projectPath(project.id, "skills") + query);
    const skills = data.skills.flatMap(skill => skill.path ? [{
      name: skill.name, path: skill.path, enabled: true,
      ...(skill.description?.trim() ? { description: skill.description.trim() } : {}),
    }] : []);
    return {
      providers: catalog.providers.map(provider => ({
        ...provider, workspaceSnapshots: [{ cwd: input.cwd ?? project.path, checkedAt: DateTime.nowUnsafe(), slashCommands: [], skills }],
      })),
    };
  }

  async function gitRefs(cwd: string): Promise<Refs> {
    const { project, thread } = findWorkspace(cwd);
    if (!project) return { available: false, current: null, defaultBranch: null, branches: [] };
    const refs = await eccGet<Refs>(projectPath(project.id, "branches"));
    return thread && typeof thread.branch === "string" ? { ...refs, current: thread.branch } : refs;
  }

  async function listRefs(input: { cwd: string; query?: string; limit?: number; cursor?: number }) {
    const data = await gitRefs(input.cwd);
    const query = input.query?.trim().toLowerCase() || "";
    const refs = data.branches.filter(name => name.toLowerCase().includes(query)).map(name => ({
      name, current: name === data.current, isDefault: name === data.defaultBranch, worktreePath: null,
    }));
    const start = input.cursor ?? 0;
    const page = refs.slice(start, start + (input.limit ?? refs.length));
    return { isRepo: data.available, isAtRepositoryRoot: data.available, hasPrimaryRemote: false,
      refs: page, totalCount: refs.length, nextCursor: start + page.length < refs.length ? start + page.length : null };
  }

  async function gitLocal(cwd: string) {
    const refs = await gitRefs(cwd);
    return { isRepo: refs.available, hasPrimaryRemote: false, isDefaultRef: refs.current === refs.defaultBranch,
      refName: refs.current, hasWorkingTreeChanges: false, workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 } };
  }

  async function getProjection(id: string) {
    return threadProjection(await eccGet<EccSnapshot>(threadPath(id)));
  }

  const actions = createActions({ get: eccGet, post: eccPost, nativeId, getProjection, recordThread, nextSequence,
    getAttachment: preparedAttachments.lookup });

  const configSnapshot = () => ({ version: 1 as const, type: "snapshot" as const, config: catalog });
  const configStream = () => Stream.concat(Stream.make(configSnapshot()), Stream.never);
  const handlers: Record<string, (input: never) => unknown> = {
    [ws.serverGetConfig]: () => Effect.sync(() => catalog),
    [ws.serverProbe]: () => Effect.succeed({ serverTime: DateTime.nowUnsafe() }),
    [ws.subscribeServerConfig]: configStream,
    [ws.subscribeServerLifecycle]: () => Stream.concat(Stream.make({
      version: 1, sequence: 1, type: "welcome", payload: {
        environment: environmentDescriptor, cwd: catalog.cwd,
        projectName: rows.projects[0]?.name ?? "ECC", bootstrapStatus: "complete",
      },
    }), Stream.never),
    [ws.serverRefreshProviders]: (input: Parameters<typeof refreshProviders>[0]) => request(() => refreshProviders(input)),
    [ws.vcsListRefs]: (input: Parameters<typeof listRefs>[0]) => request(() => listRefs(input)),
    [ws.subscribeVcsStatus]: (input: { cwd: string }) => Stream.concat(
      Stream.fromEffect(request(async () => ({ _tag: "snapshot", local: await gitLocal(input.cwd), remote: null }))), Stream.never),
    [ws.vcsRefreshStatus]: (input: { cwd: string }) => request(async () => ({ ...await gitLocal(input.cwd), hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null })),
    [ws.subscribeTerminalMetadata]: () => Stream.concat(Stream.make({ type: "snapshot", terminals: [] }), Stream.never),
    [ws.assetsPersistChatAttachments]: preparedAttachments.persist,
    [ws.attachmentsCreateUploadUrl]: preparedAttachments.reserve,
    [ws.attachmentsDelete]: preparedAttachments.remove,
    [ws.assetsCreateUrl]: preparedAttachments.assetUrl,
    [orch.subscribeShell]: () => updates<Rows>("/api/remote/session-list/events", data => {
      rows = data;
      return { kind: "snapshot", snapshot: shell() };
    }),
    [orch.subscribeThread]: (input: { threadId: string }) => {
      let history: EccSnapshot["turns"] = [];
      return updates<EccSnapshot>(threadPath(nativeId(input.threadId)) + "/events", (data, full) => {
        if (full) history = data.turns ?? [];
        recordThread(data.thread);
        return { kind: "snapshot", snapshotSequence: nextSequence(), projection: threadProjection({ ...data, turns: history }) };
      });
    },
    [orch.getThreadProjection]: (input: { threadId: string }) => request(() => getProjection(nativeId(input.threadId))),
    [orch.getArchivedShellSnapshot]: () => request(async () => {
      await refreshCatalog();
      const current = shell();
      return { ...current, threads: current.archivedThreads ?? [] };
    }),
    [orch.launchThread]: (input: OrchestrationV2ThreadLaunchInput) => request(() => actions.launch(input)),
    [orch.dispatchCommand]: (input: OrchestrationV2Command) => request(() => actions.dispatch(input)),
    ...previewHandlers,
    ...workflowHandlers,
  };

  const client = new Proxy(handlers, {
    get(target, method: string) {
      if (Object.hasOwn(target, method)) return target[method];
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc && RpcSchema.isStreamSchema(rpc.successSchema)) return () => Stream.never;
      return () => Effect.fail(new Error("ECC 未提供此操作。"));
    },
  });
  return {
    client: client as unknown as WsRpcProtocolClient,
    initialConfig: Effect.sync(() => catalog), subscribeServerConfig: configStream,
    ready: Effect.void, probe: Effect.void, inboundFrames: Effect.succeed(0), closed: Effect.never,
  };
}

const ownTarget = (entry: ConnectionCatalogEntry) => entry.target._tag === "PrimaryConnectionTarget" &&
  entry.target.environmentId === environmentDescriptor.environmentId && new URL(entry.target.httpBaseUrl).origin === location.origin;

export const eccDriver = {
  connect: (entry: ConnectionCatalogEntry) => Effect.tryPromise({
    try: async (): Promise<EnvironmentConnectionLease> => {
      if (!ownTarget(entry)) throw new Error("ECC 只连接当前工作台。");
      const data = await bootstrap<EccBootstrap>();
      return {
        prepared: {
          environmentId: environmentDescriptor.environmentId, label: environmentDescriptor.label,
          httpBaseUrl: location.origin, socketUrl: location.origin.replace(/^http/, "ws"),
          httpAuthorization: null, target: entry.target,
        },
        session: makeSession(data), refusedRouteIds: [],
      };
    },
    catch: error => new ConnectionTransientError({ reason: "remote-unavailable", detail: errorFrom(error).message, hop: "server" }),
  }),
  preflight: (entry: ConnectionCatalogEntry) => Effect.succeed(ownTarget(entry)),
  checkHost: () => Effect.succeed("unchecked" as const),
};
