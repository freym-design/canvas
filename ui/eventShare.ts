// One /events stream per project per browser. Each canvas tab kept its own SSE stream, a long HTTP/1.1 request to
// <slug>.localhost, and Chrome opens at most 6 connections to one host: the 7th tab, and every
// POST of the open tabs, waited behind them. Now the tabs of a project share one stream:
// - every tab queues for the Web Lock `name`; the tab that holds it (the leader) opens the stream
//   and passes each raw event on a BroadcastChannel of the same name;
// - the lock goes to the next tab when the leader closes or unsubscribes (never a timer: hidden
//   tabs throttle timers); that tab opens its own stream, and the server sends the full state again;
// - every tab keeps the last payload of each STATE event and the status, and the leader replays
//   them to a tab that says "hello" (only to that tab); one-shot events (`file`, `live`) are
//   never kept or replayed.
// Each tab still decides what an event means for it (subscribe() in ui/api.ts). No imports and no
// `window` here: test/events-share.test.mjs runs three tabs in Node with a fake stream.

/** Events that carry a whole state: the last one is all a new tab needs. */
export const STATE_EVENTS = ["board", "comments", "snaps", "stale", "missing", "progress", "agents", "watch"] as const;
/** Events that happen once (a file changed, a cursor moved): passed on, never replayed. */
export const ONE_SHOT_EVENTS = ["file"] as const;
export const EVENT_TYPES: readonly string[] = [...STATE_EVENTS, ...ONE_SHOT_EVENTS];
const STATE = new Set<string>(STATE_EVENTS);

/** What a tab gets: the event's name and its data as the server wrote it (JSON text). */
export type RawEvent = { type: string; data: string };
/** The part of EventSource used here. */
export type Source = {
  addEventListener(type: string, fn: (e: { data: string }) => void): void;
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
  /** 2 = closed for good (an answer other than 200): EventSource does not try again. */
  readonly readyState: number;
  close(): void;
};
type Locks = {
  request(name: string, options: { signal?: AbortSignal }, fn: (lock: unknown) => Promise<void> | void): Promise<unknown>;
};
type Channel = {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage(m: unknown): void;
  close(): void;
};
export type ShareDeps = {
  /** navigator.locks; none = one stream per tab (today's way). */
  locks?: Locks | null;
  /** BroadcastChannel; none = one stream per tab. */
  Channel?: (new (name: string) => Channel) | null;
  open: () => Source;
};
export type Handlers = { event: (e: RawEvent) => void; status: (live: boolean) => void };

/** On the channel: an event, the leader's status, or a new tab's "hello". `to`: only that tab. */
type Msg = { k: "ev"; type: string; data: string; to?: string } | { k: "status"; live: boolean; to?: string } | { k: "hello"; from: string };

/** Opens the event stream for `name` (shared when the browser can); returns the unsubscribe. */
export function shareEvents(name: string, deps: ShareDeps, on: Handlers): () => void {
  const { locks, Channel, open } = deps;
  if (!locks || !Channel) return ownStream(open, on);

  const me = Math.random().toString(36).slice(2, 10);
  const cache = new Map<string, string>();
  let status: boolean | null = null;
  let leading = false;
  let closed = false;
  let release: (() => void) | null = null;
  const ctrl = new AbortController();
  const ch = new Channel(name);
  const post = (m: Msg) => {
    try {
      ch.postMessage(m);
    } catch {
      /* the channel is closed: this tab is leaving */
    }
  };
  const keep = (e: RawEvent) => {
    if (STATE.has(e.type)) cache.set(e.type, e.data);
  };

  ch.onmessage = (e) => {
    const m = e.data as Msg | null;
    if (!m || typeof m !== "object") return;
    if (m.k === "hello") {
      if (!leading || typeof m.from !== "string") return;
      if (status !== null) post({ k: "status", live: status, to: m.from });
      for (const [type, data] of cache) post({ k: "ev", type, data, to: m.from });
      return;
    }
    // A tab that leads has its own stream: a late message of the old leader is old news.
    if (leading || (m.to !== undefined && m.to !== me)) return;
    if (m.k === "status") {
      status = m.live === true;
      on.status(status);
    } else if (m.k === "ev" && typeof m.type === "string" && typeof m.data === "string") {
      keep(m);
      on.event({ type: m.type, data: m.data });
    }
  };

  locks
    .request(name, { signal: ctrl.signal }, () => {
      if (closed) return;
      leading = true;
      const set = (live: boolean) => {
        status = live;
        post({ k: "status", live });
        on.status(live);
      };
      let es: Source | null = null;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let wait = 1000;
      const start = () => {
        if (closed) return;
        const s = open();
        es = s;
        for (const type of EVENT_TYPES) {
          s.addEventListener(type, (e) => {
            const ev = { type, data: e.data };
            keep(ev);
            post({ k: "ev", ...ev });
            on.event(ev);
          });
        }
        s.onopen = () => {
          wait = 1000;
          set(true);
        };
        s.onerror = () => {
          set(false);
          // Closed for good: with one stream for all tabs, the leader opens it again (a dead stream
          // here would leave every tab of the project, also new ones, without events).
          if (s.readyState !== 2 || closed) return;
          retry = setTimeout(start, wait);
          wait = Math.min(30_000, wait * 2);
        };
      };
      start();
      // Held until this tab unsubscribes (or closes: the browser lets go of the lock then).
      return new Promise<void>((resolve) => {
        release = () => {
          clearTimeout(retry);
          es?.close();
          resolve();
        };
      });
    })
    .catch(() => {
      /* AbortError: unsubscribed while it waited for the lock */
    });

  // A leader that is already there sends this tab the state it holds.
  post({ k: "hello", from: me });

  return () => {
    closed = true;
    ctrl.abort();
    release?.();
    ch.close();
  };
}

function ownStream(open: () => Source, on: Handlers): () => void {
  let es: Source | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let wait = 1000;
  const start = () => {
    if (closed) return;
    clearTimeout(retry);
    retry = undefined;
    const s = open();
    es = s;
    for (const type of EVENT_TYPES) s.addEventListener(type, (e) => on.event({ type, data: e.data }));
    s.onopen = () => {
      wait = 1000;
      on.status(true);
    };
    s.onerror = () => {
      on.status(false);
      if (s.readyState !== 2 || closed) return;
      s.close();
      retry = setTimeout(start, wait);
      wait = Math.min(30_000, wait * 2);
    };
  };
  const onVisible = () => {
    if (closed || typeof document === "undefined" || document.hidden) return;
    if (es && es.readyState === 2) {
      wait = 1000;
      start();
    }
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisible);
  }
  start();
  return () => {
    closed = true;
    clearTimeout(retry);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisible);
    }
    es?.close();
  };
}
