import type { EngineInterface, Register } from 'claude-code'

const TOOL = 'mcp__imagegen__image_gen'
const MIB = 1024 * 1024
// $.fs.read 一次最多读这么多。
const ATTACH_LIMIT = 4 * MIB
// 桌面版一次绘制里全部图片加起来的上限。
const DESKTOP_LIMIT = 2 * MIB
const MAX_COLUMNS = 40
const MAX_ROWS = 20

type Input = {
  prompt: string, images?: string[], n?: number, size?: string, quality?: string, output_path?: string
}
type Saved = { path: string, mediaType: string, size: number, width?: number, height?: number }
type Output = { images: Saved[], notes: string[] }

// 平时 Claude 只看到工具名和这一句，用到时才加载下面的说明和参数。
const WHEN_TO_USE = '用户要照片、插画、海报、头图、贴图这类位图，或要改图（包括贴进对话的图）时直接用，不用先弹窗选路线。图表、流程图、SVG 图标用代码画。'

const DESCRIPTION = [
  '用图片模型画新图或改图，存到本地。每次调用都花用户的接口额度，用户没要图时先问。',
  '不支持透明背景和蒙版，用户要时直接说明，再给替代做法。',
  '装了 foreman 时，它流程里的定稿图、背景板、参考图也用本工具出，存到项目里的绝对路径。',
].join('\n')

const SCHEMA = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '提示词。保留用户说的全部细节；说得笼统时可以补构图和光线，不加没提到的人物、品牌和标语。图里的文字逐字写进引号并写明位置，不要文字就写「无文字、无水印」。改图要写明只改哪里、哪些保持不变。多张输入图用 Image 1、Image 2 指代，写明各自的用途。',
    },
    images: {
      type: 'array', items: { type: 'string' },
      description: '输入图，按顺序对应 Image 1、Image 2；不给就是画新图。本地图写路径，支持 PNG、JPEG、WebP；贴在对话里的图写 pasted:1（最近一张）、pasted:2（再前一张）。',
    },
    n: { type: 'integer', minimum: 1, maximum: 4, description: '同一句提示词出几张备选，默认 1，用户要多张才加。内容不同的图分开调用。' },
    size: { type: 'string', description: '宽x高，不给就由接口决定。横版 1536x1024 或 2048x1152，竖版 1024x1536，方形 1024x1024。其他尺寸的宽高要是 16 的倍数，最长边不超过 3840，长宽比不超过 3:1。' },
    quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: '用户要求草稿或高清时才给，不给就用用户配置的默认值。' },
    output_path: { type: 'string', description: '图要放进项目时才给，以 .png 结尾，例如 public/hero.png；不给就存进图片目录。重名时自动加 -v2，以返回的路径为准。' },
  },
  required: ['prompt'],
}

/** 用户贴在对话里的图，从新到旧。工具结果里的图嵌在 tool_result 里，不会混进来。 */
async function pastedImages($: EngineInterface) {
  const messages = await $.session.messages({ as: 'api' })
  if ('deny' in messages) return []
  return messages
    .flatMap(message => message.role === 'user' ? message.content : [])
    .filter(block => block.type === 'image')
    .map(block => (block.source as { data?: string }).data)
    .reverse()
}

async function runScript($: EngineInterface, input: unknown): Promise<Output | { error: string }> {
  let out = ''
  try {
    // 用户按 Esc 时，引擎会结束这个子进程，排队中的重试也就停了。
    const child = $.process.spawn({ argv: ['node', `${$.plugin.root}/scripts/imagegen.mjs`], input: JSON.stringify(input) })
    for await (const { stream, text } of child) if (stream === 'stdout') out += text
    return JSON.parse(out)
  } catch {
    return { error: '出图脚本没能正常运行，需要本机装有 Node 18 或更新的版本，并且能直接执行 node 命令。' }
  }
}

const label = ({ path, width, height }: Saved) => width ? `${path}（${width}x${height}）` : path

