/** A small line diff (LCS) in unified style, for showing a fix. Falls back to a whole-file replace for huge files. */
export function unifiedDiff(path: string, before: string, after: string, context = 3): string {
  const a = before ? before.split("\n") : [];
  const b = after.split("\n");
  const header = `--- ${before ? `a/${path}` : "/dev/null"}\n+++ b/${path}\n`;
  if (a.length * b.length > 4_000_000) return header + a.map((l) => `-${l}`).join("\n") + "\n" + b.map((l) => `+${l}`).join("\n") + "\n";

  // LCS table, then walk it into a list of kept/removed/added lines.
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: { t: " " | "-" | "+"; l: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) (ops.push({ t: " ", l: a[i]! }), i++, j++);
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) ops.push({ t: "-", l: a[i++]! });
    else ops.push({ t: "+", l: b[j++]! });
  }
  while (i < n) ops.push({ t: "-", l: a[i++]! });
  while (j < m) ops.push({ t: "+", l: b[j++]! });

  // Keep `context` unchanged lines around each change.
  const keep = ops.map(() => false);
  ops.forEach((o, k) => {
    if (o.t !== " ") for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) keep[x] = true;
  });
  let out = header;
  let gap = false;
  ops.forEach((o, k) => {
    if (keep[k]) {
      out += `${o.t}${o.l}\n`;
      gap = false;
    } else if (!gap) {
      out += "@@\n";
      gap = true;
    }
  });
  return out;
}
