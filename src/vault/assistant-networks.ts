/** Contract 34. An independent restriction on service traffic, never identity.
 * Only the private TLS terminator may supply the direct socket peer address. */
import { isIPv4 } from "node:net";
import type { Client } from "./assistant-store.ts";

interface Range { start: number; end: number; name: Client }
const invalid = () => new Error("Invalid or overlapping connector network ranges.");
const numeric = (ip: string) => ip.split(".").reduce((n,part)=>n*256+Number(part),0);

/** Deliberately IPv4-only until the providers publish connector IPv6 ranges.
 * Reject noncanonical names, overlapping subnets and wide catch-all ranges. */
export function providerLookup(policy: unknown): (peer: string) => Client | undefined {
  if (!policy || typeof policy !== "object" || Object.keys(policy).length !== 2) throw invalid();
  const ranges: Range[] = [];
  for (const name of ["claude","grok"] as const) {
    const entries = (policy as Record<string,unknown>)[name];
    if (!Array.isArray(entries) || !entries.length || entries.length > 1024) throw invalid();
    for (const cidr of entries) {
      if (typeof cidr !== "string" || !/\/(?:2[1-9]|3[0-2])$/.test(cidr)) throw invalid();
      const [ip,bits,extra] = cidr.split("/");
      if (!isIPv4(ip) || extra !== undefined) throw invalid();
      const start = numeric(ip), count = 2**(32-Number(bits));
      if (start%count || /^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
        || start >= numeric("224.0.0.0")) throw invalid();
      ranges.push({start,end:start+count-1,name});
    }
  }
  ranges.sort((a,b)=>a.start-b.start);
  for (let i=1;i<ranges.length;i++) if (ranges[i-1].end>=ranges[i].start) throw invalid();
  return (peer: string) => {
    if (typeof peer !== "string" || !isIPv4(peer)) return;
    const n = numeric(peer);
    return ranges.find(r=>n>=r.start && n<=r.end)?.name;
  };
}
