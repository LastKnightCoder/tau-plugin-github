import { beforeEach, expect, it } from "vitest";
import { createGithubSyncProvider } from "./sync";

const objects = new Map<string, { content: string; sha: string }>();
const requests: { method: string; path: string; sha?: string }[] = [];
let provider: ReturnType<typeof createGithubSyncProvider>;
let failure = 0;
let revision = 0;
const config = {
  owner: "owner",
  repo: "repo",
  branch: "feature/test",
  token: "test-only",
};
beforeEach(() => {
  objects.clear();
  requests.length = 0;
  failure = 0;
  revision = 0;
  provider = createGithubSyncProvider(
    { ...config, pathPrefix: "/笔记 folder/" },
    async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(init?.headers).get("authorization")).toBe("token test-only");
      expect(init?.signal).toBeDefined();
      const prefix = "/repos/owner/repo/contents/";
      expect(url.pathname.startsWith(prefix)).toBe(true);
      const path = decodeURIComponent(url.pathname.slice(prefix.length));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? "GET", path, sha: body?.sha });
      const reply = (status: number, value: unknown = {}) =>
        new Response(JSON.stringify(value), { status });
      if (failure) return reply(failure);
      const existing = objects.get(path);
      if (body) {
        expect(body.branch).toBe("feature/test");
        if (existing && body.sha !== existing.sha) return reply(422);
        objects.set(path, { content: body.content, sha: String(++revision) });
        return reply(existing ? 200 : 201);
      }
      expect(url.searchParams.get("ref")).toBe("feature/test");
      const entry = (name: string) => ({
        type: "file",
        path: name,
        name: name.split("/").pop(),
        sha: objects.get(name)!.sha,
        size: atob(objects.get(name)!.content).length,
        content: objects.get(name)!.content,
      });
      if (
        existing &&
        new Headers(init?.headers).get("accept") === "application/vnd.github.raw+json"
      )
        return new Response(Uint8Array.from(atob(existing.content), char => char.charCodeAt(0)));
      if (existing) return reply(200, entry(path));
      const children = [...objects.keys()].filter(name => name.startsWith(path + "/"));
      if (!children.length) return reply(404);
      const names = new Set(
        children.map(name => path + "/" + name.slice(path.length + 1).split("/")[0])
      );
      return reply(
        200,
        [...names].map(name =>
          objects.has(name) ? entry(name) : { type: "dir", path: name, name: name.split("/").pop() }
        )
      );
    }
  );
});
it("普通写入先读SHA再更新，分支和中文路径保持，原字节可读取", async () => {
  expect(await provider.uploadFile("a b.bin", new Uint8Array([0, 255]))).toBe(true);
  expect(await provider.downloadFile("a b.bin")).toEqual(new Uint8Array([0, 255]));
  expect(await provider.uploadFile("a b.bin", new Uint8Array([3]))).toBe(true);
  expect(requests.at(-1)?.sha).toBe("1");
  expect(await provider.downloadFile("a b.bin")).toEqual(new Uint8Array([3]));
});
it("条件创建不先读SHA，并发竞争只有一个成功", async () => {
  const result = await Promise.all(
    [1, 2].map(n => provider.createFileIfAbsent("commit", new Uint8Array([n])))
  );
  expect(result.sort()).toEqual([false, true]);
  expect(requests.every(item => item.method === "PUT" && item.sha === undefined)).toBe(true);
  expect(await provider.downloadFile("commit")).toEqual(new Uint8Array([1]));
});
it("8 MiB 分块使用原始字节下载，不依赖 JSON 内嵌内容", async () => {
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(71);
  expect(await provider.uploadFile("chunks/large.bin", bytes)).toBe(true);
  expect(await provider.fileExists("chunks/large.bin")).toBe(true);
  const downloaded = await provider.downloadFile("chunks/large.bin");
  expect(downloaded.byteLength).toBe(bytes.byteLength);
  expect(await crypto.subtle.digest("SHA-256", new Uint8Array(downloaded))).toEqual(
    await crypto.subtle.digest("SHA-256", bytes)
  );
});
it("递归列举相对路径及Git SHA，404为空目录或不存在", async () => {
  await provider.uploadFile("a", new Uint8Array([1]));
  await provider.uploadFile("nested/b", new Uint8Array([2]));
  expect((await provider.listFiles()).map(item => [item.path, item.hash])).toEqual([
    ["a", "1"],
    ["nested/b", "2"],
  ]);
  expect(await provider.listFiles("missing")).toEqual([]);
  expect(await provider.fileExists("missing")).toBe(false);
});
it.each([403, 500])("%s不伪装为空目录或不存在，不发起覆盖PUT", async status => {
  failure = status;
  await expect(provider.listFiles()).rejects.toMatchObject({ status });
  await expect(provider.fileExists("data")).rejects.toMatchObject({ status });
  expect(await provider.uploadFile("data", new Uint8Array([1]))).toBe(false);
  expect(requests.every(item => item.method === "GET")).toBe(true);
});

