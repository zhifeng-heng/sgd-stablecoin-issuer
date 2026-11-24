import { useEffect, useRef, useState } from "react";
import type { FlowView, PublicConfig } from "../../shared/api-v1";
import { ApiFailure, publicApi } from "./api";
import { openEventSource } from "./sse";
import type { Link } from "./useDemo";

export type FlowProblem = "missing_token" | "not_found" | "forbidden" | "offline" | null;

export interface FlowLoad {
  view: FlowView | null;
  problem: FlowProblem;
  link: Link;
  /** Bumped on every event that touched this flow, so views can mark what just changed. */
  pulse: number;
}

/**
 * The tracker's data. FlowView is the single source of truth: it is fetched once, then refetched
 * (debounced) on every event the flow's stream delivers, and on every reconnect.
 */
export function useFlow(id: string, t: string | null): FlowLoad {
  const [view, setView] = useState<FlowView | null>(null);
  const [problem, setProblem] = useState<FlowProblem>(t ? null : "missing_token");
  const [link, setLink] = useState<Link>("connecting");
  const [pulse, setPulse] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!t) {
      // No flow to follow any more (the partner started over): the last one's view goes with it.
      setView(null);
      setProblem("missing_token");
      return;
    }
    let cancelled = false;
    let closeStream: (() => void) | undefined;
    let retry: number | undefined;
    setView(null);
    setProblem(null);
    setLink("connecting");

    const fetchView = async () => {
      const next = await publicApi.flow(id, t);
      if (!cancelled) {
        setView(next);
        setProblem(null);
      }
      return next;
    };

    // Coalesce bursts: while a refetch is pending, later events join it instead of postponing it.
    const schedule = () => {
      if (timer.current !== undefined) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        fetchView().catch(() => !cancelled && setLink("offline"));
      }, 120);
    };

    const boot = async () => {
      try {
        await fetchView();
        if (cancelled) return;
        setLink("live");
        closeStream = openEventSource(
          publicApi.flowStreamUrl(id, t),
          () => {
            setPulse((p) => p + 1);
            schedule();
          },
          (status) => {
            setLink(status === "live" ? "live" : "offline");
            if (status === "live") schedule();
          },
        );
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiFailure && e.status === 404) return setProblem("not_found");
        if (e instanceof ApiFailure && (e.status === 401 || e.status === 403)) return setProblem("forbidden");
        setProblem("offline");
        setLink("offline");
        retry = window.setTimeout(boot, 2500);
      }
    };
    void boot();

    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      window.clearTimeout(timer.current);
      timer.current = undefined;
      closeStream?.();
    };
  }, [id, t]);

  return { view, problem, link, pulse };
}

let configCache: PublicConfig | null = null;
let configInflight: Promise<PublicConfig> | null = null;
const loadConfig = () => {
  if (configCache) return Promise.resolve(configCache);
  configInflight ??= publicApi
    .config()
    .then((c) => (configCache = c))
    .finally(() => {
      configInflight = null;
    });
  return configInflight;
};

/** GET /v1/config, public, fetched once per page load. Null until it loads, and while it cannot be reached. */
export function usePublicConfig(): { config: PublicConfig | null; failed: boolean } {
  const [config, setConfig] = useState<PublicConfig | null>(configCache);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (configCache) return;
    let cancelled = false;
    let retry: number | undefined;
    const load = () =>
      loadConfig()
        .then((c) => {
          if (cancelled) return;
          setConfig(c);
          setFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          setFailed(true);
          retry = window.setTimeout(load, 4000);
        });
    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, []);
  return { config, failed };
}

/** A clock that ticks only while something on screen is counting. */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [active, everyMs]);
  return now;
}
