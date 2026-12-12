import type { JsonValue, RemoteFileInfo, SyncProvider } from "@tau/plugins/sync";

function deletionNames(names: readonly string[], prefix: string) {
  if (!Array.isArray(names) || names.length > 256 || new Set(names).size !== names.length)
    throw new Error("REPLICA_DELETE_INVALID");
  for (const name of prefix ? [prefix, ...names] : names) {
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 4096 ||
      /[\\:%?#\u0000-\u001f\u007f]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")
    )
      throw new Error("REPLICA_DELETE_INVALID");
  }
  return [...names];
}

interface Config {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
}
interface Entry {
  type: string;
  name: string;
  path: string;
  sha: string;
  size: number;
  content?: string;
}
function parse(value: JsonValue): Config {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("GitHub配置无效");
  const text = (key: string) => {
    const field = value[key];
    if (typeof field !== "string" || !field)
      throw new Error("请填写GitHub令牌、所有者、仓库和分支");
    return field;
  };
  return {
    token: text("token"),
    owner: text("owner"),
    repo: text("repo"),
    branch: text("branch"),
    pathPrefix: typeof value.pathPrefix === "string" ? value.pathPrefix : "",
  };
}
function encode(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(binary);
}
function isMissing(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
}

class GithubSyncProvider implements SyncProvider {
  private readonly prefix: string;
  constructor(
    private readonly config: Config,
    private readonly fetch: typeof globalThis.fetch
  ) {
    this.prefix = config.pathPrefix.replace(/^\/+|\/+$/g, "");
  }
  private path(name: string) {
    return [this.prefix, name.replace(/^\/+/, "")].filter(Boolean).join("/");
  }
  private async request(
    path: string,
    body?: Record<string, string>,
    objectOnly = false,
    method = body ? "PUT" : "GET"
  ): Promise<Entry | Entry[]> {
    const url = new URL(
      `https://api.github.com/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}/contents${path ? "/" + path.split("/").map(encodeURIComponent).join("/") : ""}`
    );
    if (!body) url.searchParams.set("ref", this.config.branch);
    const response = await this.fetch(url, {
      method,
      headers: {
        Authorization: `token ${this.config.token}`,
        "Content-Type": "application/json",
        Accept: objectOnly ? "application/vnd.github.object+json" : "application/vnd.github+json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(300000),
    });
    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`GitHub请求失败：${response.status}`), {
        status: response.status,
      });
    }
    return response.json();
  }
  private pending: Promise<unknown> = Promise.resolve();
  private write<T>(task: () => Promise<T>) {
    const result = this.pending.then(task, task);
    this.pending = result;
    return result;
  }
  private async remove(name: string) {
    const path = this.path(name);
    let sha: string | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const entry = await this.request(path, undefined, true);
        if (Array.isArray(entry) || entry.type !== "file" || entry.path !== path || !entry.sha)
          throw new Error("REPLICA_DELETE_INVALID");
        // 分支上其他文件的提交可以重试，目标内容变化后不能沿用旧删除授权。
        if (sha && sha !== entry.sha) throw new Error("REPLICA_DELETE_CONFLICT");
        sha = entry.sha;
        await this.request(
          path,
          { message: "Delete " + name, branch: this.config.branch, sha },
          false,
          "DELETE"
        );
        return;
      } catch (error) {
        if (isMissing(error)) return;
        const status =
          error && typeof error === "object" ? Reflect.get(error, "status") : undefined;
        if (status === 403) throw new Error("REPLICA_DELETE_FORBIDDEN");
        if (attempt >= 2 || (status !== 409 && status !== 422)) throw error;
      }
    }
  }
  async deleteObjects(names: readonly string[]) {
    const deleted = deletionNames(names, this.prefix);
    return this.write(async () => {
      for (const name of deleted) await this.remove(name);
      return { deleted };
    });
  }
  private async put(name: string, bytes: Uint8Array, createOnly: boolean) {
    try {
      const path = this.path(name);
      const body: Record<string, string> = {
        branch: this.config.branch,
        message: `Update ${name}`,
        content: encode(bytes),
      };
      if (!createOnly) {
        try {
          const existing = await this.request(path, undefined, true);
          if (Array.isArray(existing) || typeof existing.sha !== "string")
            throw new Error("GitHub目标不是文件");
          body.sha = existing.sha;
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
      await this.request(path, body);
      return true;
    } catch {
      return false;
    }
  }
  uploadFile(name: string, bytes: Uint8Array) {
    return this.write(() => this.put(name, bytes, false));
  }
  createFileIfAbsent(name: string, bytes: Uint8Array) {
    return this.write(() => this.put(name, bytes, true));
  }
  async downloadFile(name: string): Promise<Uint8Array> {
    const path = this.path(name);
    const url = new URL(
      `https://api.github.com/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`
    );
    url.searchParams.set("ref", this.config.branch);
    const response = await this.fetch(url, {
      headers: {
        Authorization: `token ${this.config.token}`,
        Accept: "application/vnd.github.raw+json",
      },
      signal: AbortSignal.timeout(300000),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`GitHub请求失败：${response.status}`), {
        status: response.status,
      });
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  async fileExists(name: string) {
    try {
      const entry = await this.request(this.path(name), undefined, true);
      return !Array.isArray(entry) && entry.type === "file";
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
  // Contents API 截断目录时按层读取非递归 Git tree，不能把第一页当成完整结果。
  private async directory(path: string) {
    const result = await this.request(path);
    if (!Array.isArray(result)) return [result];
    if (result.length < 1000) return result;
    let ref = this.config.branch;
    const parts = path ? path.split("/") : [];
    for (;;) {
      const response = await this.fetch(
        "https://api.github.com/repos/" +
          encodeURIComponent(this.config.owner) +
          "/" +
          encodeURIComponent(this.config.repo) +
          "/git/trees/" +
          encodeURIComponent(ref),
        {
          headers: {
            Authorization: "token " + this.config.token,
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(300000),
        }
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("GitHub目录读取失败：" + response.status);
      }
      const data: { tree: Entry[]; truncated: boolean } = await response.json();
      if (data.truncated || !Array.isArray(data.tree)) throw new Error("SYNC_LIST_INVALID");
      const part = parts.shift();
      if (!part)
        return data.tree.map(item => ({
          ...item,
          name: item.path,
          path: path ? path + "/" + item.path : item.path,
          type: item.type === "tree" ? "dir" : item.type === "blob" ? "file" : item.type,
        }));
      const directory = data.tree.find(item => item.type === "tree" && item.path === part);
      if (!directory?.sha) throw new Error("SYNC_LIST_INVALID");
      ref = directory.sha;
    }
  }
  async listFiles(prefix = ""): Promise<RemoteFileInfo[]> {
    const queue = [this.path(prefix).replace(/\/+$/, "")];
    const visited = new Set<string>();
    const files: RemoteFileInfo[] = [];
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      try {
        for (const item of await this.directory(current)) {
          if (
            (current && item.path !== current && !item.path.startsWith(current + "/")) ||
            item.path.split("/").some(part => !part || part === "." || part === "..")
          )
            continue;
          if (item.type === "dir") queue.push(item.path);
          else if (item.type === "file") {
            const path =
              this.prefix && item.path.startsWith(this.prefix + "/")
                ? item.path.slice(this.prefix.length + 1)
                : item.path;
            files.push({
              name: item.name,
              path,
              size: item.size || 0,
              hash: item.sha,
            });
          }
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return files;
  }
}
export function createGithubSyncProvider(config: JsonValue, fetch: typeof globalThis.fetch) {
  return new GithubSyncProvider(parse(config), fetch);
}
