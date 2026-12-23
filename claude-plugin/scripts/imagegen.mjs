// 向图片接口发请求并保存图片。标准输入收一份 JSON，标准输出写一行 JSON：
// 成功是 { images, notes }，失败是 { error }。密钥只从标准输入进来，不会出现在输出里。
import { subscribe } from 'node:diagnostics_channel'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'

const CONFIGURE = '/plugin configure imagegen@imagegen'
const EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }
// Node 自带的 fetch 等响应最多 5 分钟，再长也没用。
const TIMING = { delays: [5_000, 10_000, 20_000, 30_000], queueLimit: 180_000, timeout: 300_000, reconnects: [1_000, 3_000] }

// 没连上接口时，Node 自带的 fetch 会在这个通道上通知。这时请求还没发出去，重发不会重复扣费。
let isUnreachable = false
subscribe('undici:client:connectError', () => { isUnreachable = true })

/** 原因已经写清楚、可以直接给用户看的失败。 */
class Problem extends Error {}

function imageType(data) {
  if (data.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

function apiRoot(raw) {
  if (!URL.canParse(raw) || !/^https?:$/.test(new URL(raw).protocol)) {
    throw new Problem(`接口地址「${raw}」不对，要以 https:// 开头，例如 https://image.example.com。执行 ${CONFIGURE} 修改。`)
  }
  return raw.trim().replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1'
}

/** 相对路径从会话的工作目录算起，插件就在那里启动这个脚本。 */
function resolvePath(file) {
  return path.resolve(file.replace(/^~(?=\/|$)/, homedir()))
}

function checkParams({ config, prompt, n, size, quality, output_path }) {
  if (/[^\x21-\x7e]/.test(config.apiKey.trim())) throw new Problem(`密钥里有空格、中文或全角字符，多半是粘贴时带进去的。执行 ${CONFIGURE} 重新填写。`)
  if (!prompt?.trim()) throw new Problem('缺少提示词。')
  if (!Number.isInteger(n) || n < 1 || n > 4) throw new Problem('一次只能出 1 到 4 张图。')
  if (!/^(auto|\d+x\d+)$/.test(size)) throw new Problem(`尺寸「${size}」写法不对，要写 auto 或 1536x1024 这样的「宽x高」。`)
  if (!['auto', 'low', 'medium', 'high'].includes(quality)) throw new Problem(`质量「${quality}」不对，只能是 auto、low、medium 或 high。`)
  if (output_path !== undefined && !/\.png$/i.test(output_path)) throw new Problem(`保存路径要以 .png 结尾，现在是「${output_path}」。`)
}

async function loadImage({ path: file, base64 }) {
  const name = file ?? '对话里的贴图'
  const data = base64 ? Buffer.from(base64, 'base64')
    : await readFile(resolvePath(file)).catch(e => { throw new Problem(`读不到输入图 ${file}（${e.code}）。`) })
  const type = imageType(data)
  if (!type) throw new Problem(`输入图 ${name} 的格式不支持，只支持 PNG、JPEG 和 WebP。`)
  return new Blob([data], { type })
}

/** 文件夹可能还不存在，所以检查离它最近的、已经存在的上级。 */
async function checkWritable(dir) {
  try {
    await access(dir, constants.W_OK)
    if (!(await stat(dir)).isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' })
  } catch (e) {
    if (e.code === 'ENOENT' && path.dirname(dir) !== dir) return checkWritable(path.dirname(dir))
    throw new Problem(`保存位置 ${dir} 写不进去（${e.code}）。`)
  }
}

async function request(root, { config, prompt, n, size, quality }, files, { timeout, reconnects }) {
  const fields = { model: config.model, prompt, n, size, quality }
  const headers = { Authorization: `Bearer ${config.apiKey}` }
  let body
  if (files.length) {
    body = new FormData()
    for (const [name, value] of Object.entries(fields)) body.append(name, String(value))
    for (const file of files) body.append('image', file, `image${EXTENSIONS[file.type]}`)
  } else {
    body = JSON.stringify(fields)
    headers['Content-Type'] = 'application/json'
  }
  for (let attempt = 0; ; attempt++) {
    isUnreachable = false
    try {
      const response = await fetch(`${root}/images/${files.length ? 'edits' : 'generations'}`,
        { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeout) })
      return { status: response.status, retryAfter: Number(response.headers.get('retry-after')), text: await response.text() }
    } catch (e) {
      const reason = e.cause?.code ?? e.cause?.message ?? e.message
      if (!isUnreachable) throw new Problem(`请求发出后${e.name === 'TimeoutError' ? '等太久没有结果' : '连接断了'}（${reason}）。接口可能已经出图，这次可能已经扣费。先告诉用户，由用户决定要不要再试。`)
      if (attempt === reconnects.length) throw new Problem(`连不上接口 ${root}（${reason}），试了 ${attempt + 1} 次。请求没有发出，没有扣费。`)
      await sleep(reconnects[attempt])
    }
  }
}

function parseImages(text) {
  try {
    return JSON.parse(text).data ?? []
  } catch {
    throw new Problem(`接口返回的不是 JSON，接口地址可能填错了，执行 ${CONFIGURE} 检查。`)
  }
}

function failure({ status, text }) {
  let error
  try { error = JSON.parse(text).error } catch {}
  const message = error?.message ?? text.slice(0, 300)
  if (status === 401) return new Problem(`密钥无效或已失效：${message}\n执行 ${CONFIGURE} 修改。`)
  if (status >= 300 && status < 400) return new Problem(`接口要求跳转到别的地址，没有跟随。接口地址可能填错了，执行 ${CONFIGURE} 检查。`)
  if (/quota|billing/i.test(`${error?.code} ${error?.type}`)) return new Problem(`接口额度不足：${message}`)
  if (status === 429) return Object.assign(new Problem(`接口一直繁忙，稍后再试：${message}`), { isBusy: true })
  return new Problem(`接口报错 ${status}：${message}`)
}

/** 接口回了话以后，只有「请求太多」会重试，那时接口还没开始出图；别的失败重试可能重复扣费。 */
async function generate(root, input, files) {
  const timing = { ...TIMING, ...input.timing }
  const { delays, queueLimit } = timing
  for (let attempt = 0, waited = 0; ; attempt++) {
    const reply = await request(root, input, files, timing)
    if (reply.status >= 200 && reply.status < 300) return parseImages(reply.text)
    const problem = failure(reply)
    const delay = reply.retryAfter > 0 ? reply.retryAfter * 1000 : delays[Math.min(attempt, delays.length - 1)]
    if (!problem.isBusy || waited + delay > queueLimit) throw problem
    await sleep(delay)
    waited += delay
  }
}

/** 文件已存在就换下一个后缀，不覆盖。 */
async function writeNew(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const { dir, name, ext } = path.parse(file)
  for (let version = 1; ; version++) {
    const target = version === 1 ? file : path.join(dir, `${name}-v${version}${ext}`)
    let handle
    try {
      handle = await open(target, 'wx')
    } catch (e) {
      if (e.code === 'EEXIST') continue
      throw e
    }
    try {
      await handle.writeFile(data)
      return target
    } catch (e) {
      await rm(target, { force: true })
      throw e
    } finally {
      await handle.close()
    }
  }
}

function defaultFile({ config, sessionId }) {
  const now = new Date()
  const two = value => String(value).padStart(2, '0')
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`
  return path.join(resolvePath(config.outputDir), sessionId,
    `${day}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.png`)
}

async function save(data, wanted, fallback, notes) {
  const mediaType = imageType(data)
  if (!mediaType) throw new Problem('接口返回的数据不是图片。')
  const withType = file => file.replace(/\.png$/i, EXTENSIONS[mediaType])
  if (mediaType !== 'image/png') notes.push(`接口返回的不是 PNG，按实际格式存成了 ${EXTENSIONS[mediaType]}。`)
  const saved = await writeNew(withType(wanted), data).catch(e => {
    if (wanted === fallback) throw e
    notes.push(`${wanted} 写入失败（${e.code}），改存到图片目录。`)
    return writeNew(withType(fallback), data)
  })
  const isPng = mediaType === 'image/png'
  return { path: saved, mediaType, size: data.length, ...(isPng && { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }) }
}

async function main(input) {
  const params = { ...input, n: input.n ?? 1, size: input.size ?? 'auto', quality: input.quality ?? input.config.quality }
  checkParams(params)
  const root = apiRoot(input.config.baseUrl)
  const files = await Promise.all((input.images ?? []).map(loadImage))
  const fallback = defaultFile(input)
  const wanted = input.output_path === undefined ? fallback : resolvePath(input.output_path)
  await checkWritable(path.dirname(wanted))

  const data = (await generate(root, params, files)).filter(item => item.b64_json)
  if (!data.length) throw new Problem('接口没有返回图片数据，可能不兼容，或者这次请求被拒绝了。')
  const images = [], notes = []
  for (const item of data) images.push(await save(Buffer.from(item.b64_json, 'base64'), wanted, fallback, notes))
  if (data.length < params.n) notes.push(`要了 ${params.n} 张，接口少了 ${params.n - data.length} 张。`)
  return { images, notes }
}

const input = JSON.parse(await text(process.stdin))
const output = await main(input).catch(e => ({ error: e instanceof Problem ? e.message : `出图脚本出错：${e.message}` }))
console.log(JSON.stringify(output).replaceAll(input.config.apiKey, '<密钥>'))
