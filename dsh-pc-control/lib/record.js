/**
 * Record what the person does at the keyboard and mouse, then replay it.
 *
 * Recording samples the system input state on a timer instead of hooking the
 * input queue: hooks need a message loop on the installing thread, while
 * `GetAsyncKeyState` and `GetCursorPos` need nothing but a thread. The price is
 * that a tap shorter than the sampling interval can be missed, and that the
 * mouse wheel is invisible to this API, so scripts do not contain scrolling.
 * Everything else — keys, modifiers, mouse buttons, pointer motion — is
 * captured with real timestamps and can be replayed through the same injection
 * layer the other tools use.
 *
 * Scripts are JSON files in a directory under `$DSH_HOME` so they survive a
 * plugin reinstall:
 *
 *   {"format":1,"name":"daily","createdAt":"…","durationMs":1234,
 *    "screen":{"width":1680,"height":1050},
 *    "events":[{"t":0,"k":"m","x":10,"y":20},{"t":30,"k":"b","b":"left","d":1,…}]}
 *
 * `k` is `m` (move), `b` (button) or `k` (key); `t` is milliseconds since the
 * start of the recording.
 *
 * @module dsh-pc-control/record
 */

import { constants as fsConstants } from 'node:fs'
import { accessSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  assertControlAvailable,
  buildKeyEvent,
  buildMouseButtonEvent,
  dispatchInput,
  moveCursorTo,
  withInputLock,
} from './input.js'
import { cursorPosition, keyState, screenMetrics, win32 } from './win32.js'
import { sleep } from './util.js'

/** Highest and lowest replay speed accepted by `pc_script run`. */
export const REPLAY_SPEED = { min: 0.25, max: 4 }

/** Longest recording accepted before it stops itself. */
const MAX_RECORD_MS = 10 * 60 * 1000

/** Most events one recording keeps; past this the recording stops itself. */
const MAX_EVENTS = 50_000

/** Mouse virtual keys that report the button state. */
const BUTTON_VKS = {
  left: 0x01,
  right: 0x02,
  middle: 0x04,
}

/** Virtual keys sampled while recording, in reporting order. */
const TRACKED_KEYS = Object.freeze([
  // letters and digits
  ...Array.from({ length: 26 }, (_, index) => 0x41 + index),
  ...Array.from({ length: 10 }, (_, index) => 0x30 + index),
  // modifiers
  0x10, 0x11, 0x12, 0x5b, 0x5c,
  // whitespace and editing
  0x08, 0x09, 0x0d, 0x1b, 0x20, 0x2d, 0x2e,
  // navigation and function keys
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x90,
  ...Array.from({ length: 12 }, (_, index) => 0x70 + index),
  // OEM punctuation
  0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf, 0xc0, 0xdb, 0xdc, 0xdd, 0xde,
])

/** Virtual keys whose scan code is an extended key. */
const EXTENDED = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
  0x2c, 0x2d, 0x2e, 0x2f, 0x90, 0x5b, 0x5c, 0x5d, 0xa3, 0xa5, 0x6f,
])

/** Active recording, or null while idle. */
let recording = null

/**
 * Directory holding script files.
 * @returns absolute path, created on demand.
 */
export function scriptsDirectory() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  const directory = join(home, 'pc-control', 'scripts')
  mkdirSync(directory, { recursive: true })
  return directory
}

/**
 * Reject names that could escape the script directory.
 * @param name - caller-supplied script name.
 * @returns the trimmed name.
 */
