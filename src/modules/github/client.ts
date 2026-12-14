import { AppError } from "../../lib/errors.ts";

export type RepoOption = { fullName: string; updatedAt: string; private: boolean };
export type RepoInfo = { fullName: string; defaultBranch: string; private: boolean };

export interface GitHubConfig {
  fetch: typeof fetch;
  apiUrl: string;
  webUrl: string;
  clientId?: string;
  clientSecret?: string;
}

/** A GitHub call failed in a way the user can act on. */
export class GitHubError extends AppError {}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * The small part of the GitHub REST API Pebblo uses: OAuth, the repo list, downloading code and
 * opening a pull request. `fetch` is injected so tests can stand in for GitHub.
 */
export function gitHubClient(cfg: GitHubConfig) {
  async function call<T>(path: string, token: string | undefined, init: RequestInit = {}, raw = false): Promise<T> {
    let res: Response;
    try {
      res = await cfg.fetch(`${cfg.apiUrl}${path}`, {
        ...init,
        headers: {
          // The zipball endpoint also takes this and redirects to the archive (it answers 415 to octet-stream).
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "Pebblo",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
        signal: init.signal ?? AbortSignal.timeout(60_000),
      });
    } catch {
      throw new GitHubError(502, "github_unavailable", "GitHub did not respond. Try again in a minute.");
    }
    if (res.status === 401) throw new GitHubError(409, "github_reconnect", "GitHub access has expired or was revoked. Connect GitHub again.");
    if (res.status === 403 || res.status === 429) {
      const limited = res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429;
      throw new GitHubError(429, "github_limited", limited ? "GitHub's rate limit was reached. Connect GitHub or try again later." : "GitHub refused access to this repository.");
    }
    if (res.status === 404) throw new GitHubError(404, "not_found", token ? "Repository not found, or your GitHub account cannot see it." : "Repository not found. If it is private, connect GitHub first.");
    if (res.status === 409 || res.status === 422) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new GitHubError(409, "github_conflict", `GitHub refused the change: ${body.message ?? "conflict"}.`);
    }
    if (!res.ok) throw new GitHubError(502, "github_unavailable", `GitHub answered with an error (${res.status}).`);
    if (raw) return new Uint8Array(await res.arrayBuffer()) as T;
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  return {
    configured: !!(cfg.clientId && cfg.clientSecret),

    authorizeUrl(state: string, redirectUri: string) {
      const q = new URLSearchParams({ client_id: cfg.clientId!, redirect_uri: redirectUri, scope: "repo read:user", state, allow_signup: "true" });
      return `${cfg.webUrl}/login/oauth/authorize?${q}`;
    },

    async exchangeCode(code: string, redirectUri: string): Promise<{ token: string; scopes: string[] }> {
      const res = await cfg.fetch(`${cfg.webUrl}/login/oauth/access_token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Pebblo" },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: redirectUri }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json().catch(() => ({}))) as { access_token?: string; scope?: string; error?: string };
      if (!res.ok || !body.access_token) throw new GitHubError(400, "github_denied", "GitHub sign-in did not finish. Try connecting again.");
      return { token: body.access_token, scopes: (body.scope ?? "").split(",").filter(Boolean) };
    },

    /** Best effort: tells GitHub to forget the grant when someone disconnects. */
    async revoke(token: string) {
      const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
      await cfg
        .fetch(`${cfg.apiUrl}/applications/${cfg.clientId}/grant`, {
          method: "DELETE",
          headers: { authorization: `Basic ${basic}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "Pebblo" },
          body: JSON.stringify({ access_token: token }),
          signal: AbortSignal.timeout(10_000),
        })
        .catch(() => undefined);
    },

    user: (token: string) => call<{ login: string; id: number }>("/user", token),

    async repos(token: string): Promise<RepoOption[]> {
      const list = await call<{ full_name: string; pushed_at: string | null; updated_at: string; private: boolean }[]>("/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member", token);
      return list.map((r) => ({ fullName: r.full_name, updatedAt: r.pushed_at ?? r.updated_at, private: r.private }));
    },

    async repo(fullName: string, token?: string): Promise<RepoInfo> {
      const r = await call<{ full_name: string; default_branch: string; private: boolean }>(`/repos/${enc(fullName)}`, token);
      return { fullName: r.full_name, defaultBranch: r.default_branch, private: r.private };
    },

    async branchSha(fullName: string, branch: string, token?: string) {
      const r = await call<{ object: { sha: string } }>(`/repos/${enc(fullName)}/git/ref/heads/${enc(branch)}`, token);
      return r.object.sha;
    },

    /** The repository's code at a commit, as a zip (GitHub redirects to codeload; fetch follows). */
    zipball: (fullName: string, ref: string, token?: string) => call<Uint8Array>(`/repos/${enc(fullName)}/zipball/${enc(ref)}`, token, {}, true),

    async file(fullName: string, path: string, ref: string, token: string): Promise<{ sha: string; content: string } | null> {
      try {
        const r = await call<{ sha: string; content?: string; encoding?: string; type: string }>(`/repos/${enc(fullName)}/contents/${enc(path)}?ref=${encodeURIComponent(ref)}`, token);
        if (r.type !== "file") return null;
        return { sha: r.sha, content: r.encoding === "base64" && r.content ? Buffer.from(r.content, "base64").toString("utf8") : "" };
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) return null;
        throw e;
      }
    },

    createBranch: (fullName: string, branch: string, sha: string, token: string) =>
      call<void>(`/repos/${enc(fullName)}/git/refs`, token, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }) }),

    putFile: (fullName: string, path: string, content: string, message: string, branch: string, sha: string | undefined, token: string) =>
      call<void>(`/repos/${enc(fullName)}/contents/${enc(path)}`, token, {
        method: "PUT",
        body: JSON.stringify({ message, content: Buffer.from(content, "utf8").toString("base64"), branch, ...(sha ? { sha } : {}) }),
      }),

    async createPull(fullName: string, input: { title: string; head: string; base: string; body: string }, token: string) {
      const r = await call<{ number: number; html_url: string }>(`/repos/${enc(fullName)}/pulls`, token, { method: "POST", body: JSON.stringify(input) });
      return { number: r.number, url: r.html_url };
    },
  };
}

