# 用 Claude Code 原生插件工具，不做 MCP 服务

生图功能用插件的 `$.tool.register` 注册成原生工具，再配一份 skill 说明何时用、提示词怎么写。选它是因为目标就是接近 Codex 内置生图的手感：工具直接出现在 Claude 的工具列表里，图能随结果返回给模型，也能画在对话里。

## Considered Options

- **MCP 服务**：Codex、Cursor 也能接，但多一个常驻进程，图不能直接画在对话里。
- **skill 加命令行脚本**：最简单，但 Claude 要先跑命令、再读文件才能看到图。

## Consequences

只能在支持插件注册工具的 Claude Code 版本里用，其他软件用不了。
