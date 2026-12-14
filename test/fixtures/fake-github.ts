import { strToU8, zipSync } from "fflate";

export type FakeRepo = { fullName: string; private: boolean; branch: string; sha: string; files: Record<string, string> };
type Call = { method: string; path: string; auth?: string; body?: any };

/** Builds a zip the way GitHub does: everything inside one "owner-repo-sha/" folder. */
export function zipOf(files: Record<string, string | Uint8Array>, folder = "") {
  return zipSync(Object.fromEntries(Object.entries(files).map(([p, c]) => [`${folder}${p}`, typeof c === "string" ? strToU8(c) : c])));
}

/** Stands in for github.com and api.github.com (and gitlab.com for public projects). */
export function fakeGitHub(repos: FakeRepo[]) {
  const calls: Call[] = [];
  let pr = 11;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const auth = (init.headers as Record<string, string> | undefined)?.authorization;
    // Like GitHub: anything but its JSON media type gets 415.
    if (url.host === "api.github.com" && (init.headers as Record<string, string> | undefined)?.accept !== "application/vnd.github+json") return new Response(null, { status: 415 });
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = decodeURIComponent(url.pathname);
    calls.push({ method, path: `${url.host}${path}`, ...(auth ? { auth } : {}), ...(body ? { body } : {}) });
    const authed = auth === "Bearer gho_test";

    if (url.host === "github.com" && path === "/login/oauth/access_token") {
      return body?.code === "good" ? json({ access_token: "gho_test", scope: "repo,read:user", token_type: "bearer" }) : json({ error: "bad_verification_code" });
    }
    if (url.host === "gitlab.com") {
      if (path === "/api/v4/projects/team/shop") return json({ path_with_namespace: "team/shop", default_branch: "main", visibility: "public" });
      if (path === "/api/v4/projects/team/shop/repository/archive.zip") return new Response(zipOf({ "index.html": "<html><head><title>Shop</title></head></html>" }, "shop-main-abc/"));
      return json({ message: "404" }, 404);
    }
    if (path === "/user") return authed ? json({ login: "asha-dev", id: 7 }) : json({}, 401);
    if (path === "/user/repos") return json(repos.map((r) => ({ full_name: r.fullName, pushed_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", private: r.private })));
    if (path.startsWith("/applications/")) return new Response(null, { status: 204 });

    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = repos.find((r) => r.fullName === m?.[1]);
    if (!m || !repo || (repo.private && !authed)) return json({ message: "Not Found" }, 404);
    const rest = m[2] ?? "";
    if (rest === "") return json({ full_name: repo.fullName, default_branch: repo.branch, private: repo.private });
    if (rest === `/git/ref/heads/${repo.branch}`) return json({ object: { sha: repo.sha } });
    if (rest === `/zipball/${repo.sha}`) return new Response(zipOf(repo.files, `${repo.fullName.replace("/", "-")}-${repo.sha.slice(0, 7)}/`));
    if (rest.startsWith("/contents/") && method === "GET") {
      const file = repo.files[rest.slice("/contents/".length)];
      return file === undefined ? json({ message: "Not Found" }, 404) : json({ type: "file", sha: `blob-${file.length}`, encoding: "base64", content: Buffer.from(file).toString("base64") });
    }
    if (!authed) return json({}, 401);
    if (rest === "/git/refs" && method === "POST") return json({ ref: body.ref }, 201);
    if (rest.startsWith("/contents/") && method === "PUT") return json({ content: {} });
    if (rest === "/pulls" && method === "POST") return json({ number: ++pr, html_url: `https://github.com/${repo.fullName}/pull/${pr}` }, 201);
    return json({ message: "Not Found" }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}