export function sanitizeScriptName(name) {
  if (typeof name !== 'string') throw new Error('script name must be text')
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('script name must not be empty')
  if (trimmed.length > 60) throw new Error('script name must be at most 60 characters')
  if (/[\\/:*?"<>|]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error('script name must not contain a path separator or a reserved character')
  }
  return trimmed
}

/**
 * Absolute path of one script, refusing anything outside the directory.
 * @param name - script name.
 * @returns absolute file path.
 */
function scriptPath(name) {
  const directory = scriptsDirectory()
  const file = resolve(join(directory, `${sanitizeScriptName(name)}.json`))
  if (!file.startsWith(resolve(directory))) throw new Error('script path escapes the script directory')
  return file
}

/** Scan code for a virtual key, or 0 when the layout has none. */
function scanOf(vk) {
  try {
    return win32().call.MapVirtualKeyW(vk, 0) & 0xff
  } catch {
    return 0
  }
}

/**
 * Start sampling input into a new recording.
 *
 * @param options - recording options.
 * @param options.name - script name written on stop.
 * @param options.sampleMs - sampling interval in milliseconds.
 * @returns status summary.
 */
export function startRecording(options) {
  if (recording !== null) {
    throw new Error(`already recording "${recording.name}" since ${recording.startedAt}; stop it first`)
  }
  const name = sanitizeScriptName(options.name)
  const sampleMs = Math.min(100, Math.max(2, Math.round(options.sampleMs ?? 10)))
  const metrics = screenMetrics()
  const position = cursorPosition()
  const state = {
    name,
    sampleMs,
    startedAt: new Date().toISOString(),
    started: Date.now(),
    screen: {
      x: metrics.virtual.x,
      y: metrics.virtual.y,
      width: metrics.virtual.width,
      height: metrics.virtual.height,
      monitors: metrics.monitorCount,
    },
    events: [],
    timer: null,
    lastX: position.x,
    lastY: position.y,
    buttons: { left: false, right: false, middle: false },
    keys: new Map(),
    stopped: null,
  }
  const sample = () => {
    if (recording !== state) return
    try {
      tick(state)
    } catch {
      // A desktop that vanishes mid-recording ends the recording, not the app.
      try {
        stopRecording()
      } catch {
        cancelRecordingIfActive()
      }
    }
  }
  state.timer = setInterval(sample, sampleMs)
  if (typeof state.timer.unref === 'function') state.timer.unref()
  recording = state
  return {
    recording: true,
    name,
    sampleMs,
    screen: state.screen,
    instructions: 'Drive the desktop normally; call pc_record with action "stop" to save, or "cancel" to discard.',
  }
}

/**
 * Sample one frame of input state.
 * @param state - active recording.
 */
function tick(state) {
  const elapsed = Date.now() - state.started
  const list = state.events
  if (elapsed > MAX_RECORD_MS || list.length >= MAX_EVENTS) {
    stopRecording()
    return
  }
  const position = cursorPosition()
  if (position.x !== state.lastX || position.y !== state.lastY) {
    list.push({ t: elapsed, k: 'm', x: position.x, y: position.y })
    state.lastX = position.x
    state.lastY = position.y
  }
  for (const [button, vk] of Object.entries(BUTTON_VKS)) {
    const down = (keyState(vk) & 0x8000) !== 0
    if (down !== state.buttons[button]) {
      state.buttons[button] = down
      list.push({ t: elapsed, k: 'b', b: button, d: down ? 1 : 0, x: position.x, y: position.y })
    }
  }
  for (const vk of TRACKED_KEYS) {
    const down = (keyState(vk) & 0x8000) !== 0
    if (down === (state.keys.get(vk) === true)) continue
    if (down) state.keys.set(vk, true)
    else state.keys.delete(vk)
    const event = { t: elapsed, k: 'k', vk, scan: scanOf(vk), d: down ? 1 : 0 }
    if (EXTENDED.has(vk)) event.ext = true
    list.push(event)
  }
}

/**
 * Stop the active recording and write the script.
 * @returns script summary.
 */
export function stopRecording() {
  const state = recording
  if (state === null) throw new Error('not recording')
  recording = null
  if (state.timer !== null) {
    clearInterval(state.timer)
    state.timer = null
  }
  const durationMs = Date.now() - state.started
  if (state.events.length === 0) {
    throw new Error('the recording captured no input; nothing to save')
  }
  const script = {
    format: 1,
    name: state.name,
    createdAt: state.startedAt,
    durationMs,
    sampleMs: state.sampleMs,
    screen: state.screen,
    events: state.events,
  }
  const file = scriptPath(state.name)
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(script)}\n`, 'utf8')
  renameSync(temporary, file)
  return {
    saved: true,
    name: state.name,
    events: script.events.length,
    durationMs,
    path: file,
  }
}

/**
 * Stop and discard the active recording.
 * @returns status summary.
 */
export function cancelRecording() {
  const state = recording
  if (state === null) throw new Error('not recording')
  recording = null
  if (state.timer !== null) {
    clearInterval(state.timer)
    state.timer = null
  }
  return { cancelled: true, name: state.name, events: state.events.length, durationMs: Date.now() - state.started }
}

/**
 * Drop the active recording without saving it, if there is one.
 * Used by plugin teardown, where a throw would abort the unload.
 *
 * @returns true when a recording was dropped.
 */
export function cancelRecordingIfActive() {
  const state = recording
  if (state === null) return false
  recording = null
  if (state.timer !== null) {
    clearInterval(state.timer)
    state.timer = null
  }
  return true
}

/**
 * Describe the recording in progress, if any.
 * @returns status summary.
 */
export function recordingStatus() {
  if (recording === null) return { recording: false }
  return {
    recording: true,
    name: recording.name,
    events: recording.events.length,
    elapsedMs: Date.now() - recording.started,
    sampleMs: recording.sampleMs,
  }
}

/**
 * Read one script from disk, validating the parts replay depends on.
 * @param name - script name.
 * @returns parsed script.
 */
export function loadScript(name) {
  const file = scriptPath(name)
  let text
  try {
    accessSync(file, fsConstants.R_OK)
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`no script named "${sanitizeScriptName(name)}" in ${scriptsDirectory()}`)
  }
  let script
  try {
    script = JSON.parse(text)
  } catch {
    throw new Error(`script "${name}" is not valid JSON`)
  }
  if (script === null || typeof script !== 'object' || script.format !== 1 || !Array.isArray(script.events)) {
    throw new Error(`script "${name}" is not a pc-control recording (format 1)`)
  }
  for (const event of script.events) {
    if (event === null || typeof event !== 'object' || !['m', 'b', 'k'].includes(event.k)) {
      throw new Error(`script "${name}" contains an unknown event`)
    }
    if (typeof event.t !== 'number' || event.t < 0) throw new Error(`script "${name}" contains an invalid timestamp`)
  }
  return script
}

/**
 * List available scripts with their size and shape.
 * @returns script summaries, newest first.
 */
export function listScripts() {
  const directory = scriptsDirectory()
  const summaries = []
  for (const entry of readdirSync(directory)) {
    if (!entry.endsWith('.json')) continue
    const file = join(directory, entry)
    try {
      const script = JSON.parse(readFileSync(file, 'utf8'))
      if (script === null || typeof script !== 'object' || !Array.isArray(script.events)) continue
      summaries.push({
        name: typeof script.name === 'string' ? script.name : entry.slice(0, -5),
        createdAt: typeof script.createdAt === 'string' ? script.createdAt : '',
        durationMs: typeof script.durationMs === 'number' ? script.durationMs : 0,
        events: script.events.length,
        bytes: readFileSync(file).length,
      })
    } catch {
      // A half-written or hand-edited file is skipped, not fatal.
    }
  }
  summaries.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  return { directory, scripts: summaries }
}

/**
 * Delete one script.
 * @param name - script name.
 * @returns status summary.
 */
export function deleteScript(name) {
  const file = scriptPath(name)
  unlinkSync(file)
  return { deleted: true, name: sanitizeScriptName(name) }
}

/**
 * Replay one script through the real input pipeline.
 *
 * The whole replay holds the input lock, so it cannot interleave with another
 * tool, and every event is preceded by a takeover check. Whatever is still
 * held when the replay ends — normally, by an error, or by a cancellation — is
 * released in the `finally` path.
 *
 * @param name - script name.
 * @param options - replay options.
 * @param options.speed - multiplier; 1 replays at the recorded pace.
 * @returns replay summary.
 */
export async function replayScript(name, options = {}) {
  const script = loadScript(name)
  const speed = Math.min(REPLAY_SPEED.max, Math.max(REPLAY_SPEED.min, Number(options.speed) || 1))
  const lastT = script.events.length === 0 ? 0 : script.events[script.events.length - 1].t
  if (lastT / speed > MAX_RECORD_MS) {
    throw new Error(`replaying "${name}" at speed ${speed} would take longer than 10 minutes`)
  }
  const started = Date.now()
  const heldKeys = new Map()
  let heldButton = null
  let sent = 0
  try {
    return await withInputLock(async () => {
      try {
        let cursor = null
        for (const event of script.events) {
          const target = event.t / speed
          const wait = target - (Date.now() - started)
          if (wait > 0) await sleep(wait)
          assertControlAvailable()
          if (event.k === 'm') {
            await moveCursorTo(event.x, event.y)
            cursor = { x: event.x, y: event.y }
            continue
          }
          if (event.k === 'b') {
            if (event.d === 1 && Number.isInteger(event.x) && Number.isInteger(event.y)) {
              if (cursor === null || cursor.x !== event.x || cursor.y !== event.y) {
                await moveCursorTo(event.x, event.y)
                cursor = { x: event.x, y: event.y }
              }
            }
            const up = event.d === 0
            dispatchInput([buildMouseButtonEvent(event.b, up)])
            heldButton = up ? null : event.b
            sent += 1
            continue
          }
          const up = event.d === 0
          dispatchInput([buildKeyEvent(event.vk, event.scan ?? 0, up, event.ext === true)])
          if (up) heldKeys.delete(event.vk)
          else heldKeys.set(event.vk, event.scan ?? 0)
          sent += 1
        }
        return { replayed: true, name: script.name ?? name, events: sent, speed, elapsedMs: Date.now() - started }
      } finally {
        const releases = []
        for (const [vk, scan] of heldKeys) releases.push(buildKeyEvent(vk, scan, true, EXTENDED.has(vk)))
        if (heldButton !== null) releases.push(buildMouseButtonEvent(heldButton, true))
        if (releases.length > 0) {
          try {
            dispatchInput(releases)
          } catch {
            // The forced release is best-effort; the OS also releases on focus loss.
          }
        }
      }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`replay of "${sanitizeScriptName(name)}" stopped after ${sent} events: ${message}`)
  }
}
