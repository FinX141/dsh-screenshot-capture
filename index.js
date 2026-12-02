/**
 * Screenshot to composer — Host half.
 *
 * Serves one authenticated route that runs the Windows region picker and returns
 * the cropped PNG bytes. `capture.ps1` keeps the screenshot in memory: the
 * bitmap, the crop and the PNG encoding all happen inside that process, and only
 * the response body leaves it.
 *
 * The route is registered on the shared `/api` fetch handler, so a request from
 * the page is admitted by the same signed browser credential as every other API
 * call. Nothing is written to disk.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

/** Exact path the browser half posts to. */
export const ROUTE = '/api/screenshot-capture/region'

/** Window title suffix identifying the application window to minimize during the pick. */
const WINDOW_MARKER = 'DeepSeek Harness'

/** Instruction line the native picker draws at the top of the screen. */
const HINTS = {
  zh: '拖动选择区域 · Esc 或右键取消',
  en: 'Drag to select · Esc or right-click to cancel',
}

/** @param locale - request locale tag. @returns the picker's hint line. */
function hintFor(locale) {
  return String(locale ?? '').trim().toLowerCase().startsWith('zh') ? HINTS.zh : HINTS.en
}

/** PNG signature every returned capture must carry. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** The helper's own picker timeout, with room for startup and PNG encoding. */
const SELECTION_TIMEOUT_MS = 120_000
const HELPER_TIMEOUT_MS = SELECTION_TIMEOUT_MS + 30_000
const MAX_OUTPUT_BYTES = 96 * 1024 * 1024

const HERE = dirname(fileURLToPath(import.meta.url))
const HELPER_SCRIPT = join(HERE, 'capture.ps1')

/**
 * PowerShell hosts that can run the picker, most capable first.
 * @returns command names or absolute paths, in attempt order.
 */
function powerShellCandidates() {
  const candidates = []
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0 && !candidates.includes(value)) candidates.push(value)
  }
  const programFiles = process.env.ProgramFiles
  const systemRoot = process.env.SystemRoot ?? process.env.windir
  push('pwsh.exe')
  if (programFiles !== undefined) {
    push(join(programFiles, 'PowerShell', '7', 'pwsh.exe'))
    push(join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'))
  }
  push('powershell.exe')
  if (systemRoot !== undefined) push(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  // Skip absolute candidates the installation does not have; bare names resolve on PATH.
  return candidates.filter(candidate => !candidate.includes('\\') || existsSync(candidate))
}

/**
 * Read the helper's single JSON result line.
 * @param stdout - everything the helper printed.
 * @returns the parsed result, or undefined when no line carries one.
 */
export function parseHelperResult(stdout) {
  const lines = stdout.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const value = JSON.parse(line)
      if (value !== null && typeof value === 'object' && typeof value.ok === 'boolean') return value
    } catch {
      // A partial or non-result line; keep looking.
    }
  }
  return undefined
}

/**
 * Base command line shared by a capture and the post-kill restore.
 * @param extraArguments - switches appended after the shared arguments.
 * @returns argv for the PowerShell host.
 */
function helperArguments(extraArguments) {
  return [
    '-NoProfile',
    '-Sta',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    HELPER_SCRIPT,
    '-WindowTitleSuffix',
    WINDOW_MARKER,
    ...extraArguments,
  ]
}

/**
 * A killed helper cannot restore the window it minimized, so a detached,
 * fire-and-forget helper brings the application back to the screen.
 */
