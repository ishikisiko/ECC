import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { eccGet, eccPost } from "./api";

const route = (action: string) => "/api/remote/workflows/" + action;
const fetchValue = (action: string) => Effect.tryPromise({
  try: () => eccGet(route(action)),
  catch: error => error,
});
const change = (action: string, input: Record<string, unknown>) => Effect.tryPromise({
  try: () => eccPost(route(action), input),
  catch: error => error,
});

const observe = (action: string) => Stream.unwrap(Effect.gen(function* () {
  const queue = yield* Queue.unbounded<unknown, unknown>();
  let stopped = false;
  let pending = false;
  let previous = "";
  const read = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      const value = await eccGet(route(action));
      const serialized = JSON.stringify(value);
      if (!stopped && serialized !== previous) {
        previous = serialized;
        await Effect.runPromise(Queue.offer(queue, value));
      }
    } catch (error) {
      if (!stopped) {
        stopped = true;
        await Effect.runPromise(Queue.fail(queue, error));
      }
    } finally {
      pending = false;
    }
  };
  void read();
  const timer = setInterval(() => void read(), 2500);
  yield* Effect.addFinalizer(() => Effect.sync(() => { stopped = true; clearInterval(timer); }));
  return Stream.fromQueue(queue);
}));

export const workflowHandlers = {
  [WS_METHODS.workflowsSubscribe]: () => observe("snapshot"),
  [WS_METHODS.workflowsCounts]: () => observe("counts"),
  [WS_METHODS.workflowsGet]: (input: { runId: string }) => fetchValue("get?runId=" + encodeURIComponent(input.runId)),
  [WS_METHODS.workflowsGetDefinition]: () => fetchValue("definitions"),
  [WS_METHODS.workflowsSaveDefinition]: (input: { name: string; source: string }) => change("save", input),
  [WS_METHODS.workflowsDeleteDefinition]: (input: { name: string }) => change("delete", input),
  [WS_METHODS.workflowsAnswer]: (input: { runId: string; name: string; choice: string; reason?: string }) => change("answer", input),
  [WS_METHODS.workflowsResume]: (input: { runId: string }) => change("resume", input),
  [WS_METHODS.workflowsCancel]: (input: { runId: string; reason?: string }) => change("cancel", input),
};
