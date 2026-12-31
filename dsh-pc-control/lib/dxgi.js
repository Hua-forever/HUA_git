/**
 * Parent side of the DXGI capture helper.
 *
 * The helper is a separate process because the COM calls behind Desktop
 * Duplication walk raw vtables: a mistake there takes down the process that
 * makes it, and that must never be the DSH host. This module spawns the helper,
 * enforces a deadline, parses the binary frame and remembers recent failures so
 * a broken setup does not pay the spawn cost on every screenshot.
 *
 * @module dsh-pc-control/dxgi
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveKoffiEntry } from './win32.js'

/** The helper script shipped next to this module. */
const CHILD_PATH = fileURLToPath(new URL('./dxgi-child.mjs', import.meta.url))

/** How long one capture may take before the helper is killed. */
const DEFAULT_TIMEOUT_MS = 4000

/** How long a remembered failure suppresses another attempt. */
const FAILURE_TTL_MS = 30_000

/** Cap on retained helper stderr, so a chatty failure cannot grow unbounded. */
const STDERR_LIMIT = 64 * 1024

/** Serializes captures: one helper at a time. */
let chain = Promise.resolve()

/** Last failed attempt, or null. */
let lastFailure = null

/**
 * Describe the remembered failure while it is still fresh.
 *
 * @returns `{ reason, stage, at }` or null.
 */
export function recentDxgiFailure() {
  if (lastFailure === null) return null
  if (Date.now() - lastFailure.at > FAILURE_TTL_MS) {
    lastFailure = null
    return null
  }
  return lastFailure
}

/**
 * Forget the remembered failure (tests, or an explicit retry).
 */
export function resetDxgiFailure() {
  lastFailure = null
}

/**
 * Build the error a caller should surface for one failed helper run.
 *
 * @param stage - failing step reported by the helper.
 * @param reason - human readable cause.
 * @returns Error with a short message.
 */
function helperError(stage, reason) {
  const error = new Error(stage === '' ? reason : `${stage}: ${reason}`)
  error.stage = stage
  return error
}

/**
 * Parse the helper's stderr into a stage and reason.
 *
 * @param text - collected stderr.
 * @returns `{ stage, reason }`.
 */
function parseFailure(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (!line.trim().startsWith('{')) continue
    try {
      const payload = JSON.parse(line)
      if (payload.ok === false && typeof payload.reason === 'string') {
        return { stage: typeof payload.stage === 'string' ? payload.stage : '', reason: payload.reason }
      }
    } catch {
      // Not the protocol line; keep looking.
    }
  }
  return { stage: '', reason: lines.length === 0 ? 'the helper produced no output' : lines[lines.length - 1].slice(0, 300) }
}

/**
 * Run the helper once and collect its stdout.
 *
 * @param area - `{x, y, width, height}` in virtual-screen pixels.
 * @param timeoutMs - deadline before the helper is killed.
 * @returns `{ pixels, meta }` where meta is the parsed header line.
 */
function runHelper(area, timeoutMs) {
  const helper = process.env.DSH_PC_CONTROL_DXGI_HELPER || CHILD_PATH
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(process.execPath, [helper], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          DSH_PC_CONTROL_KOFFI: resolveKoffiEntry(),
          DSH_PC_CONTROL_DXGI_ARGS: JSON.stringify({
            x: area.x,
            y: area.y,
            width: area.width,
            height: area.height,
            timeoutMs,
          }),
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(helperError('spawn', error instanceof Error ? error.message : String(error)))
      return
    }
    const stdout = []
    const stderr = []
    let stderrBytes = 0
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      callback(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Already gone.
      }
      finish(reject, helperError('timeout', `the capture helper did not answer within ${timeoutMs} ms`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= STDERR_LIMIT) return
      stderrBytes += chunk.length
      stderr.push(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish(reject, helperError('spawn', error.message))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (settled) return
      const collected = Buffer.concat(stdout)
      if (code !== 0) {
        const failure = parseFailure(Buffer.concat(stderr).toString('utf8'))
        finish(reject, helperError(failure.stage, failure.reason))
        return
      }
      const newline = collected.indexOf(0x0a)
      if (newline < 0) {
        finish(reject, helperError('protocol', 'the helper returned no header line'))
        return
      }
      let meta
      try {
        meta = JSON.parse(collected.subarray(0, newline).toString('utf8'))
      } catch {
        finish(reject, helperError('protocol', 'the helper header is not valid JSON'))
        return
      }
      const pixels = collected.subarray(newline + 1)
      const expected = meta.width * meta.height * 4
      if (!Number.isInteger(meta.width) || !Number.isInteger(meta.height) || pixels.length !== expected) {
        finish(reject, helperError('protocol', `the helper returned ${pixels.length} bytes for a ${meta.width}x${meta.height} frame`))
        return
      }
      finish(resolve, { pixels, meta })
    })
  })
}

/**
 * Capture one region through the DXGI helper.
 *
 * Captures are serialized: the helper is short-lived, but two of them reading
 * the desktop at once only wastes time.
 *
 * @param area - `{x, y, width, height}` in virtual-screen pixels.
 * @param options - `timeoutMs` deadline for one attempt.
 * @returns `{ bgra, width, height, backend, note, ms }`.
 */
export async function captureWithDxgi(area, options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const run = async () => {
    if (process.env.DSH_PC_CONTROL_DXGI_FORCE_FAIL === '1') {
      throw helperError('forced', 'the DXGI backend was disabled for testing')
    }
    try {
      const { pixels, meta } = await runHelper(area, timeoutMs)
      return {
        bgra: pixels,
        width: meta.width,
        height: meta.height,
        backend: 'dxgi',
        note: meta.protected === true ? 'protected content was masked by the driver' : undefined,
        ms: meta.ms,
      }
    } catch (error) {
      lastFailure = { reason: error instanceof Error ? error.message : String(error), at: Date.now() }
      throw error
    }
  }
  const queued = chain.then(run, run)
  chain = queued.catch(() => {})
  return queued
}
