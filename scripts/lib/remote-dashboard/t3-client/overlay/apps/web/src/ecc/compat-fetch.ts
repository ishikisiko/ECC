import {
  EnvironmentInternalError,
  EnvironmentResourceNotFoundError,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { bootstrap, eccGet } from "./api";
import { shellSnapshot, threadProjection, threadRef, type EccBootstrap, type EccSnapshot } from "./projection";

type HistoryPage = { turns: EccSnapshot["turns"]; nextCursor: string | null };
type Snapshot = EccSnapshot & { nextCursor?: string | null };

const encodeShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
const encodeDetail = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot));
const encodeBounded = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot));
const encodeHistory = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeMissing = Schema.encodeSync(Schema.toCodecJson(EnvironmentResourceNotFoundError));
const encodeError = Schema.encodeSync(Schema.toCodecJson(EnvironmentInternalError));

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Supplies only the native client's snapshot/history HTTP calls from ECC's own store. */
export const eccCompatFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : null;
  const url = new URL(request?.url ?? String(input), location.href);
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const shell = url.pathname === "/api/orchestration/shell";
  const threadRoute = /^\/api\/orchestration\/threads\/([^/]+)(?:\/(bounded|history))?$/.exec(url.pathname);
  if (url.origin !== location.origin || method !== "GET" || (!shell && !threadRoute)) {
    return globalThis.fetch(input, init);
  }
  const signal = init?.signal ?? request?.signal;
  if (signal?.aborted) signal.throwIfAborted();
  try {
    const rows = await bootstrap<EccBootstrap>();
    if (signal?.aborted) signal.throwIfAborted();
    if (shell) {
      return response(encodeShell(shellSnapshot(rows, 0)));
    }
    const alias = decodeURIComponent(threadRoute![1]!);
    const thread = rows.threads.find(candidate => threadRef(candidate) === alias || candidate.id === alias);
    if (!thread) return response(encodeMissing(new EnvironmentResourceNotFoundError({
      code: "not_found", reason: "thread_not_found", traceId: "ecc-history",
    })), 404);

    const path = "/api/remote/threads/" + encodeURIComponent(thread.id);
    if (threadRoute![2] === "history") {
      const cursor = url.searchParams.get("cursor");
      if (!cursor || cursor.length > 4096) throw new Error("历史分页位置无效，请重新打开会话。");
      const page = await eccGet<HistoryPage>(path + "/history?cursor=" + encodeURIComponent(cursor), signal ?? undefined);
      const projection = threadProjection({ thread, turns: page.turns ?? [] });
      return response(encodeHistory({
        snapshotSequence: 0,
        items: projection.visibleTurnItems,
        nextCursor: page.nextCursor ?? null,
        hasMoreHistory: Boolean(page.nextCursor),
      }));
    }

    const snapshot = await eccGet<Snapshot>(path, signal ?? undefined);
    const projection = threadProjection(snapshot);
    const bounded = {
      snapshotSequence: 0,
      projection,
      historyCursor: snapshot.nextCursor ?? null,
      hasMoreHistory: Boolean(snapshot.nextCursor),
      latestLocalTurnOrdinal: projection.runs.at(-1)?.ordinal ?? null,
    };
    return response(threadRoute![2] === "bounded" ? encodeBounded(bounded) : encodeDetail(bounded));
  } catch (cause) {
    if (signal?.aborted) signal.throwIfAborted();
    const reason = shell ? "orchestration_snapshot_failed"
      : threadRoute?.[2] === "history" ? "orchestration_thread_history_failed"
        : "orchestration_thread_bounded_snapshot_failed";
    return response(encodeError(new EnvironmentInternalError({
      code: "internal_error", reason,
      detail: cause instanceof Error ? cause.message : "ECC 无法读取会话，请稍后重试。",
      traceId: "ecc-history",
    })), 500);
  }
};
