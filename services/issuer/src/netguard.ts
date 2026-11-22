/**
 * SSRF guard for partner webhooks. A partner chooses the URL we POST to, so without a guard it could
 * point us at the database, the cloud metadata service or anything else on our private network.
 *
 * Every address a hostname resolves to must be public. The check runs when an endpoint is registered
 * and again on every delivery, inside the connection's own DNS lookup, so a hostname that later
 * re-resolves to a private address (DNS rebinding) is refused at connect time.
 * ALLOW_PRIVATE_WEBHOOKS=1 turns the guard off (local demo and e2e, whose receivers are on localhost).
 */
import dns from "node:dns";
import net from "node:net";

const blocked = new net.BlockList();
// IPv4
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes broadcast
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
// IPv6
for (const [network, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b::", 96], // NAT64 (can reach IPv4 private space)
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) {
    // IPv4-mapped (::ffff:10.0.0.1) and IPv4-compatible forms are judged by their IPv4 part.
    const mapped = /^::(ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[2], "ipv4");
    return blocked.check(address, "ipv6");
  }
  return true; // not an IP address at all: refuse
}

export class UnsafeTargetError extends Error {}

/** Resolves `hostname` and refuses it if any of its addresses is private (unless allowed). */
export async function assertPublicHost(hostname: string, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  const host = hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.promises.lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new UnsafeTargetError(`${hostname} does not resolve.`);
  const bad = addresses.find((a) => isPrivateAddress(a.address));
  if (bad) throw new UnsafeTargetError(`${hostname} resolves to ${bad.address}, a private, loopback or link-local address.`);
}

/** A `lookup` for http(s).request that refuses private addresses at connect time. */
export function guardedLookup(allowPrivate: boolean): net.LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
      if (error) return (callback as (e: Error | null, a: unknown, f?: number) => void)(error, [], undefined);
      const list = addresses as dns.LookupAddress[];
      const bad = allowPrivate ? undefined : list.find((a) => isPrivateAddress(a.address));
      if (bad || list.length === 0) {
        const refusal = new UnsafeTargetError(`${hostname} resolves to ${bad?.address ?? "nothing"}, which webhooks may not reach.`);
        return (callback as (e: Error | null, a: unknown, f?: number) => void)(refusal, [], undefined);
      }
      if ((options as { all?: boolean }).all) return (callback as (e: null, a: dns.LookupAddress[]) => void)(null, list);
      return (callback as (e: null, a: string, f: number) => void)(null, list[0].address, list[0].family);
    });
  };
}