export type GitHubClient = ReturnType<typeof gitHubClient>;

/** Public GitLab projects can be imported without signing in. */
export function gitLabClient(cfg: { fetch: typeof fetch; apiUrl: string }) {
  async function get(path: string, raw = false) {
    let res: Response;
    try {
      res = await cfg.fetch(`${cfg.apiUrl}${path}`, { headers: { "user-agent": "Pebblo" }, signal: AbortSignal.timeout(60_000) });
    } catch {
      throw new GitHubError(502, "gitlab_unavailable", "GitLab did not respond. Try again in a minute.");
    }
    if (res.status === 404 || res.status === 401 || res.status === 403) throw new GitHubError(404, "not_found", "Project not found. Private GitLab projects are not supported yet; upload a zip instead.");
    if (!res.ok) throw new GitHubError(502, "gitlab_unavailable", `GitLab answered with an error (${res.status}).`);
    return raw ? new Uint8Array(await res.arrayBuffer()) : res.json();
  }
  return {
    async project(path: string): Promise<RepoInfo> {
      const p = (await get(`/projects/${encodeURIComponent(path)}`)) as { path_with_namespace: string; default_branch: string; visibility: string };
      return { fullName: p.path_with_namespace, defaultBranch: p.default_branch, private: p.visibility !== "public" };
    },
    archive: (path: string, ref: string) => get(`/projects/${encodeURIComponent(path)}/repository/archive.zip?sha=${encodeURIComponent(ref)}`, true) as Promise<Uint8Array>,
  };
}

export type GitLabClient = ReturnType<typeof gitLabClient>;
