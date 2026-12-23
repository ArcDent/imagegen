import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const TOOL = 'mcp__imagegen__image_gen'
const KEY = 'test-key-not-real'
const FILLED = { options: { baseUrl: 'https://image.example.com', apiKey: KEY } }
const MIB = 1024 * 1024

const image = (path: string, size = 1000, width = 1024, height = 1024) =>
  ({ path, mediaType: 'image/png', size, width, height })
/** 引擎会检查文件头，所以假图也要像 PNG；路径跟在后面，用来认出是哪一张。 */
const bytes = (path: string) =>
  btoa(`\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x04\0\0\0\x04\0\x08\x02\0\0\0\0\0\0\0${path}`)
const pasted = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })

/** 插件下面的引擎：假的子进程、会话记录和文件。 */
function world(on: On, { reply = { images: [image('/out/a.png')], notes: [] }, messages = [], env = {} }: {
  reply?: unknown, messages?: unknown[], env?: Record<string, string>
} = {}) {
  const spawned: { argv: readonly string[], input: string }[] = []
  const tools: { name: string, isDeferred?: unknown, whenToUse?: string }[] = []
  mock.env(on, env)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ({ value: messages }) as never)
  on('tool.register', (_, e) => {
    tools.push(e)
    return { value: { tool: `mcp__imagegen__${e.name}` } }
  })
  on('fs.read', (_, e) => ({ value: { base64: bytes(e.path) } }) as never)
  on('process.spawn', async function* (_, e) {
    if (reply === 'broken') throw new Error('ENOENT')
    spawned.push({ argv: e.argv, input: e.input ?? '' })
    yield { stream: 'stdout' as const, text: `${JSON.stringify(reply)}\n` }
    return { value: { code: 0, signal: null } }
  })
  return { spawned, tools }
}

const call = async ($: Engine, input: Record<string, unknown> = {}) =>
  await $.tool.call({ tool: TOOL, prompt: '一只杯子', ...input }) as {
    result?: unknown, text?: string, deny?: string, content?: { type: string, text?: string, source?: { data: string } }[]
  }
const complaint = (answer: { text?: string, deny?: string }) => answer.deny ?? answer.text ?? ''

describe('调用', () => {
  test('工具用到时才加载，平时只带一句什么时候用', FILLED, async ($, on) => {
    const { tools } = world(on)
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
    expect(tools.map(t => [t.name, t.isDeferred])).toEqual([['image_gen', true]])
    // 超过 400 个字符引擎会丢掉它，Claude 就只能看到工具名。
    expect(tools[0]!.whenToUse).toMatch(/^.{1,400}$/)
  })

  test('配置和参数从标准输入交给脚本，命令行里没有密钥', FILLED, async ($, on) => {
    const { spawned } = world(on)
    await call($, { n: 2, size: '1536x1024', quality: 'low', output_path: 'a.png', images: ['x.png'] })
    expect(spawned.length).toBe(1)
    expect(spawned[0]!.argv[0]).toBe('node')
    expect(spawned[0]!.argv.join(' ')).toMatch(/scripts\/imagegen\.mjs$/)
    expect(JSON.parse(spawned[0]!.input)).toEqual({
      config: {
        baseUrl: 'https://image.example.com', apiKey: KEY, model: 'gpt-image-2', quality: 'auto',
        outputDir: '~/.claude/generated-images',
      },
      sessionId: 's1', prompt: '一只杯子', images: [{ path: 'x.png' }],
      n: 2, size: '1536x1024', quality: 'low', output_path: 'a.png',
    })
  })

  const unfilled: [string, Record<string, string>, RegExp][] = [
    ['都没填', {}, /接口地址和密钥/],
    ['没填密钥', { baseUrl: 'https://image.example.com' }, /还没填密钥/],
    ['没填接口地址', { apiKey: KEY }, /还没填接口地址/],
  ]
  for (const [name, options, message] of unfilled) {
    test(`${name}时不启动脚本，并给出修改命令`, { options }, async ($, on) => {
      const { spawned } = world(on)
      const said = complaint(await call($))
      expect(said).toMatch(message)
      expect(said).toContain('/plugin configure imagegen@imagegen')
      expect(spawned.length).toBe(0)
    })
  }

  test('贴图从新到旧数，能和文件混用并保持顺序', FILLED, async ($, on) => {
    const { spawned } = world(on, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看' }, pasted('OLD')] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [pasted('FROM_READ')] }] },
        { role: 'user', content: [pasted('NEW')] },
      ],
    })
    await call($, { images: ['pasted:2', 'b.png', 'pasted:1'] })
    expect(JSON.parse(spawned[0]!.input).images).toEqual([{ base64: 'OLD' }, { path: 'b.png' }, { base64: 'NEW' }])
  })

  test('找不到贴图时不启动脚本', FILLED, async ($, on) => {
    const { spawned } = world(on)
    expect(complaint(await call($, { images: ['pasted:1'] }))).toMatch(/重新贴/)
    expect(spawned.length).toBe(0)
  })
})

