import { WS_METHODS, type PreviewEvent, type PreviewSessionSnapshot } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Stream from 'effect/Stream';
import { eccGet, eccPost } from './api';

const subscribers = new Set<Queue.Queue<PreviewEvent>>();
const snapshots = new Map<string, PreviewSessionSnapshot>();
let revision = 0;
let serverEpoch = 'ecc-browser';
let epochKnown = false;

function keyOf(snapshot: Pick<PreviewSessionSnapshot, 'threadId' | 'tabId'>) {
  return snapshot.threadId + ':' + snapshot.tabId;
}

function broadcast(event: PreviewEvent) {
  for (const queue of subscribers) Effect.runSync(Queue.offer(queue, event));
}

export function observePreview(snapshot: PreviewSessionSnapshot) {
  const key = keyOf(snapshot);
  const previous = snapshots.get(key);
  snapshots.set(key, snapshot);
  const comparable = (value: PreviewSessionSnapshot) => JSON.stringify({
    navStatus: value.navStatus, canGoBack: value.canGoBack, canGoForward: value.canGoForward,
    viewport: value.viewport, colorScheme: value.colorScheme, zoomFactor: value.zoomFactor,
  });
  if (previous && comparable(previous) === comparable(snapshot)) return;
  broadcast({ type: previous ? 'navigated' : 'opened', threadId: snapshot.threadId, tabId: snapshot.tabId,
    snapshot, serverEpoch, revision: ++revision, createdAt: new Date().toISOString() });
}

export async function browserAction(threadId: string, tabId: string, action: Record<string, unknown>) {
  const snapshot = await eccPost('/api/remote/browser/action', { threadId, tabId, ...action }) as PreviewSessionSnapshot;
  observePreview(snapshot);
  return snapshot;
}

const run = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: error => error });
async function list(threadId: string) {
  const result = await eccGet('/api/remote/browser/list?threadId=' + encodeURIComponent(threadId)) as {
    sessions: PreviewSessionSnapshot[]; serverEpoch: string; revision: number;
  };
  if (serverEpoch !== result.serverEpoch) { snapshots.clear(); revision = 0; serverEpoch = result.serverEpoch; }
  epochKnown = true;
  revision = Math.max(revision, result.revision);
  for (const snapshot of result.sessions) snapshots.set(keyOf(snapshot), snapshot);
  return { ...result, revision };
}
const change = (operation: string) => (input: Record<string, unknown>) => run(async () => {
  if (!epochKnown) await list(String(input.threadId));
  const snapshot = await eccPost('/api/remote/browser/' + operation, input) as PreviewSessionSnapshot;
  observePreview(snapshot);
  return snapshot;
});

export const previewHandlers = {
  [WS_METHODS.previewOpen]: change('open'),
  [WS_METHODS.previewResize]: change('resize'),
  [WS_METHODS.previewAdjust]: change('adjust'),
  [WS_METHODS.previewList]: (input: { threadId: string }) => run(() => list(input.threadId)),
  [WS_METHODS.previewClose]: (input: { threadId: string; tabId?: string }) => run(async () => {
    await eccPost('/api/remote/browser/close', input);
    for (const [key, snapshot] of snapshots) {
      if (snapshot.threadId !== input.threadId || input.tabId && snapshot.tabId !== input.tabId) continue;
      snapshots.delete(key);
      broadcast({ type: 'closed', threadId: snapshot.threadId, tabId: snapshot.tabId,
        serverEpoch, revision: ++revision, createdAt: new Date().toISOString() });
    }
  }),
  [WS_METHODS.subscribePreviewEvents]: () => Stream.unwrap(Effect.gen(function* () {
    const queue = yield* Queue.unbounded<PreviewEvent>();
    subscribers.add(queue);
    yield* Effect.addFinalizer(() => Effect.sync(() => { subscribers.delete(queue); }));
    return Stream.fromQueue(queue);
  })),
  [WS_METHODS.previewReportProfiles]: () => Effect.void,
  [WS_METHODS.previewReportStatus]: () => Effect.void,
  [WS_METHODS.previewClearProfile]: () => Effect.fail(new Error('浏览器登录资料随 ECC 登录隔离。可在当前网页菜单中清除 Cookie。')),
};