it("大文件存在性使用元数据读取，内容读取选择 raw 媒体类型", async () => {
  expect(await provider.uploadFile("a.bin", new Uint8Array([1]))).toBe(true);
  const count = requests.length;
  expect(await provider.fileExists("a.bin")).toBe(true);
  expect(requests.slice(count)).toHaveLength(1);
});

it("整批路径验证在首个删除前完成，不能越界或超过 256 项", async () => {
  for (const name of ["../x", "a/./b", "/x", "x/", "a//b", "a\\b", "%2e%2e/x", "x\0"]) {
    await expect(provider.deleteObjects(["safe", name])).rejects.toThrow("REPLICA_DELETE_INVALID");
  }
  await expect(
    provider.deleteObjects(Array.from({ length: 257 }, (_, i) => String(i)))
  ).rejects.toThrow("REPLICA_DELETE_INVALID");
  expect(requests).toEqual([]);
});

const hash = (id: number) => id.toString(16).padStart(40, "0");
const folder = "笔记 folder/";
type BlobMap = Map<string, string>;

function gitBranch(
  options: {
    race?: (files: BlobMap) => void;
    conflict?: 409 | 422;
    fault?: "truncated" | "symlink" | "denied" | "limited" | "exhausted" | "secondary";
  } = {}
) {
  const files: BlobMap = new Map([
    [folder + "a", hash(1)],
    [folder + "nested/中文 b", hash(2)],
    [folder + "keep", hash(3)],
    ["a", hash(4)],
  ]);
  const published: string[][] = [];
  const reads: string[] = [];
  const commits: string[] = [];
  let version = 10;
  let changes: string[] = [];
  const provider = createGithubSyncProvider(
    { ...config, pathPrefix: folder },
    async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(init?.headers).get("authorization")).toBe("token test-only");
      const endpoint = decodeURIComponent(url.pathname).replace("/repos/owner/repo/git/", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const id = (offset: number) => hash(version + offset);
      const head = id(0);
      const root = id(1);
      const ref = "refs/heads/" + config.branch;
      const reference = (sha: string) => ({ ref, object: { type: "commit", sha } });
      if (init?.method === "PATCH" && endpoint === ref) {
        expect(body.force).toBe(false);
        expect(body.sha).toBe(commits.at(-1));
        if (options.fault === "denied") return new Response(null, { status: 403 });
        if (options.fault === "secondary")
          return Response.json(
            { message: "You have exceeded a secondary rate limit." },
            { status: 403 }
          );
        if (options.fault === "limited" || options.fault === "exhausted")
          return new Response(null, {
            status: 403,
            headers:
              options.fault === "limited"
                ? { "Retry-After": "8" }
                : { "X-RateLimit-Remaining": "0" },
          });
        if (options.race && version === 10) {
          options.race(files);
          version += 20;
          return new Response(null, { status: options.conflict ?? 409 });
        }
        for (const path of changes) files.delete(path);
        published.push(changes);
        version += 10;
        return Response.json(reference(body.sha));
      }
      if (init?.method === "POST" && endpoint === "trees") {
        expect(body.base_tree).toBe(root);
        changes = body.tree.map((entry: { path: string; sha: string | null }) => {
          expect(entry.sha).toBeNull();
          expect(files.has(entry.path)).toBe(true);
          return entry.path;
        });
        return Response.json({ sha: id(4) }, { status: 201 });
      }
      if (init?.method === "POST" && endpoint === "commits") {
        expect(body.parents).toEqual([head]);
        expect(body.tree).toBe(id(4));
        commits.push(id(10));
        return Response.json({ sha: id(10), tree: { sha: id(4) } }, { status: 201 });
      }
      if (endpoint === "ref/heads/" + config.branch) return Response.json(reference(head));
      if (endpoint === "commits/" + head) return Response.json({ sha: head, tree: { sha: root } });
      const directories = new Map([
        [root, ""],
        [id(2), folder],
        [id(3), folder + "nested/"],
      ]);
      const sha = endpoint.slice("trees/".length);
      const directory = directories.get(sha);
      reads.push(sha);
      if (directory === undefined || endpoint !== "trees/" + sha) throw new Error(endpoint);
      const children = (path: string) =>
        path.startsWith(directory) && !path.slice(directory.length).includes("/");
      const tree = [
        ...[...directories]
          .filter(([, path]) => path && children(path.slice(0, -1)))
          .map(([sha, path]) => ({
            path: path.slice(directory.length, -1),
            type: "tree",
            mode: "040000",
            sha,
          })),
        ...[...files]
          .filter(([path]) => children(path))
          .map(([path, sha]) => ({
            path: path.slice(directory.length),
            type: "blob",
            mode: options.fault === "symlink" && path === folder + "a" ? "120000" : "100644",
            sha,
          })),
      ];
      return Response.json({ sha, tree, truncated: options.fault === "truncated" });
    }
  );
  return { provider, files, commits, published, reads };
}

