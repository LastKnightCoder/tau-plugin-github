interface Repository {
  owner: string;
  repo: string;
  branch: string;
  token: string;
}

interface TreeEntry {
  path: string;
  type: string;
  mode: string;
  sha: string;
}

function invalid(): never {
  throw new Error("REPLICA_DELETE_INVALID");
}

function validSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

async function failure(response: Response) {
  const { status, headers } = response;
  const retry = headers.get("Retry-After");
  const exhausted = headers.get("X-RateLimit-Remaining") === "0";
  let fallback = 0;
  if (status === 403 && !retry && !exhausted) {
    const data = await response.json().catch(() => null);
    if (typeof data?.message !== "string" || !/secondary rate limit/i.test(data.message))
      return new Error("REPLICA_DELETE_FORBIDDEN");
    fallback = 60;
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  const code = status === 403 ? 429 : status;
  const serverTime = Date.parse(headers.get("Date") ?? "");
  const now = Number.isFinite(serverTime) ? serverTime : Date.now();
  const seconds = retry
    ? Number(retry)
    : exhausted
      ? Number(headers.get("X-RateLimit-Reset")) - Math.floor(now / 1000)
      : fallback;
  const hint = Number.isSafeInteger(seconds) && seconds > 0 ? ": Retry-After=" + seconds : "";
  return Object.assign(new Error("REPLICA_HTTP_" + code + hint), { status: code });
}

export async function deleteGithubFiles(
  config: Repository,
  fetch: typeof globalThis.fetch,
  paths: readonly string[]
) {
  const { owner, repo, branch } = config;
  const parts = branch.split("/");
  if ([owner, repo, ...parts].some(part => !part || part === "." || part === "..")) invalid();
  const branchPath = "heads/" + parts.map(encodeURIComponent).join("/");
  const ref = "refs/heads/" + branch;
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/`;
  async function request<T>(path: string, method = "GET", body?: object): Promise<T> {
    const response = await fetch(base + path, {
      method,
      headers: {
        Authorization: "token " + config.token,
        "Content-Type": "application/json",
        Accept: "application/vnd.github+json",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    });
    if (response.status !== (method === "POST" ? 201 : 200)) {
      throw await failure(response);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      // JSON 解析异常可能包含私有仓库的响应正文。
      return invalid();
    }
  }

  type Reference = { ref: string; object: { type: string; sha: string } };
  type Commit = { sha: string; tree: { sha: string } };
  type Tree = { sha: string; truncated: boolean; tree: TreeEntry[] };
  async function directory(sha: string) {
    const result = await request<Tree>("trees/" + sha);
    if (result?.sha !== sha || result.truncated !== false || !Array.isArray(result.tree)) invalid();
    const entries = new Map<string, TreeEntry>();
    for (const item of result.tree) {
      if (
        !item?.path ||
        typeof item.path !== "string" ||
        item.path.includes("/") ||
        !validSha(item.sha) ||
        entries.has(item.path)
      )
        invalid();
      entries.set(item.path, item);
    }
    return entries;
  }

  let previous: Map<string, TreeEntry> | undefined;
  let previousHead: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const current = await request<Reference>("ref/" + branchPath);
    if (current?.ref !== ref || current.object?.type !== "commit" || !validSha(current.object.sha))
      invalid();
    const head = current.object.sha;
    if (head === previousHead) throw new Error("REPLICA_DELETE_CONFLICT");
    const commit = await request<Commit>("commits/" + head);
    if (commit?.sha !== head || !validSha(commit.tree?.sha)) invalid();

    // 每批只读取涉及的目录，所有路径都从同一提交解析。
    const directories = new Map<string, Map<string, TreeEntry>>();
    const targets = new Map<string, TreeEntry>();
    for (const path of paths) {
      const segments = path.split("/");
      let sha = commit.tree.sha;
      for (const [index, segment] of segments.entries()) {
        let entries = directories.get(sha);
        if (!entries) {
          entries = await directory(sha);
          directories.set(sha, entries);
        }
        const entry = entries.get(segment);
        if (!entry) break;
        if (index < segments.length - 1) {
          if (entry.type !== "tree" || entry.mode !== "040000") invalid();
          sha = entry.sha;
          continue;
        }
        if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) invalid();
        // 重试不能沿用已消失、被替换或本来不存在的文件的删除授权。
        const original = previous?.get(path);
        if (previous && (original?.sha !== entry.sha || original.mode !== entry.mode))
          throw new Error("REPLICA_DELETE_CONFLICT");
        targets.set(path, entry);
      }
    }
    if (!targets.size) return;
    const tree = await request<{ sha: string }>("trees", "POST", {
      base_tree: commit.tree.sha,
      tree: [...targets].map(([path, entry]) => ({
        path,
        mode: entry.mode,
        type: "blob",
        sha: null,
      })),
    });
    if (!validSha(tree?.sha) || tree.sha === commit.tree.sha) invalid();
    const next = await request<Commit>("commits", "POST", {
      message: `Delete ${targets.size} sync objects`,
      tree: tree.sha,
      parents: [head],
    });
    if (!validSha(next?.sha) || next.tree?.sha !== tree.sha || next.sha === head) invalid();
    try {
      const updated = await request<Reference>("refs/" + branchPath, "PATCH", {
        sha: next.sha,
        force: false,
      });
      if (
        updated?.ref !== ref ||
        updated.object?.type !== "commit" ||
        updated.object.sha !== next.sha
      )
        invalid();
      return;
    } catch (error) {
      const status = error instanceof Error ? Reflect.get(error, "status") : undefined;
      if (status !== 409 && status !== 422) throw error;
      if (attempt >= 2) throw new Error("REPLICA_DELETE_CONFLICT");
      previous = targets;
      previousHead = head;
    }
  }
}
