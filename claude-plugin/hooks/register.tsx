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

const DESCRIPTION = [
  '用图片模型画新图，或修改已有的图，保存成 PNG 文件。',
  '用户要照片、插画、海报、头图、贴图这类位图，或者要改图时，直接用它。图表、流程图、SVG 图标用代码画更合适。',
  '每次调用都消耗用户的接口额度：用户没要图时不要自己出；图不满意时先说明问题，由用户决定要不要重出。',
  '第一次用之前先看 imagegen:imagegen 这个 skill。',
].join('\n')

const SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: '提示词。保留用户说的全部细节；图里要出现的文字逐字写出；改图时写明只改哪里、其余不变。' },
    images: {
      type: 'array', items: { type: 'string' },
      description: '输入图，按顺序对应提示词里的 Image 1、Image 2。本地图片写路径；用户贴在对话里的图写 pasted:1（最近一张）、pasted:2（再前一张）。不给就是画新图。',
    },
    n: { type: 'integer', minimum: 1, maximum: 4, description: '同一句提示词出几张备选图，默认 1。只在用户要多张时才加。内容不同的图要分开调用。' },
    size: { type: 'string', description: '「宽x高」，例如 1024x1024、1536x1024（横）、1024x1536（竖）；不给就是 auto。' },
    quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: '不给就用用户配置的默认质量。用户没要求时不要给。' },
    output_path: { type: 'string', description: '保存路径，以 .png 结尾，相对路径从工作目录算起。图要放进项目时才给；不给就存到图片目录。同名文件不会被覆盖。' },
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
    const terminal = `${await $.env.get('TERM')} ${await $.env.get('TERM_PROGRAM')}`
    return /ghostty|kitty/i.test(terminal) ? images.map(({ path }) => ({ file: path, format: 'png' as const })) : []
  }
  if (surface !== 'desktop' || images.reduce((sum, image) => sum + image.size, 0) > DESKTOP_LIMIT) return []
  return Promise.all(images.map(async ({ path }) => ({ png: (await $.fs.read(path, { as: 'bytes' })).base64 })))
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'image_gen', title: '生图', description: DESCRIPTION, inputSchema: SCHEMA,
      isDeferred: false, isConcurrencySafe: true,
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
            {sources.map((source, i) => (
              <Image source={source} {...fit(images[i]!, Math.min(MAX_COLUMNS, room))} alt={images[i]!.path} />
            ))}
          </Box>
        )}
        {images.map(image => <Text>{label(image)}</Text>)}
        {notes.map(note => <Text dimColor>{note}</Text>)}
      </Box>
    )
  })
}
