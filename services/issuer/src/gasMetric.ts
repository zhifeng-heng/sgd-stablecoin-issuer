/**
 * Optional gas metric for hosted monitoring. When GAS_METRIC_INTERVAL_SECONDS is set (above 0),
 * the issuer writes one JSON line per signing key to stdout at that interval:
 *
 *   {"metric":"signing_key_balance_eth","role":"minter","address":"0x...","value":0.0123}
 *
 * A CloudWatch Logs metric filter turns these lines into a metric with an alarm (see
 * infra/terraform/modules/monitoring and DEPLOY-AWS.md). No AWS SDK and no permissions: it is
 * only a log line. Off by default, so nothing changes unless the variable is set.
 */
import { formatEther } from "viem";
import type { Chain } from "./chain.ts";
import { errorMessage } from "./errors.ts";

export function startGasMetric(chain: Chain, intervalMs: number, warn: (message: string) => void): () => void {
  if (intervalMs <= 0) return () => {};
  const report = async () => {
    try {
      for (const key of await chain.keyHealth()) {
        const value = Number(formatEther(BigInt(key.balanceWei)));
        console.log(JSON.stringify({ metric: "signing_key_balance_eth", role: key.role, address: key.address, value }));
      }
    } catch (error) {
      warn(`gas metric: could not read the key balances (${errorMessage(error)})`);
    }
  };
  void report();
  const timer = setInterval(() => void report(), intervalMs);
  return () => clearInterval(timer);
}
