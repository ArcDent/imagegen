import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const SCRIPT = new URL('../claude-plugin/scripts/imagegen.mjs', import.meta.url).pathname
const KEY = 'test-key-not-real'

/** 只有文件头的假图：脚本只看文件头，不解码像素。tag 用来区分是哪一张。 */
function png(width, height, tag = '') {
  const head = Buffer.alloc(24)
  head.write('\x89PNG\r\n\x1a\n', 'latin1')
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'latin1')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return Buffer.concat([head, Buffer.from(tag)])
}
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')])
const ok = (...images) => ({ body: { data: images.map(b => ({ b64_json: b.toString('base64') })) } })
const fail = (status, message, code, headers) => ({ status, headers, body: { error: { message, code } } })

let dir, cwd, outputDir, server, base, requests, replies

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'imagegen-')))
  cwd = path.join(dir, 'project')
  outputDir = path.join(dir, 'generated')
  await mkdir(cwd)
  requests = []
  replies = [ok(png(1024, 1024))]
  server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const type = req.headers['content-type']
    const form = type?.startsWith('multipart/')
      ? await new Response(body, { headers: { 'content-type': type } }).formData() : undefined
    requests.push({ url: req.url, auth: req.headers.authorization, form, json: form ? undefined : JSON.parse(body) })
    const reply = replies.length > 1 ? replies.shift() : replies[0]
    if (reply === 'drop') return req.socket.destroy()
    if (reply === 'hang') return
    await reply.before?.()
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers })
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${server.address().port}`
})

afterEach(async () => {
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

/** 跑一次脚本。timing 把排队和超时缩短到测试能等的长度。 */
async function run({ config, timing, ...input } = {}) {
  const child = spawn(process.execPath, [SCRIPT], { cwd })
  child.stdin.end(JSON.stringify({
    config: { baseUrl: base, apiKey: KEY, model: 'gpt-image-2', quality: 'auto', outputDir, ...config },
    sessionId: 's1', prompt: '一只杯子', timing: { delays: [10], queueLimit: 60, timeout: 400, reconnects: [10, 10], ...timing }, ...input,
  }))
  let out = '', err = ''
  child.stdout.on('data', text => out += text)
  child.stderr.on('data', text => err += text)
  await new Promise(done => child.on('close', done))
  assert.ok(!(out + err).includes(KEY), '输出里不能有密钥')
  return JSON.parse(out)
}
const files = async at => (await readdir(at).catch(() => [])).sort()

describe('参数检查', () => {
  const cases = {
    '提示词为空': [{ prompt: '  ' }, /提示词/],
    '张数为 0': [{ n: 0 }, /1 到 4/],
    '张数为 5': [{ n: 5 }, /1 到 4/],
    '尺寸写法不对': [{ size: '横版' }, /1536x1024/],
    '质量写法不对': [{ quality: '高清' }, /high/],
    '保存路径不是 png': [{ output_path: 'public/hero.jpg' }, /\.png/],
    '输入图不存在': [{ images: [{ path: 'none.png' }] }, /none\.png/],
    '输入图格式不支持': [{ images: [{ path: 'note.txt' }] }, /PNG、JPEG.*WebP/],
    '密钥混进中文': [{ config: { apiKey: '密钥：test' } }, /密钥里有.*\/plugin configure imagegen@imagegen/],
    '接口地址不是网址': [{ config: { baseUrl: 'image.a-j.app' } }, /https:\/\//],
  }
  for (const [name, [input, message]] of Object.entries(cases)) {
    test(`${name}时报错且不发请求`, async () => {
      await writeFile(path.join(cwd, 'note.txt'), 'hello')
      const { error } = await run(input)
      assert.match(error, message)
      assert.equal(requests.length, 0)
    })
  }

  test('接口地址的几种写法请求同一个路径', async () => {
    for (const suffix of ['', '/', '/v1', '/v1/']) await run({ config: { baseUrl: base + suffix } })
    assert.deepEqual(requests.map(r => r.url), Array(4).fill('/v1/images/generations'))
  })
})

describe('请求', () => {
  test('只有提示词时请求新出图', async () => {
    const { images, error } = await run({ size: '1536x1024' })
    assert.equal(error, undefined)
    assert.equal(images.length, 1)
    assert.equal(requests[0].auth, `Bearer ${KEY}`)
    assert.deepEqual(requests[0].json,
      { model: 'gpt-image-2', prompt: '一只杯子', n: 1, size: '1536x1024', quality: 'auto' })
  })

  test('没给尺寸和质量时用 auto 和配置里的默认质量，给了就用给的', async () => {
    await run({ config: { quality: 'low' } })
    await run({ config: { quality: 'low' }, quality: 'high' })
    assert.deepEqual(requests.map(r => [r.json.size, r.json.quality]), [['auto', 'low'], ['auto', 'high']])
  })

  test('有输入图时请求改图，文件和贴图混用也保持顺序', async () => {
    const [a, b] = [png(1, 1, 'mug'), JPEG]
    await writeFile(path.join(cwd, 'a.png'), a)
    const { error } = await run({ n: 2, images: [{ path: './a.png' }, { base64: b.toString('base64') }, { path: path.join(cwd, 'a.png') }] })
    assert.equal(error, undefined)
    assert.equal(requests[0].url, '/v1/images/edits')
    const sent = requests[0].form.getAll('image')
    assert.deepEqual(sent.map(f => [f.name, f.type]),
      [['image.png', 'image/png'], ['image.jpg', 'image/jpeg'], ['image.png', 'image/png']])
    assert.deepEqual(await Promise.all(sent.map(async f => Buffer.from(await f.arrayBuffer()))), [a, b, a])
    assert.equal(requests[0].form.get('prompt'), '一只杯子')
    assert.equal(requests[0].form.get('n'), '2')
    assert.deepEqual(await readFile(path.join(cwd, 'a.png')), a)
  })

  test('接口少给了图时保存已有的并说明', async () => {
    replies = [ok(png(10, 20, '1'), png(10, 20, '2'))]
    const { images, notes } = await run({ n: 3 })
    assert.equal(images.length, 2)
    assert.match(notes.join(), /少了 1 张/)
  })

  test('返回里没有图片数据时报错', async () => {
    replies = [{ body: { data: [{ url: 'https://example.com/a.png' }] } }]
    assert.match((await run()).error, /没有返回图片/)
  })
})

describe('失败处理', () => {
  test('并发已满时排队，有空位后正常返回', async () => {
    replies = [fail(429, 'Execution concurrency is full', 'rate_limit_exceeded'), ok(png(1, 1))]
    const { images } = await run()
    assert.equal(images.length, 1)
    assert.equal(requests.length, 2)
  })

  test('一直没有空位时到上限报错', async () => {
    replies = [fail(429, 'Execution concurrency is full', 'rate_limit_exceeded')]
    const { error } = await run()
    assert.match(error, /一直繁忙/)
    assert.equal(requests.length, 7)
  })

  test('接口要求等得比上限还久时不再等', async () => {
    replies = [fail(429, 'slow down', 'rate_limit_exceeded', { 'retry-after': '999' })]
    assert.match((await run()).error, /一直繁忙/)
    assert.equal(requests.length, 1)
  })

  const once = {
    '额度不足': [fail(429, 'You exceeded your current quota', 'insufficient_quota'), /额度/],
    '内部错误': [fail(500, 'upstream exploded'), /500.*upstream exploded/s],
    '返回的不是 JSON': [{ status: 502, body: '<html>Bad Gateway</html>' }, /502/],
    '密钥失效': [fail(401, `密钥无效：${KEY}`), /密钥无效.*\/plugin configure imagegen@imagegen/s],
    '地址填成了普通网站': [{ body: '<html>Welcome</html>' }, /不是 JSON.*\/plugin configure imagegen@imagegen/s],
    '跳转': [{ status: 302, headers: { location: 'https://example.com/' }, body: '' }, /跳转/],
    '连接中断': ['drop', /可能已经扣费.*由用户决定/],
    '超时': ['hang', /可能已经扣费.*由用户决定/],
  }
  for (const [name, [reply, message]] of Object.entries(once)) {
    test(`${name}时只请求一次并说明原因`, async () => {
      replies = [reply]
      const { error } = await run()
      assert.match(error, message)
      assert.equal(requests.length, 1)
      assert.deepEqual(await files(dir), ['project'])
    })
  }

  test('没连上接口时自动重连，连上后发出的请求完整', async () => {
    const image = png(1, 1, 'mug')
    await writeFile(path.join(cwd, 'a.png'), image)
    const { port } = server.address()
    await new Promise(done => server.close(done))
    const running = run({ images: [{ path: 'a.png' }], timing: { reconnects: Array(300).fill(20) } })
    await sleep(800)
    await new Promise(done => server.listen(port, '127.0.0.1', done))
    const { images, error } = await running
    assert.equal(error, undefined)
    assert.equal(images.length, 1)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].form.get('prompt'), '一只杯子')
    assert.deepEqual(Buffer.from(await requests[0].form.get('image').arrayBuffer()), image)
  })

  test('一直连不上时到次数为止，说明没有扣费', async () => {
    let connections = 0
    // 代理连不上节点时就是这样：先接下连接，等 TLS 握手时再断开。
    const proxy = createTcpServer(socket => {
      connections++
      socket.on('error', () => {}).once('data', () => socket.destroy())
    })
    await new Promise(done => proxy.listen(0, '127.0.0.1', done))
    const { error } = await run({ config: { baseUrl: `https://127.0.0.1:${proxy.address().port}` } })
    proxy.close()
    assert.match(error, /连不上接口.*试了 3 次.*没有扣费/)
    assert.equal(connections, 3)
  })

  test('输入图传到一半断开时不重试', async () => {
    let connections = 0
    const half = createTcpServer(socket => {
      connections++
      socket.on('error', () => {}).once('data', () => socket.destroy())
    })
    await new Promise(done => half.listen(0, '127.0.0.1', done))
    await writeFile(path.join(cwd, 'big.png'), png(1, 1, 'x'.repeat(30_000_000)))
    const { error } = await run({ config: { baseUrl: `http://127.0.0.1:${half.address().port}` }, images: [{ path: 'big.png' }] })
    half.close()
    assert.match(error, /可能已经扣费/)
    assert.equal(connections, 1)
  })
})