it("跨目录批量删除仅生成一个提交，保留其他前缀和未选中文件，重复删除不生成空提交", async () => {
  const { files, provider, commits, published, reads } = gitBranch();
  const names = ["a", "nested/中文 b", "missing"];
  while (names.length < 256) {
    const name = "chunk-" + names.length;
    files.set(folder + name, hash(100 + names.length));
    names.push(name);
  }
  expect(await provider.deleteObjects(names)).toEqual({ deleted: names });
  expect(new Set(reads).size).toBe(reads.length);
  expect(files).toEqual(
    new Map([
      ["a", hash(4)],
      [folder + "keep", hash(3)],
    ])
  );
  expect(await provider.deleteObjects(names)).toEqual({ deleted: names });
  expect(commits).toHaveLength(1);
  expect(published).toHaveLength(1);
});

it.each([409, 422] as const)(
  "分支并发前进返回 %s 时沿新提交重试，不撤销其他文件的更新",
  async conflict => {
    const { files, provider } = gitBranch({
      conflict,
      race: files => files.set(folder + "keep", hash(9)),
    });
    expect(await provider.deleteObjects(["a"])).toEqual({ deleted: ["a"] });
    expect(files.has(folder + "a")).toBe(false);
    expect(files.get(folder + "keep")).toBe(hash(9));
  }
);

it.each(["a", "missing"])("原目标 %s 换成新内容时整批拒绝，其他目标原样保留", async target => {
  const { files, provider, published } = gitBranch({
    race: files => files.set(folder + target, hash(9)),
  });
  await expect(provider.deleteObjects(["nested/中文 b", target])).rejects.toThrow(
    "REPLICA_DELETE_CONFLICT"
  );
  expect(published).toEqual([]);
  expect(files.get(folder + target)).toBe(hash(9));
  expect(files.get(folder + "nested/中文 b")).toBe(hash(2));
});

it("并发提交已删除目标时可确认缺失，不再发布空提交", async () => {
  const { files, provider, published } = gitBranch({ race: files => files.delete(folder + "a") });
  expect(await provider.deleteObjects(["a"])).toEqual({ deleted: ["a"] });
  expect(files.has(folder + "a")).toBe(false);
  expect(published).toEqual([]);
});

it.each(["truncated", "symlink"] as const)(
  "树不完整或目标非普通文件时不提交删除（%s）",
  async fault => {
    const { provider, commits } = gitBranch({ fault });
    await expect(provider.deleteObjects(["a"])).rejects.toThrow("REPLICA_DELETE_INVALID");
    expect(commits).toEqual([]);
  }
);

it.each([
  ["denied", "REPLICA_DELETE_FORBIDDEN"],
  ["limited", "REPLICA_HTTP_429: Retry-After=8"],
  ["secondary", "REPLICA_HTTP_429: Retry-After=60"],
  ["exhausted", "REPLICA_HTTP_429"],
] as const)("分支更新受阻（%s）时区分权限与限流，原件仍可见", async (fault, reason) => {
  const { files, provider } = gitBranch({ fault });
  const deletion = provider.deleteObjects(["a"]);
  await expect(deletion).rejects.toThrow(reason);
  // 宿主也按状态码识别永久拒绝，不能带原始 403。
  if (fault !== "denied") await expect(deletion).rejects.toMatchObject({ status: 429 });
  expect(files.get(folder + "a")).toBe(hash(1));
});
