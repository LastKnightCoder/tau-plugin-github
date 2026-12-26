# 开发说明

当前依赖、平台边界与验证步骤见 [兼容性说明](COMPATIBILITY.md)。

## 自动发布

本仓库的.github/workflows/release.yml与公开模板一致。同步更新package.json和manifest.json版本并提交后，推送对应版本tag即可自动安装依赖、运行测试（若定义）、构建并将ZIP上传到GitHub Release，无需手动上传或配置额外Token。

```sh
version=$(node -p "require('./manifest.json').version")
git tag "v$version"
git push origin HEAD
git push origin "v$version"
```

tag也可不带v前缀，版本必须与两个文件一致；预发布版本自动标记为Pre-release。Actions失败可重跑，已有Release会更新同名ZIP。已发布版本不要移动tag，代码修复应提高版本再发布。仓库需启用Actions并允许contents:write。Git远程统一使用SSH；正式版通过 GitHub OIDC 提交到已绑定的插件中心，不更新客户端固定产物。

基于公开Tau模板，使用当前 SDK、Node.js 22及以上、pnpm 11.9.0，不依赖宿主源码或本地SDK快照。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
```

产物dist/tau.sync-github-<版本>.zip。src/index.tsx注册同步配置表单与同步提供方，src/sync.ts通过context.fetch读写单个文件，批量删除使用 Git Data API；只有main.js渲染入口，无Node后台或额外SDK扩展。

普通PUT先GET取得SHA，条件创建不查询也不携带SHA。读取Base64、递归目录及Git SHA元信息保留；只有404视为空目录或不存在。上传失败返回false，其他错误抛出，提交状态由客户端按快照协议确认。每次请求保留五分钟超时，宿主fetch与插件生命周期绑定。

删除与上传共用写队列。每批根据当前分支提交读取相关目录，只删除明确指定的普通文件，以原树为基础创建一次提交并快进分支。遇到并发更新时重新核对文件摘要，目标内容已变或原本缺失的文件出现时拒绝整批删除。请求限流按退避处理，权限不足才报告禁止删除。

测试用隔离Contents API验证分支、认证、中文和空格路径、二进制、SHA覆盖及条件写入竞争。真实Electron与迁移验收由客户端的sync-storage脚本执行，不访问用户仓库或真实配置。同步任务、资源调度、重试和冲突处理由客户端负责，不按插件身份添加特殊调度。
