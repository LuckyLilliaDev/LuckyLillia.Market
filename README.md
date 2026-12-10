# LuckyLillia 插件市场的登记仓库。

## 注册插件

1. 必须先将插件发布到 npm。

2. 在本仓库创建「注册插件」Issue，填写 npm 包名，并从下拉框选择插件分类。

3. 检查通过后，机器人创建包含 `plugins.json` 变更的 PR 并自动合并，几分钟后插件出现在市场，Issue 随之关闭。
如果检查不通过，机器人会在 Issue 下面回复具体不通过问题。发布新版本后可以通过新增评论重新检查。

## 插件更新

已经注册成功的插件会每小时会自动检查新版本并进行审核，审核通过后自动发布新版本到市场，无需再提 Issue
## 插件开发

见[文档](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/main/docs/getting-started.md)
