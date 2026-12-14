import { promises as dns } from "node:dns";

/** The DNS lookups domain checks need. Tests pass a fake. */
export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
}

/** Uses public resolvers, not the machine's, so a stale local cache cannot hide a record people just added. */
export function publicResolver(): DnsResolver {
  const r = new dns.Resolver({ timeout: 4000, tries: 2 });
  r.setServers(["1.1.1.1", "8.8.8.8"]);
  return r;
}

/** Records that do not exist come back empty instead of throwing. */
export async function lookup<T>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENODATA" || code === "ENOTFOUND" || code === "ENOTIMP" || code === "ESERVFAIL" || code === "EREFUSED") return [];
    throw e;
  }
}
