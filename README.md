# imagegen

给 Claude Code 加一个生图工具。直接说「画一张极简产品海报」，Claude 就会出图、把图显示在对话里，并告诉你存在哪里。用的是你自己的图片接口和额度。

能做的事：

- 用文字画新图，一次最多出 4 张备选
- 改本地图片，或者改你刚贴进对话的图
- 带多张参考图，比如把一张图的花纹印到另一张图的杯子上

暂时不支持透明背景和蒙版局部重绘。

## 准备

- Claude Code 2.1.355 或更新
- Node 18 或更新，并且能直接执行 `node` 命令
- 一个兼容 OpenAI 图片接口的服务，要有 `/v1/images/generations` 和 `/v1/images/edits`

目前只用 `gpt-image-2` 在一家兼容接口上实测过。别家的接口如果多图字段不叫 `image`，带多张输入图时可能失败。

## 安装

```sh
claude plugin install imagegen --marketplace ArcDent/imagegen
```

装到的是最新发布的版本。以后更新也是一行：

```sh
claude plugin update imagegen@imagegen
```

## 填写接口地址和密钥

在 Claude Code 里执行：

```
/plugin configure imagegen@imagegen
```

接口地址和密钥在同一个对话框里填。以后换接口也用这条命令，密钥那一栏留空就保持原来的。保存后如果没有生效，执行一次 `/reload-plugins`。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| 接口地址 | 无，必须填 | 例如 `https://image.example.com`，带不带 `/v1` 都行 |
| 密钥 | 无，必须填 | macOS 上存进钥匙串，不写进 `settings.json` |
| 模型名 | `gpt-image-2` | 接口支持的图片模型 |
| 默认质量 | `auto` | 可选 `low`、`medium`、`high`，越高越贵 |
| 图片目录 | `~/.claude/generated-images` | 没指定保存位置的图存在这里 |

除了密钥，其余几项也能在 `/config` 里改。

## 用法

直接说就行：

- 「画一张极简产品海报，竖版」
- 「给首页做一张头图，存到 public/hero.png」
- 贴一张图，然后说「把背景改成赛博朋克夜景，其他不变」
- 「把 a.png 的花纹印到 b.png 的杯子上」
- 「这个 logo 出 3 张备选」

第一次使用时，Claude Code 会问你是否允许调用这个工具。

图的去向：

- 说了要放进项目，就存到项目里；没说就存进图片目录，按会话分文件夹。
- 只存 PNG。同名文件不会被覆盖，会存成 `hero-v2.png` 这样的名字。
- 插件不会自动删图，图片目录要自己清理。

对话里直接显示图片，需要 Ghostty、kitty 或 Claude 桌面版。桌面版里图片合计超过 2 MiB 时只显示路径，其他终端也只显示路径。

## 费用

每次调用都会消耗你的接口额度，插件会尽量不多花：

- 默认只出 1 张，图不满意时 Claude 会先问你要不要重出。
- 只有接口说「请求太多」时才自动排队重试，最多等 3 分钟。
- 其他失败不自动重试。请求发出后超时、断网，或者你按 Esc 中断时，接口可能已经出图，仍然可能扣费。

## 常见报错

| 报错 | 怎么办 |
|---|---|
| 还没填接口地址或密钥 | 执行 `/plugin configure imagegen@imagegen` |
| 密钥无效或已失效 | 同上，换一个密钥 |
| 接口返回的不是 JSON，或者要求跳转 | 接口地址多半填错了 |
| 接口一直繁忙 | 稍后再试，或者少同时出几张 |
| 出图脚本没能正常运行 | 检查 `node --version` 是不是 18 以上 |

## 密钥安全

密钥只发给你填的那个接口地址，不会出现在对话、报错、日志和命令行参数里。接口要求跳转到别的地址时不会跟随。项目里的配置改不了接口地址，所以打开陌生仓库不会把密钥带走。

## 和 foreman 一起用

[foreman](https://github.com/DaydayupV/claude-foreman) 规定出图前先弹窗选路线，再派给 Codex。想让位图都由本插件直接出，在 `~/.claude/CLAUDE.md` 里加上这一句：

```
- 画新图、改图一律直接用 image_gen 工具，不弹 foreman 的图像路线窗；动画、矢量手绘、要拆部件的作品仍按 foreman 图像模块选路线，其中的定稿图、背景板、参考图也用 image_gen 出，不派 foreman 的出图格子
```

foreman 的出图格子要保持打开，关掉的话它会直接停止出图流程。

## 开发

```sh
node --test "test/*.test.mjs"
claude plugin test claude-plugin
claude plugin validate --strict claude-plugin
```

测试用本机的假接口，不消耗额度。想在 Claude Code 里试没发布的改动，用 `claude --plugin-dir claude-plugin` 启动。

发版时先把改动推上去，再推一个 `v` 开头的标签：

```sh
git tag v0.1.0
git push origin v0.1.0
```

GitHub 会自动跑测试、打包并建 Release，建好之后用户就能装到新版本。版本号以标签为准，`plugin.json` 里的 `0.0.0-dev` 只是占位，不用改。
