// The one decision whether a peer is a trusted proxy (cfg.trustedProxies): Fastify uses it for the
// client address, the /play proxy for passing on forwarded headers.
import { BlockList, isIPv4 } from "node:net";

const MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

// Entries are IP addresses or CIDR ranges, as config validated them.
export function trustOf(entries: string[]): (address: string | undefined) => boolean {
  const list = new BlockList();
  for (const entry of entries) {
    const [addr, bits] = entry.split("/") as [string, string | undefined];
    const type = isIPv4(addr) ? "ipv4" : "ipv6";
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
  }
  return (address) => {
    if (!address || entries.length === 0) return false;
    try {
      // A dual-stack socket reports an IPv4 peer as ::ffff:a.b.c.d.
      const v4 = MAPPED.exec(address)?.[1];
      if (v4 !== undefined && list.check(v4, "ipv4")) return true;
      return list.check(address, isIPv4(address) ? "ipv4" : "ipv6");
    } catch {
      return false;
    }
  };
}