async function describe($: EngineInterface, { images, notes }: Output) {
  const lines = [`已保存 ${images.length} 张图：`, ...images.map(image => `- ${label(image)}`), ...notes]
  const blocks = []
  for (const image of images) {
    const file = image.size <= ATTACH_LIMIT ? await $.fs.read(image.path, { as: 'bytes' }).catch(() => undefined) : undefined
    if (file) blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: file.base64 } })
    else lines.push(`${image.path} 没有附在这里，用 Read 查看。`)
  }
  lines.push('先看图：有明显问题就告诉用户哪里不对，由用户决定要不要重出，不要自己重试。')
  return [{ type: 'text', text: lines.join('\n') }, ...blocks]
}

/** 终端的一格大约是一比二，所以行数要减半。 */
function fit({ width = 1, height = 1 }: Saved, columns: number) {
  const rows = columns * height / width / 2
  const scale = Math.min(1, MAX_ROWS / rows)
  return { columns: Math.max(1, Math.round(columns * scale)), rows: Math.max(1, Math.round(rows * scale)) }
}

/** 当前界面能用的图片来源；画不了就是空的。 */
async function pictures($: EngineInterface, surface: string, images: Saved[]) {
  if (images.some(image => image.mediaType !== 'image/png')) return []
  if (surface === 'terminal') {
    // 后台会话里认不出终端，而且 Claude Code 默认不画图，所以只看用户有没有打开这个开关。
    const canDraw = await $.env.get('CLAUDE_JOB_DIR')
      ? await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES') === '1'
      : /ghostty|kitty/i.test(`${await $.env.get('TERM')} ${await $.env.get('TERM_PROGRAM')}`)
    return canDraw ? images.map(({ path }) => ({ file: path, format: 'png' as const })) : []
  }
  if (surface !== 'desktop' || images.reduce((sum, image) => sum + image.size, 0) > DESKTOP_LIMIT) return []
  return Promise.all(images.map(async ({ path }) => ({ png: (await $.fs.read(path, { as: 'bytes' })).base64 })))
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'image_gen', title: '生图', description: DESCRIPTION, inputSchema: SCHEMA,
      isDeferred: true, whenToUse: WHEN_TO_USE, isConcurrencySafe: true,
    })
    return next(e)
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const missing = [!options.baseUrl && '接口地址', !options.apiKey && '密钥'].filter(Boolean)
    if (missing.length) return { deny: `还没填${missing.join('和')}。请用户执行 /plugin configure imagegen@imagegen 填好再试。` }

    const { prompt, images = [], n, size, quality, output_path } = e as unknown as Input
    const nth = (image: string) => Number(/^pasted:(\d+)$/.exec(image)?.[1])
    const pasted = images.some(nth) ? await pastedImages($) : []
    const inputs = images.map(image => nth(image) ? { base64: pasted[nth(image) - 1] } : { path: image })
    const lost = images.find((_, i) => 'base64' in inputs[i]! && !inputs[i].base64)
    if (lost) return { deny: `对话里找不到 ${lost} 这张贴图，可能已经随对话压缩清掉了。请用户重新贴一次，或者给出文件路径。` }

    const output = await runScript($, {
      config: options, sessionId: await $.session.id(), prompt, images: inputs, n, size, quality, output_path,
    })
    if ('error' in output) return { deny: output.error }
    // 引擎只收文字或数组形式的 result，对象会被拒绝。Claude 看的是 content，result 留给下面画图用。
    return { result: JSON.stringify(output), content: await describe($, output) }
  }).catch(() => ({ deny: 'imagegen 内部出错，详情见 claude --debug 的日志。' }))

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.props.tool !== TOOL || e.props.isErrored) return next(e)
    const { images, notes }: Output = JSON.parse(e.props.output as string)
    const { Box, Text, Image } = $.ui.resolve(e)
    const sources = await pictures($, e.surface, images)
    const gap = 2
    const room = Math.floor(((e.viewport?.columns ?? 80) - 6 - gap * (images.length - 1)) / images.length)
    return (
      <Box flexDirection="column">
        {sources.length > 0 && (
          <Box gap={gap}>
            {/* 画不出来时会显示 alt。路径在下面已经有了，这里留空。 */}
            {sources.map((source, i) => (
              <Image source={source} {...fit(images[i]!, Math.min(MAX_COLUMNS, room))} alt=" " />
            ))}
          </Box>
        )}
        {images.map(image => <Text>{label(image)}</Text>)}
        {notes.map(note => <Text dimColor>{note}</Text>)}
      </Box>
    )
  })
}
