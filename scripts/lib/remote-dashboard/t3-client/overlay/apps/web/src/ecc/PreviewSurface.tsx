import type { EnvironmentId, PreviewSessionSnapshot, PreviewViewportSetting } from '@t3tools/contracts';
import type { PreviewStreamControl, PreviewStreamViewport } from '@t3tools/client-runtime/preview/server-browser-stream';
import { type MouseEvent, type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { eccPost } from './api';
import { browserAction, observePreview } from './preview';

export interface ServerBrowserHandle {
  readonly navigate: (url: string) => void;
  readonly history: (delta: -1 | 1) => void;
  readonly reload: (options?: { readonly ignoreCache?: boolean }) => void;
  readonly stopLoading: () => void;
  readonly viewport: (setting: PreviewViewportSetting) => void;
  readonly canvas: () => HTMLCanvasElement | null;
}

interface PreviewSurfaceProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly tabId: string;
  readonly visible: boolean;
  readonly followSize?: boolean;
  readonly controlPosition?: 'top' | 'bottom';
  readonly onFirstFrame?: () => void;
  readonly onNoFrames?: () => void;
  readonly onViewport?: (viewport: PreviewStreamViewport) => void;
  readonly onControl?: (control: PreviewStreamControl | null) => void;
  readonly onPopup?: (tabId: string) => void;
  readonly className?: string;
  readonly pdfUrl?: string | null;
  readonly ref?: Ref<ServerBrowserHandle>;
}

