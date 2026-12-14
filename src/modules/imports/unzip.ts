import { unzipSync } from "fflate";
import { badRequest } from "../../lib/errors.ts";

export type CodeFile = { path: string; content: string };
export type Unzipped = { files: CodeFile[]; skipped: { folders: Set<string>; binary: number; large: number } };

const MAX_FILE = 512 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_FILES = 2500;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", ".svelte-kit", ".output", "coverage", ".vercel", ".turbo", "vendor", "__pycache__", ".venv", "venv", "Pods", ".expo"]);
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|mp[34]|mov|webm|wav|ogg|flac|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|rar|7z|jar|exe|dll|so|dylib|wasm|bin|class|pyc|db|sqlite3?|keystore|jks|p12|apk|ipa|aab)$/i;
const LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Podfile\.lock|poetry\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock)$/;

const LANG: Record<string, string> = { ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", html: "html", css: "css", json: "json", md: "markdown", sql: "sql", toml: "toml", yml: "yaml", yaml: "yaml", py: "python", vue: "html", svelte: "html" };
export const languageOf = (p: string) => LANG[p.split(".").pop()?.toLowerCase() ?? ""] ?? "plaintext";

/**
 * Reads the code out of a zip: text files only, without dependencies or build output, within size
 * limits. Sizes are checked before anything is decompressed, so a zip bomb is skipped, not expanded.
 */
export function readZip(data: Uint8Array): Unzipped {
  const skipped = { folders: new Set<string>(), binary: 0, large: 0 };
  let budget = MAX_TOTAL;
  let count = 0;
  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(data, {
      filter(f) {
        if (f.name.endsWith("/")) return false;
        const parts = f.name.split("/");
        const dir = parts.slice(0, -1).find((p) => SKIP_DIRS.has(p));
        if (dir) return (skipped.folders.add(dir), false);
        if (parts.some((p) => p === ".." || p === "") || f.name.startsWith("/") || f.name.includes("\\")) return false;
        if (BINARY.test(f.name)) return (skipped.binary++, false);
        if (LOCKFILES.test(f.name)) return true; // kept as a marker only (see below)
        if (f.originalSize > MAX_FILE || f.originalSize > budget || count >= MAX_FILES) return (skipped.large++, false);
        budget -= f.originalSize;
        count++;
        return true;
      },
    });
  } catch {
    throw badRequest("This file is not a valid zip.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let files: CodeFile[] = [];
  for (const [name, bytes] of Object.entries(raw)) {
    if (LOCKFILES.test(name)) {
      files.push({ path: name, content: "(lock file: contents not stored)" });
      continue;
    }
    if (bytes.includes(0)) {
      skipped.binary++;
      continue;
    }
    try {
      files.push({ path: name, content: decoder.decode(bytes) });
    } catch {
      skipped.binary++;
    }
  }

  // Zips usually wrap everything in one folder (GitHub: owner-repo-sha/). Drop it.
  const first = new Set(files.map((f) => f.path.split("/")[0]));
  if (first.size === 1 && files.every((f) => f.path.includes("/"))) {
    const prefix = `${[...first][0]}/`;
    files = files.map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, skipped };
}
