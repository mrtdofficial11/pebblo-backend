import { domainToASCII } from "node:url";

/** Names people may not take: our own hosts, and words that invite phishing. */
const RESERVED = new Set(
  "www app api admin administrator root mail email smtp imap pop ftp cname sites site preview previews status docs blog help support dashboard pebblo login logout signin signup auth oauth account accounts billing pay payment payments checkout static cdn assets img images files media dev staging test internal security secure verify official team".split(" "),
);

/** Why a subdomain cannot be used, or null if it can. */
export function subdomainProblem(name: string): string | null {
  if (name.length < 3) return "Use at least 3 characters.";
  if (name.length > 40) return "Use 40 characters or fewer.";
  if (!/^[a-z0-9-]+$/.test(name)) return "Use lower-case letters, numbers and hyphens only.";
  if (name.startsWith("-") || name.endsWith("-")) return "It cannot start or end with a hyphen.";
  if (name.includes("--")) return "It cannot contain two hyphens in a row.";
  if (RESERVED.has(name)) return "That name is reserved.";
  return null;
}

/** Lower-case ASCII form of a domain someone typed ("https://WWW.Café.in/" → "www.xn--caf-dma.in"), or null if it is not one. */
export function normalizeDomain(input: string): string | null {
  let d = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  if (d.includes(":") || d.includes("@")) return null;
  d = domainToASCII(d);
  if (!d || d.length > 253) return null;
  const labels = d.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  if (/^\d+$/.test(labels.at(-1)!)) return null; // an IP address
  return d;
}

/** "www" for www.yoursalon.in, "@" for yoursalon.in. A guess: zones like .co.in make the apex three labels. */
export function recordName(domain: string) {
  const labels = domain.split(".");
  const twoPartSuffix = /^(co|com|net|org|gov|ac|edu)$/.test(labels.at(-2)!) && labels.at(-1)!.length === 2;
  const apexLabels = twoPartSuffix ? 3 : 2;
  return labels.length <= apexLabels ? "@" : labels.slice(0, labels.length - apexLabels).join(".");
}