export function PreviewSurface(props: PreviewSurfaceProps) {
  const surface = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef(false);
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const wheel = useRef({ x: 0, y: 0, timer: null as ReturnType<typeof setTimeout> | null });
  const callbacks = useRef(props);
  callbacks.current = props;
  const [error, setError] = useState('');
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const request = (input: Record<string, unknown>) => {
    pending.current = pending.current.catch(() => {}).then(() => browserAction(props.threadId, props.tabId, input))
      .then(() => { void refresh.current?.(); }).catch(cause => setError(String(cause.message || cause)));
  };

  useImperativeHandle(props.ref, () => ({
    navigate: url => request({ action: 'navigate', url }),
    history: delta => request({ action: 'history', delta }),
    reload: () => request({ action: 'reload' }),
    stopLoading: () => request({ action: 'stop' }),
    viewport: setting => {
      void eccPost('/api/remote/browser/resize', { threadId: props.threadId, tabId: props.tabId, viewport: setting })
        .then(value => { observePreview(value as PreviewSessionSnapshot); return refresh.current?.(); })
        .catch(cause => setError(String(cause.message || cause)));
    },
    canvas: () => canvas.current,
  }), [props.threadId, props.tabId]);

  useEffect(() => {
    if (!props.visible || props.followSize === false || !surface.current) return;
    let timer: ReturnType<typeof setTimeout>;
    let previous = '';
    const observer = new ResizeObserver(([entry]) => {
      if (!entry?.contentRect.width || !entry.contentRect.height) return;
      const width = Math.max(240, Math.min(1920, Math.round(entry.contentRect.width)));
      const height = Math.max(240, Math.min(1080, Math.round(entry.contentRect.height)));
      const size = width + 'x' + height;
      clearTimeout(timer);
      if (previous === size) return;
      timer = setTimeout(() => {
        previous = size;
        void eccPost('/api/remote/browser/resize', { threadId: props.threadId, tabId: props.tabId, followPanel: true, size: { width, height } })
          .then(() => refresh.current?.())
          .catch(() => { previous = ''; });
      }, 180);
    });
    observer.observe(surface.current);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [props.threadId, props.tabId, props.visible, props.followSize]);

  useEffect(() => {
    if (!props.visible) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let first = true;
    const abort = new AbortController();
    const paint = async () => {
      if (disposed || document.visibilityState === 'hidden') return;
      const target = canvas.current;
      if (!target) return;
      try {
        const query = new URLSearchParams({ threadId: props.threadId, tabId: props.tabId });
        const response = await fetch('/api/remote/browser/frame?' + query, { credentials: 'same-origin', signal: abort.signal });
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          throw new Error(result.error || '浏览器画面暂时不可用。');
        }
        const state = response.headers.get('X-ECC-Preview');
        if (state) observePreview(JSON.parse(decodeURIComponent(state)));
        const bitmap = await createImageBitmap(await response.blob());
        if (disposed) { bitmap.close(); return; }
        target.width = bitmap.width;
        target.height = bitmap.height;
        target.getContext('2d')?.drawImage(bitmap, 0, 0);
        callbacks.current.onViewport?.({ width: bitmap.width, height: bitmap.height });
        bitmap.close();
        setError('');
        if (first) { first = false; callbacks.current.onFirstFrame?.(); }
        callbacks.current.onControl?.({ canOperate: true, controller: 'you', generation: 1, dialog: null });
      } catch (cause) {
        if (disposed) return;
        setError(cause instanceof Error ? cause.message : '浏览器画面暂时不可用。');
        callbacks.current.onNoFrames?.();
      }
    };
    const schedule = async () => {
      await paint();
      if (!disposed) timer = setTimeout(schedule, 650);
    };
    refresh.current = paint;
    void schedule();
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (wheel.current.timer) clearTimeout(wheel.current.timer);
      wheel.current = { x: 0, y: 0, timer: null };
      abort.abort();
      refresh.current = null;
      callbacks.current.onControl?.(null);
    };
  }, [props.threadId, props.tabId, props.visible]);

  const pointer = (event: MouseEvent<HTMLCanvasElement>) => {
    const target = event.currentTarget;
    const box = target.getBoundingClientRect();
    request({ action: 'click', x: (event.clientX - box.left) * target.width / box.width,
      y: (event.clientY - box.top) * target.height / box.height, button: event.button === 2 ? 'right' : 'left', clickCount: event.detail });
    input.current?.focus({ preventScroll: true });
  };

  return <div ref={surface} className={props.className} style={{ display: props.visible ? 'flex' : 'none', overflow: 'auto', alignItems: 'flex-start', justifyContent: 'center', background: '#fff' }}>
    <canvas ref={canvas} tabIndex={0} aria-label="网页画面，点击后可以输入文字" role="application"
      style={{ display: 'block', width: '100%', height: 'auto', outline: 'none', flexShrink: 0 }}
      onClick={pointer}
      onContextMenu={event => { event.preventDefault(); pointer(event); }}
      onWheel={event => {
        event.preventDefault();
        wheel.current.x = Math.max(-5000, Math.min(5000, wheel.current.x + event.deltaX));
        wheel.current.y = Math.max(-5000, Math.min(5000, wheel.current.y + event.deltaY));
        if (!wheel.current.timer) wheel.current.timer = setTimeout(() => {
          request({ action: 'scroll', deltaX: wheel.current.x, deltaY: wheel.current.y });
          wheel.current.x = 0; wheel.current.y = 0; wheel.current.timer = null;
        }, 100);
      }}
      onFocus={() => input.current?.focus({ preventScroll: true })}
    />
    <textarea ref={input} aria-label="网页文字输入" autoComplete="off" autoCapitalize="off" spellCheck={false}
      style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        const key = event.key;
        if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') {
          event.preventDefault(); request({ action: 'key', key: 'Control+A' });
        } else if (['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) {
          event.preventDefault(); request({ action: 'key', key });
        }
      }}
      onInput={event => {
        if (composing.current) return;
        const text = event.currentTarget.value;
        if (text) { request({ action: 'text', text }); event.currentTarget.value = ''; }
      }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => {
        composing.current = false;
        queueMicrotask(() => {
          if (input.current?.value) { request({ action: 'text', text: input.current.value }); input.current.value = ''; }
        });
      }}
    />
    {error ? <p role="alert" className="absolute inset-x-3 bottom-3 rounded-md bg-background/95 p-3 text-sm text-foreground shadow">{error}</p> : null}
  </div>;
}
