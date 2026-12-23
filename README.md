# LuckyLillia 插件市场的登记仓库。

## 注册插件

1. 必须先将插件发布到 npm。

2. 在本仓库创建「注册插件」Issue，填写 npm 包名，并从下拉框选择插件分类。

3. 检查通过后，机器人创建包含 `plugins.json` 变更的 PR 并自动合并，几分钟后插件出现在市场，Issue 随之关闭。
如果检查不通过，机器人会在 Issue 下面回复具体不通过问题。发布新版本后可以通过新增评论重新检查。

## 插件更新

已经注册成功的插件会每小时自动检查新版本并进行审核，审核通过后自动发布新版本到市场，无需再提 Issue。

## 更新日志（Changelog）

市场会自动采集每个插件最近 10 个版本的更新日志（维护在 `changelogs.json` 中，支持 Markdown）。用户在 WebUI 点击插件「更新」时，弹窗会自动按 SemVer 比较并展示所有**高于当前已装版本**的更新内容。

采集按以下优先级自动进行，无需手动修改本仓库：

1. **优先读取 npm 包内的 `CHANGELOG.md`（推荐）**
   - 在插件根目录维护 `CHANGELOG.md`（或通过 `package.json` 的 `llbot.changelog` 指定相对路径）；
   - 确保 `package.json` 的 `files` 字段包含 `"CHANGELOG.md"`，使其随 npm 包一并发布：
     ```json
     {
       "files": ["lib", "assets", "CHANGELOG.md"]
     }
     ```
   - 推荐采用 Keep a Changelog 风格（同样支持 `## 1.2.0`、`## v1.2.0`、`## pkg@1.2.0` 等标题格式，`## [Unreleased]` 会自动跳过）：
     ```markdown
     # Changelog

     ## [1.2.0] - 2026-12-23

     - 新增某某功能
     - 修复某某问题

     ## [1.1.0] - 2026-12-10

     - 首次发布
     ```

2. **回退读取 GitHub Tag / Release**
   - 如果发布的 npm 包里没有 `CHANGELOG.md`（或缺少当前版本章节），市场会自动尝试从 `package.json` 声明的 GitHub 仓库对应 `v<version>`（或 `<version>`）Tag 依次获取：
     1. 对应 Tag 的 GitHub Release 正文；
     2. 对应 Tag 下仓库根目录的 `CHANGELOG.md`；
     3. 与上一个 Tag 之间的提交记录摘要，或 Tag 注释 / 提交说明。

## 插件开发

见[文档](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/main/docs/getting-started.md)
