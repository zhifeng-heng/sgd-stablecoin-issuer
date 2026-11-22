import type { DemoEvent } from "../../shared/types";

export type StreamStatus = "live" | "offline" | "unauthorized";

/**
 * Browsers allow six HTTP/1.1 connections per host across every tab. A stream left open by a page in the
 * back/forward cache, or by a tab nobody is looking at, holds one of them; enough of those and every API call
 * queues forever. So a stream closes when its page is hidden (after a short grace) or left, and reopens when
 * it is shown again; the caller refetches on the "live" that follows, so nothing is missed.
 */
function withLifecycle(open: () => () => void): () => void {
  let close: (() => void) | null = open();
  let hideTimer: number | undefined;
  const stop = () => {
    close?.();
    close = null;
  };
  const start = () => {
    if (!close) close = open();
  };
  const onVisibility = () => {
    window.clearTimeout(hideTimer);
    if (document.visibilityState === "hidden") hideTimer = window.setTimeout(stop, 5000);
    else start();
  };
  const onPageHide = () => {
    window.clearTimeout(hideTimer);
    stop();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted && document.visibilityState !== "hidden") start();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    window.clearTimeout(hideTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    stop();
  };
}

/**
 * EventSource for streams whose access travels in the URL (staff `?access_token=`, tracker `?t=`).
 * The browser reconnects by itself and resends Last-Event-ID.
 */
export function openEventSource(
  url: string,
  onEvent: (event: DemoEvent) => void,
  onStatus: (status: StreamStatus) => void,
): () => void {
  return withLifecycle(() => rawEventSource(url, onEvent, onStatus));
}

function rawEventSource(
  url: string,
  onEvent: (event: DemoEvent) => void,
  onStatus: (status: StreamStatus) => void,
): () => void {
  let source: EventSource | null = null;
  let retry: number | undefined;
  let stopped = false;
  let delay = 2000;

  const connect = () => {
    source = new EventSource(url);
    source.onopen = () => {
      delay = 2000;
      onStatus("live");
    };
    source.onerror = () => {
      onStatus("offline");
      // The browser retries a dropped connection by itself, but gives up for good after an error
      // response (a restart mid-request, a proxy 502). Then open a fresh one, with backoff.
      if (source?.readyState === EventSource.CLOSED && !stopped) {
        source.close();
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
      }
    };
    source.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as DemoEvent);
      } catch {
        /* a malformed frame; the next refetch corrects the view */
      }
    };
  };
  connect();

  return () => {
    stopped = true;
    window.clearTimeout(retry);
    source?.close();
  };
}

/**
 * The same wire format read with fetch, for streams that need an Authorization header
 * (the partner stream: `Authorization: Bearer <api key>`). Reconnects with backoff and Last-Event-ID.
 */
export function openHeaderStream(
  url: string,
  headers: Record<string, string>,
  onEvent: (event: DemoEvent) => void,
  onStatus: (status: StreamStatus) => void,
): () => void {
  return withLifecycle(() => rawHeaderStream(url, headers, onEvent, onStatus));
}

function rawHeaderStream(
  url: string,
  headers: Record<string, string>,
  onEvent: (event: DemoEvent) => void,
  onStatus: (status: StreamStatus) => void,
): () => void {
  const abort = new AbortController();
  let lastId: string | null = null;
  let delay = 1000;
  let stopped = false;
  let retry: number | undefined;

  const dispatch = (block: string) => {
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data += (data ? "\n" : "") + value;
      else if (field === "id") lastId = value;
    }
    if (!data) return;
    try {
      onEvent(JSON.parse(data) as DemoEvent);
    } catch {
      /* ignore */
    }
  };

  const connect = async () => {
    try {
      const res = await fetch(url, {
        headers: { accept: "text/event-stream", ...headers, ...(lastId ? { "last-event-id": lastId } : {}) },
        signal: abort.signal,
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) {
        onStatus("unauthorized");
        stopped = true;
        return;
      }
      if (!res.ok || !res.body) throw new Error(String(res.status));
      onStatus("live");
      delay = 1000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          dispatch(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
        }
      }
      throw new Error("stream ended");
    } catch {
      if (stopped || abort.signal.aborted) return;
      onStatus("offline");
      retry = window.setTimeout(() => void connect(), delay);
      delay = Math.min(delay * 2, 15_000);
    }
  };
  void connect();

  return () => {
    stopped = true;
    window.clearTimeout(retry);
    abort.abort();
  };
}
