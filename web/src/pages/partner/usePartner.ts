import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Redemption } from "../../../../shared/types";
import type { ApiRequestRecord, MintView, Partner, WebhookDelivery, WebhookEndpoint } from "../../../../shared/api-v1";
import { ApiFailure, errorText, partnerApi, type ChainBalance, type PartnerApi } from "../../api";
import { openHeaderStream } from "../../sse";
import type { Link } from "../../useDemo";

type Section = "balances" | "mints" | "redemptions" | "endpoints" | "deliveries" | "requests";

export interface PartnerData {
  partner: Partner;
  balances: ChainBalance[];
  mints: MintView[];
  redemptions: Redemption[];
  endpoints: WebhookEndpoint[];
  deliveries: WebhookDelivery[];
  requests: ApiRequestRecord[];
  /** A section that could not be loaded says so, instead of looking empty. */
  errors: Partial<Record<Section, string>>;
}

export interface PartnerLoad {
  api: PartnerApi;
  data: PartnerData | null;
  problem: "unauthorized" | "offline" | null;
  link: Link;
  reload: () => void;
}

/** Everything the portal shows, read with the partner's own API key, refreshed on every event of theirs. */
export function usePartner(apiKey: string): PartnerLoad {
  const api = useMemo(() => partnerApi(apiKey), [apiKey]);
  const [data, setData] = useState<PartnerData | null>(null);
  const [problem, setProblem] = useState<PartnerLoad["problem"]>(null);
  const [link, setLink] = useState<Link>("connecting");
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);

  const load = useCallback(async () => {
    let partner: Partner;
    try {
      partner = (await api.partner()).partner;
    } catch (e) {
      if (!alive.current) return;
      setProblem(e instanceof ApiFailure && (e.status === 401 || e.status === 403) ? "unauthorized" : "offline");
      return;
    }
    const [balances, mints, redemptions, endpoints, deliveries, requests] = await Promise.allSettled([
      api.balances(),
      api.mints(),
      api.redemptions(),
      api.endpoints(),
      api.deliveries(),
      api.requests(),
    ]);
    if (!alive.current) return;
    setProblem(null);
    setData((prev) => {
      const errors: PartnerData["errors"] = {};
      const pick = <T, K extends string>(r: PromiseSettledResult<Record<K, T[]>>, key: K, section: Section, fallback: T[]): T[] => {
        if (r.status === "fulfilled") return r.value[key];
        errors[section] = errorText(r.reason);
        return fallback;
      };
      return {
        partner,
        balances: pick(balances, "wallets", "balances", prev?.balances ?? []),
        mints: pick(mints, "mints", "mints", prev?.mints ?? []),
        redemptions: pick(redemptions, "redemptions", "redemptions", prev?.redemptions ?? []),
        endpoints: pick(endpoints, "endpoints", "endpoints", prev?.endpoints ?? []),
        deliveries: pick(deliveries, "deliveries", "deliveries", prev?.deliveries ?? []),
        requests: pick(requests, "requests", "requests", prev?.requests ?? []),
        errors,
      };
    });
  }, [api]);

  // Coalesce bursts: while a reload is pending, later events join it instead of postponing it.
  const reload = useCallback(() => {
    if (timer.current !== undefined) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      void load();
    }, 150);
  }, [load]);

  useEffect(() => {
    alive.current = true;
    setData(null);
    setProblem(null);
    void load();
    const close = openHeaderStream(api.streamUrl, api.streamHeaders, reload, (status) => {
      if (status === "unauthorized") setProblem("unauthorized");
      setLink(status === "live" ? "live" : "offline");
      if (status === "live") reload();
    });
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
      timer.current = undefined;
      close();
    };
  }, [api, load, reload]);

  return { api, data, problem, link, reload };
}