describe('保存', () => {
  test('默认存进图片目录的会话文件夹，内容原样，项目不变', async () => {
    const image = png(2048, 1152, 'raw bytes')
    replies = [ok(image)]
    const { images: [saved] } = await run()
    assert.equal(path.dirname(saved.path), path.join(outputDir, 's1'))
    assert.match(path.basename(saved.path), /^\d{8}-\d{6}\.png$/)
    assert.deepEqual([saved.width, saved.height, saved.size, saved.mediaType], [2048, 1152, image.length, 'image/png'])
    assert.deepEqual(await readFile(saved.path), image)
    assert.deepEqual(await files(cwd), [])
  })

  test('指定路径时自动建文件夹', async () => {
    const { images: [saved] } = await run({ output_path: 'public/img/hero.png' })
    assert.equal(saved.path, path.join(cwd, 'public/img/hero.png'))
    assert.deepEqual(await files(outputDir), [])
  })

  test('同名时换后缀，备选图也一样，原文件不变', async () => {
    await writeFile(path.join(cwd, 'hero.png'), 'old')
    const three = ['1', '2', '3'].map(tag => png(1, 1, tag))
    replies = [ok(...three)]
    const { images } = await run({ n: 3, output_path: 'hero.png' })
    assert.deepEqual(images.map(i => path.basename(i.path)), ['hero-v2.png', 'hero-v3.png', 'hero-v4.png'])
    assert.deepEqual(await Promise.all(images.map(i => readFile(i.path))), three)
    assert.equal(await readFile(path.join(cwd, 'hero.png'), 'utf8'), 'old')
  })

  test('文件夹不可写时不发请求', async () => {
    await chmod(cwd, 0o500)
    const { error } = await run({ output_path: 'public/hero.png' })
    await chmod(cwd, 0o700)
    assert.match(error, /写不进去/)
    assert.equal(requests.length, 0)
  })

  test('生成后写入失败时改存图片目录并说明', async () => {
    replies = [{ ...ok(png(1, 1)), before: () => chmod(cwd, 0o500) }]
    const { images: [saved], notes } = await run({ output_path: 'hero.png' })
    await chmod(cwd, 0o700)
    assert.equal(path.dirname(saved.path), path.join(outputDir, 's1'))
    assert.match(notes.join(), /hero\.png.*写入失败/)
  })

  test('接口返回的不是 PNG 时按实际格式存', async () => {
    replies = [ok(JPEG)]
    const { images: [saved], notes } = await run({ output_path: 'hero.png' })
    assert.equal(path.basename(saved.path), 'hero.jpg')
    assert.equal(saved.mediaType, 'image/jpeg')
    assert.match(notes.join(), /不是 PNG/)
  })
})