function restoreWindowBestEffort() {
  const [executable] = powerShellCandidates()
  if (executable === undefined) return
  try {
    const child = spawn(executable, helperArguments(['-RestoreOnly']), {
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    // Best effort: a failure here only leaves the window where the user left it.
  }
}

/**
 * Run one helper process to completion.
 * @param executable - PowerShell command or path.
 * @param extraArguments - verification-only switches appended to the command line.
 * @returns the collected output; a spawn failure carries `code`.
 */
function runHelper(executable, extraArguments) {
  return new Promise((resolve) => {
    const argumentsListed = helperArguments(['-TimeoutMs', String(SELECTION_TIMEOUT_MS), ...extraArguments])
    let child
    try {
      child = spawn(executable, argumentsListed, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ failure: error })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill()
      restoreWindowBestEffort()
      finish({ failure: new Error('the region picker did not finish in time') })
    }, HELPER_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_BYTES) {
        child.kill()
        restoreWindowBestEffort()
        finish({ failure: new Error('the screenshot was too large to return') })
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    child.on('error', (error) => finish({ failure: error }))
    child.on('close', (exitCode) => finish({ stdout, stderr, exitCode }))
  })
}

/**
 * Capture one user-chosen screen region.
 * @param options - picker switches; the route supplies only `hint`.
 * @returns the cropped PNG, a cancel, or a failure with its reason.
 */
export async function runRegionCapture(options = {}) {
  if (process.platform !== 'win32') {
    return { status: 'failed', message: 'region capture is available on Windows only' }
  }
  const extraArguments = []
  if (typeof options.hint === 'string' && options.hint.length > 0) extraArguments.push('-Hint', options.hint)
  if (options.noMinimize === true) extraArguments.push('-NoMinimize')
  if (typeof options.autoSelect === 'string' && options.autoSelect.length > 0) {
    extraArguments.push('-AutoSelect', options.autoSelect)
  }
  const attempts = []
  for (const executable of powerShellCandidates()) {
    const attempt = await runHelper(executable, extraArguments)
    if (attempt.failure !== undefined) {
      attempts.push(`${executable}: ${attempt.failure.message}`)
      if (attempt.failure.code === 'ENOENT') continue
      return { status: 'failed', message: attempt.failure.message }
    }
    const result = parseHelperResult(attempt.stdout)
    if (result === undefined) {
      attempts.push(`${executable}: exit ${String(attempt.exitCode)} ${attempt.stderr.slice(-600)}`.trim())
      // The interpreter ran but produced no result line: retrying another host cannot help.
      if (attempt.exitCode === 0) continue
      return { status: 'failed', message: attempts.join(' | ') }
    }
    if (result.ok !== true) {
      return { status: 'failed', message: typeof result.error === 'string' ? result.error : 'the region picker failed' }
    }
    if (result.cancelled === true) return { status: 'cancelled' }
    if (typeof result.png !== 'string' || result.png.length === 0) {
      return { status: 'failed', message: 'the region picker returned no image' }
    }
    const png = Buffer.from(result.png, 'base64')
    const valid = png.byteLength > PNG_SIGNATURE.length
      && PNG_SIGNATURE.every((byte, index) => png[index] === byte)
    if (!valid) return { status: 'failed', message: 'the region picker returned a damaged image' }
    return {
      status: 'ok',
      png,
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
    }
  }
  return { status: 'failed', message: attempts.join(' | ') }
}

/**
 * Serialize captures so a second request never opens a second picker.
 */
let active = null

/**
 * @param logger - host logger for diagnostics.
 * @returns the capture operation, one at a time, with the picker hint of the caller's locale.
 */
function createCaptureGate(logger) {
  return async (hint) => {
    if (active !== null) return { status: 'busy' }
    const running = runRegionCapture({ hint }).finally(() => {
      active = null
    })
    active = running
    try {
      return await running
    } catch (error) {
      logger?.warn?.(`screenshot-capture: ${error instanceof Error ? error.message : String(error)}`)
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * Build the route handler for one capture operation.
 * @param capture - serialized capture operation.
 * @returns the authenticated fetch handler.
 */
function createRouteHandler(capture) {
  return async (request) => {
    if (request.method !== 'POST') {
      return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } })
    }
    const locale = request.headers.get('x-dsh-locale') ?? request.headers.get('accept-language') ?? ''
    const result = await capture(hintFor(locale))
    if (result.status === 'ok') {
      return new Response(result.png, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(result.png.byteLength),
          'cache-control': 'no-store',
          'x-image-width': String(result.width),
          'x-image-height': String(result.height),
        },
      })
    }
    if (result.status === 'cancelled') return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
    if (result.status === 'busy') {
      return new Response(JSON.stringify({ message: 'a screenshot is already being taken' }), {
        status: 409,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }
    return new Response(JSON.stringify({ message: result.message }), {
      status: 502,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }
}

export const inject = ['connection']

/** @param ctx - host plugin context. */
export function apply(ctx) {
  const capture = createCaptureGate(ctx.logger)
  const handler = createRouteHandler(capture)
  ctx.effect(
    () => ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handler,
    }),
    'screenshot-capture: region route',
  )
  // A capture in flight during unload must not outlive the registration; the
  // helper process is independent, so only the response is abandoned.
  ctx.effect(() => () => {
    active = null
  }, 'screenshot-capture: capture state')
}