describe('结果', () => {
  test('路径、宽高、提示和图片都返回给 Claude', FILLED, async ($, on) => {
    world(on, { reply: { images: [image('/out/a.png', 1000, 2048, 1152), image('/out/b.png')], notes: ['少了 1 张'] } })
    const { result, content = [] } = await call($)
    // 真实引擎不接受对象形式的 result，这里的假引擎不检查。
    expect(typeof result).toBe('string')
    expect(content.map(b => b.type)).toEqual(['text', 'image', 'image'])
    for (const part of ['/out/a.png', '2048x1152', '/out/b.png', '少了 1 张', '由用户决定']) expect(content[0]!.text).toContain(part)
    expect(content[1]!.source!.data).toBe(bytes('/out/a.png'))
  })

  test('超过 4 MiB 的图不附图片，提示用 Read 查看', FILLED, async ($, on) => {
    world(on, { reply: { images: [image('/out/big.png', 4 * MIB + 1)], notes: [] } })
    const { content = [] } = await call($)
    expect(content.map(b => b.type)).toEqual(['text'])
    expect(content[0]!.text).toMatch(/big\.png[\s\S]*Read/)
  })

  test('脚本报错时原样转告', FILLED, async ($, on) => {
    world(on, { reply: { error: '接口额度不足' } })
    expect(complaint(await call($))).toContain('接口额度不足')
  })

  test('脚本启动不了时提示需要 Node', FILLED, async ($, on) => {
    world(on, { reply: 'broken' })
    expect(complaint(await call($))).toMatch(/Node 18/)
  })
})

describe('在对话里显示', () => {
  const GHOSTTY = { TERM: 'xterm-ghostty' }
  const mount = ($: Engine, surface: 'terminal' | 'desktop', output: unknown, isErrored = false) => $.ui.mount({
    plugin: 'imagegen', surface, component: 'ToolResult', requestId: 't1', viewport: { columns: 100, rows: 40 },
    props: { tool_use_id: 't1', tool: TOOL, output: isErrored ? output : JSON.stringify(output), isErrored },
  } as never)

  test('Ghostty 里按原比例缩小，多张并排，下面有路径', FILLED, async ($, on) => {
    world(on, { env: GHOSTTY })
    const ui = await mount($, 'terminal', { images: [image('/out/a.png', 9 * MIB, 1536, 1024), image('/out/b.png', 1, 1024, 1536)], notes: [] })
    const drawn = await ui.findAll({ type: 'Image' })
    expect(drawn.map(i => [i.props.source, i.props.columns, i.props.rows])).toEqual([
      [{ file: '/out/a.png', format: 'png' }, 40, 13],
      [{ file: '/out/b.png', format: 'png' }, 27, 20],
    ])
    expect(await ui.find({ type: 'Text', text: /\/out\/b\.png/ })).toBeDefined()
    await ui.unmount()
  })

  test('画不了图的终端只显示路径', FILLED, async ($, on) => {
    world(on, { env: { TERM: 'xterm-256color' } })
    const ui = await mount($, 'terminal', { images: [image('/out/a.png')], notes: [] })
    expect(await ui.findAll({ type: 'Image' })).toEqual([])
    expect(await ui.find({ type: 'Text', text: /\/out\/a\.png/ })).toBeDefined()
    await ui.unmount()
  })

  const background: [string, Record<string, string>, number][] = [
    ['没打开开关时只显示路径', GHOSTTY, 0],
    ['打开开关就画图，不看终端名', { TERM: 'xterm-256color', CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1' }, 1],
  ]
  for (const [name, env, count] of background) {
    test(`后台会话里${name}`, FILLED, async ($, on) => {
      world(on, { env: { ...env, CLAUDE_JOB_DIR: '/jobs/a' } })
      const ui = await mount($, 'terminal', { images: [image('/out/a.png')], notes: [] })
      expect((await ui.findAll({ type: 'Image' })).map(i => i.props.alt)).toEqual(Array(count).fill(' '))
      expect(await ui.find({ type: 'Text', text: /\/out\/a\.png/ })).toBeDefined()
      await ui.unmount()
    })
  }

  test('桌面版用图片数据画，合计超过 2 MiB 只显示路径', FILLED, async ($, on) => {
    world(on)
    const small = await mount($, 'desktop', { images: [image('/out/a.png', MIB)], notes: [] })
    expect((await small.find({ type: 'Image' }))?.props.source).toEqual({ png: bytes('/out/a.png') })
    await small.unmount()
    const large = await mount($, 'desktop', { images: [image('/out/a.png', MIB), image('/out/b.png', MIB + 1)], notes: [] })
    expect(await large.findAll({ type: 'Image' })).toEqual([])
    expect(await large.find({ type: 'Text', text: /\/out\/b\.png/ })).toBeDefined()
    await large.unmount()
  })

  test('报错时保持原样', FILLED, async ($, on) => {
    world(on, { env: GHOSTTY })
    const ui = await mount($, 'terminal', '接口额度不足', true)
    expect(await ui.findAll({ type: 'Image' })).toEqual([])
    await ui.unmount()
  })
})
