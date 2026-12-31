/**
 * Mouse and keyboard injection on top of `SendInput`.
 *
 * Every event goes through the system input pipeline, so the desktop reacts
 * exactly as it does to a person. Three details matter for games and for
 * correctness:
 *  - absolute mouse positions are normalized to the virtual desktop, because
 *    relative motion is pointer-accelerated and cannot hit a pixel;
 *  - keys are sent as scan codes, because raw-input consumers read scan codes;
 *  - text is sent as Unicode input, one UTF-16 code unit per event.
 *
 * All mutations of the input state are serialized and every failure path
 * releases whatever is held, so a broken call never leaves a stuck key.
 *
 * @module dsh-pc-control/input
 */
import { INPUT_SIZE, cursorPosition, foregroundWindow, keyState, platformSupported, screenMetrics, sendInput, win32 } from './win32.js'
import { createTakeoverWatcher } from './takeover.js'
import { sleep } from './util.js'

/** MOUSEEVENTF_* */
const MOUSE_MOVE = 0x0001
const MOUSE_LEFT_DOWN = 0x0002
const MOUSE_LEFT_UP = 0x0004
const MOUSE_RIGHT_DOWN = 0x0008
const MOUSE_RIGHT_UP = 0x0010
const MOUSE_MIDDLE_DOWN = 0x0020
const MOUSE_MIDDLE_UP = 0x0040
const MOUSE_WHEEL = 0x0800
const MOUSE_HWHEEL = 0x0100
const MOUSE_ABSOLUTE = 0x8000
const MOUSE_VIRTUAL_DESKTOP = 0x4000

/** KEYEVENTF_* */
const KEY_EXTENDED = 0x0001
const KEY_UP = 0x0002
const KEY_UNICODE = 0x0004
const KEY_SCANCODE = 0x0008

/** Wheel delta of one notch. */
const WHEEL_DELTA = 120

/** Mouse button names and their event flags. */
const BUTTONS = {
  left: { down: MOUSE_LEFT_DOWN, up: MOUSE_LEFT_UP },
  right: { down: MOUSE_RIGHT_DOWN, up: MOUSE_RIGHT_UP },
  middle: { down: MOUSE_MIDDLE_DOWN, up: MOUSE_MIDDLE_UP },
}

/** Named virtual-key codes accepted by `pc_key`. */
const NAMED_KEYS = {
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  ins: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  'page-up': 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  'page-down': 0x22,
  pgdn: 0x22,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  escape: 0x1b,
  esc: 0x1b,
  shift: 0x10,
  lshift: 0xa0,
  rshift: 0xa1,
  ctrl: 0x11,
  control: 0x11,
  lctrl: 0xa2,
  rctrl: 0xa3,
  alt: 0x12,
  lalt: 0xa4,
  ralt: 0xa5,
  win: 0x5b,
  lwin: 0x5b,
  rwin: 0x5c,
  capslock: 0x14,
  numlock: 0x90,
  scrolllock: 0x91,
  printscreen: 0x2c,
  pause: 0x13,
  apps: 0x5d,
  menu: 0x5d,
  plus: 0xbb,
  minus: 0xbd,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  backslash: 0xdc,
  semicolon: 0xba,
  quote: 0xde,
  bracketleft: 0xdb,
  bracketright: 0xdd,
  grave: 0xc0,
}

/** Virtual keys whose scan codes carry KEYEVENTF_EXTENDEDKEY. */
const EXTENDED_KEYS = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, // page/arrow cluster
  0x2c, 0x2d, 0x2e, 0x2f, 0x90, 0x5b, 0x5c, 0x5d, 0xa3, 0xa5, 0x6f, 0x90,
])

/** Mouse button currently held down by this plugin, or null. */
let heldButton = null

/** Keyboard keys currently held down by this plugin: vk -> scan code. */
const heldKeys = new Map()

/** Tail of the input operation queue. */
let queueTail = Promise.resolve()

/** How often the takeover signals are sampled while an operation runs. */
const WATCH_INTERVAL_MS = 40

/** Virtual-key code of Alt, the keyboard escape hatch. */
const VK_ALT = 0x12

/** Watches the pointer and Alt key for signs that the person took over. */
const takeover = createTakeoverWatcher()

/** Timer sampling the takeover signals, or null while idle. */
let watchTimer = null

/**
 * Pointer position right before the last requested move. Comparing against it
 * tells a failed injection (the pointer never left its old spot) apart from a
 * person grabbing the pointer mid-flight.
 */
let lastMoveOrigin = null

/**
 * Depth of nested "the plugin is moving input right now" regions. Samples are
 * ignored there, so the plugin's own motion never looks like a takeover.
 */
let suppressSampling = 0

/** Until when Alt events came from this plugin, so its own taps are ignored. */
let selfAltUntil = 0

/**
 * Apply takeover settings from the plugin configuration.
 * @param options - `distancePx` and `altTaps`; zero disables a signal.
 */
export function configureTakeover(options = {}) {
  takeover.configure({ distancePx: options.distancePx, altTaps: options.altTaps })
}

/**
 * Clear a cancellation, so the next action starts from a clean slate.
 */
export function clearTakeover() {
  takeover.reset()
}

/**
 * The cancellation record, or null while the model is still in control.
 * @returns `{ reason, at, message }` or null.
 */
export function controlCancelled() {
  return takeover.cancelled
}

/**
 * Throw when a person took control, stopping the running action at its next
 * checkpoint. Every failure path then releases held input.
 */
export function assertControlAvailable() {
  const cancelled = takeover.cancelled
  if (cancelled !== null) throw new Error(cancelled.message)
}

/** Stop sampling and release everything after the person took over. */
function onTakeover() {
  stopWatching()
  releaseAll()
}

/** Sample the pointer and Alt state once. */
function sampleTakeover() {
  if (suppressSampling > 0) return
  const now = Date.now()
  // Alt held or just tapped by this plugin is not a user tap.
  const altIsOurs = now < selfAltUntil || heldKeys.has(VK_ALT)
  if (!altIsOurs && (keyState(VK_ALT) & 0x0001) !== 0) {
    // A fresh press since the previous sample: count one tap, even if the key is
    // already back up (people tap faster than the sampling interval).
    if (takeover.sampleAlt(true, now) !== null) return onTakeover()
    takeover.sampleAlt(false, now)
  }
  return takeover.sampleCursor(cursorPosition(), now) === null ? undefined : onTakeover()
}

/** Start sampling takeover signals, remembering where we moved the pointer. */
function startWatching() {
  if (watchTimer !== null || !platformSupported()) return
  try {
    takeover.markExpected(cursorPosition())
  } catch {
    // A missing desktop is reported by the operation itself.
  }
  watchTimer = setInterval(() => {
    try {
      sampleTakeover()
    } catch {
      // The desktop can vanish mid-operation; the next tick retries.
    }
  }, WATCH_INTERVAL_MS)
  if (typeof watchTimer.unref === 'function') watchTimer.unref()
}

/** Stop sampling takeover signals. */
function stopWatching() {
  if (watchTimer === null) return
  clearInterval(watchTimer)
  watchTimer = null
}

/**
 * Run an operation with exclusive access to the input queue.
 * @param operation - async work that injects input.
 * @returns The operation's result.
 */
export async function withInputLock(operation) {
  const previous = queueTail
  let release = () => {}
  queueTail = new Promise((resolve) => {
    release = resolve
  })
  await previous
  try {
    assertControlAvailable()
    startWatching()
    return await operation()
  } catch (error) {
    // A failed move is often the person grabbing the pointer: sample once more so
    // the model learns why, not just that the cursor missed. Do not do this for
    // other failures: when SendInput itself is filtered (an elevated foreground
    // window), the pointer never reaches its target, and treating that as a user
    // move would hide the real cause behind a takeover message.
    const missedCursor = error instanceof Error && error.message.startsWith('the cursor did not reach')
    if (missedCursor) {
      // If the pointer never left where it started, our own move was refused
      // rather than overridden by a person: report that plainly and clear the
      // watcher so the failed jump is not remembered as user movement.
      let current = null
      try {
        current = cursorPosition()
      } catch {
        current = null
      }
      const origin = lastMoveOrigin
      const movedFromOrigin = origin === null || current === null
        ? Number.POSITIVE_INFINITY
        : Math.hypot(current.x - origin.x, current.y - origin.y)
      if (movedFromOrigin <= 2) {
        takeover.reset()
        let who = 'the foreground window'
        try {
          const foreground = foregroundWindow()
          if (foreground !== null) who = `"${foreground.title}" (${foreground.process || 'unknown'})`
        } catch {
          // Naming the window is a bonus, not a requirement.
        }
        throw new Error(`the pointer could not be moved: Windows dropped the synthetic input. ${who} probably runs elevated (UIPI) or the desktop is locked — focus a normal window, use a command-line path instead, or run DSH elevated.`)
      }
      try {
        sampleTakeover()
      } catch {
        // The desktop can be gone; the original error is more useful.
      }
    }
    if (missedCursor && takeover.cancelled !== null) throw new Error(takeover.cancelled.message)
    throw error
  } finally {
    stopWatching()
    release()
  }
}

/**
 * Build one INPUT struct carrying a mouse event.
 * @param flags - MOUSEEVENTF_* flags.
 * @param dx - absolute normalized x or relative delta.
 * @param dy - absolute normalized y or relative delta.
 * @param data - wheel delta or button data.
 * @returns 40-byte INPUT buffer.
 */
function mouseInput(flags, dx = 0, dy = 0, data = 0) {
  const buffer = Buffer.alloc(INPUT_SIZE)
  buffer.writeUInt32LE(0, 0) // INPUT_MOUSE
  buffer.writeInt32LE(dx, 8)
  buffer.writeInt32LE(dy, 12)
  buffer.writeInt32LE(data, 16)
  buffer.writeUInt32LE(flags, 20)
  return buffer
}

/**
 * Build one INPUT struct carrying a keyboard event.
 * @param vk - virtual key code (0 for Unicode-only events).
 * @param scan - scan code or UTF-16 code unit.
 * @param flags - KEYEVENTF_* flags.
 * @returns 40-byte INPUT buffer.
 */
function keyInput(vk, scan, flags) {
  const buffer = Buffer.alloc(INPUT_SIZE)
  buffer.writeUInt32LE(1, 0) // INPUT_KEYBOARD
  buffer.writeUInt16LE(vk, 8)
  buffer.writeUInt16LE(scan, 10)
  buffer.writeUInt32LE(flags, 12)
  return buffer
}

/**
 * Send prepared events and report a blocked injection clearly.
 * @param events - INPUT buffers to queue in order.
 * @returns Number of accepted events.
 */
function dispatch(events) {
  if (events.length === 0) return 0
  const payload = Buffer.concat(events)
  suppressSampling += 1
  let accepted
  try {
    accepted = sendInput(payload)
  } finally {
    suppressSampling -= 1
  }
  if (accepted !== events.length) {
    throw new Error(`SendInput accepted ${accepted} of ${events.length} events; the foreground window probably runs elevated and blocks synthetic input`)
  }
  return accepted
}

/**
 * Build one mouse button event for replay.
 *
 * Replay drives the pipeline from recorded timestamps instead of the tools'
 * press-and-release helpers, so it needs the raw builders. The state the plugin
 * tracks for `releaseAll` is owned by the caller; these builders do not touch it.
 *
 * @param button - `left`, `right` or `middle`.
 * @param up - build the release instead of the press.
 * @returns 40-byte INPUT buffer.
 */
export function buildMouseButtonEvent(button, up) {
  const flags = BUTTONS[button]
  if (flags === undefined) throw new Error(`unknown mouse button "${button}"`)
  return mouseInput(up ? flags.up : flags.down)
}

/**
 * Build one keyboard event from a recorded scan code.
 * @param vk - virtual-key code.
 * @param scan - scan code captured when the key was pressed.
 * @param up - build the release instead of the press.
 * @param extended - whether the original event carried the extended flag.
 * @returns 40-byte INPUT buffer.
 */
export function buildKeyEvent(vk, scan, up, extended) {
  if (vk === VK_ALT) selfAltUntil = Date.now() + 250
  const flags = KEY_SCANCODE | (up ? KEY_UP : 0) | (extended ? KEY_EXTENDED : 0)
  return keyInput(vk, scan & 0xff, flags)
}

/**
 * Queue prebuilt INPUT buffers.
 * @param buffers - INPUT buffers, in order.
 * @returns Number of accepted events.
 */
export function dispatchInput(buffers) {
  return dispatch(buffers)
}

/**
 * Assert a point lies inside the virtual desktop.
 * @param x - screen x in pixels.
 * @param y - screen y in pixels.
 * @returns The screen rectangle used for the check.
 */
function requireInsideDesktop(x, y) {
  const { virtual } = screenMetrics()
  if (x < virtual.x || y < virtual.y || x >= virtual.x + virtual.width || y >= virtual.y + virtual.height) {
    throw new Error(`point ${x},${y} is outside the virtual desktop ${virtual.width}x${virtual.height} at ${virtual.x},${virtual.y}`)
  }
  return virtual
}

/**
 * Wait until the system has processed the last cursor move.
 * @param x - expected screen x.
 * @param y - expected screen y.
 * @param timeoutMs - how long to wait before giving up.
 */
async function waitForCursor(x, y, timeoutMs = 400) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const position = cursorPosition()
    if (Math.abs(position.x - x) <= 1 && Math.abs(position.y - y) <= 1) return
    await sleep(3)
  }
  throw new Error(`the cursor did not reach ${x},${y}; the desktop may be locked or another program is moving the pointer`)
}

/**
 * Move the cursor to an absolute virtual-screen position.
 * @param x - screen x in pixels.
 * @param y - screen y in pixels.
 */
export async function moveCursorTo(x, y) {
  const virtual = requireInsideDesktop(x, y)
  assertControlAvailable()
  // Measure the pointer before claiming the new position: a jump made by the
  // user between two steps would otherwise be erased by markExpected below,
  // because the very next SendInput pulls the pointer back to our target.
  const before = cursorPosition()
  lastMoveOrigin = { x: before.x, y: before.y }
  takeover.sampleCursor(before, Date.now())
  assertControlAvailable()
  const normalizedX = Math.round(((x - virtual.x) * 65535) / Math.max(1, virtual.width - 1))
  const normalizedY = Math.round(((y - virtual.y) * 65535) / Math.max(1, virtual.height - 1))
  takeover.markExpected({ x, y })
  suppressSampling += 1
  try {
    dispatch([mouseInput(MOUSE_MOVE | MOUSE_ABSOLUTE | MOUSE_VIRTUAL_DESKTOP, normalizedX, normalizedY)])
    await waitForCursor(x, y)
  } finally {
    suppressSampling -= 1
  }
  assertControlAvailable()
}

/**
 * Release every key and mouse button this plugin is holding.
 * Safe to call at any time, including from plugin teardown.
 */
export function releaseAll() {
  // Snapshot before clearing: the release events are built from what was held.
  const button = heldButton
  const keys = [...heldKeys]
  heldButton = null
  heldKeys.clear()
  if (!platformSupported()) return
  const events = []
  if (button !== null) {
    const flags = BUTTONS[button]?.up
    if (flags !== undefined) events.push(mouseInput(flags))
  }
  for (const [vk, scan] of keys) {
    events.push(keyInput(vk, scan, KEY_SCANCODE | KEY_UP | (EXTENDED_KEYS.has(vk) ? KEY_EXTENDED : 0)))
  }
  if (events.length === 0) return
  try {
    dispatch(events)
  } catch {
    // Teardown must never throw; the system also releases input on focus loss.
  }
}

/**
 * Press, wait and release a mouse button at the current cursor position.
 * @param options - click parameters.
 * @returns Timing and final cursor position.
 */
export async function click(options) {
  const flags = BUTTONS[options.button]
  if (flags === undefined) throw new Error(`unknown mouse button "${options.button}"`)
  return withInputLock(async () => {
    const started = Date.now()
    if (!Number.isInteger(options.x) || !Number.isInteger(options.y)) throw new Error('pc_click needs integer x and y')
    await moveCursorTo(options.x, options.y)
    await sleep(options.settleMs)
    try {
      for (let index = 0; index < options.clicks; index += 1) {
        assertControlAvailable()
        if (index > 0) await sleep(options.clickIntervalMs)
        dispatch([mouseInput(flags.down)])
        heldButton = options.button
        if (options.holdMs > 0) await sleep(options.holdMs)
        dispatch([mouseInput(flags.up)])
        heldButton = null
      }
    } catch (error) {
      releaseAll()
      throw error
    }
    return { elapsedMs: Date.now() - started }
  })
}

/**
 * Press and hold the button while interpolating to a destination, then release.
 * @param options - drag parameters.
 * @returns Step count and timing.
 */
export async function drag(options) {
  const flags = BUTTONS[options.button]
  if (flags === undefined) throw new Error(`unknown mouse button "${options.button}"`)
  return withInputLock(async () => {
    const started = Date.now()
    await moveCursorTo(options.x1, options.y1)
    await sleep(options.settleMs)
    const steps = Math.max(2, Math.round(options.durationMs / options.stepMs))
    try {
      dispatch([mouseInput(flags.down)])
      heldButton = options.button
      for (let step = 1; step <= steps; step += 1) {
        assertControlAvailable()
        const ratio = step / steps
        const x = Math.round(options.x1 + (options.x2 - options.x1) * ratio)
        const y = Math.round(options.y1 + (options.y2 - options.y1) * ratio)
        await moveCursorTo(x, y)
        if (step < steps) await sleep(options.stepMs)
      }
      // OneDragon sleeps briefly before releasing so the target sees the end
      // of the gesture; some drag handlers only commit on a still pointer.
      await sleep(Math.max(120, options.stepMs * 2))
      dispatch([mouseInput(flags.up)])
      heldButton = null
    } catch (error) {
      releaseAll()
      throw error
    }
    return { steps, elapsedMs: Date.now() - started }
  })
}

/**
 * Scroll the wheel, optionally after moving the cursor.
 * @param options - scroll parameters.
 * @returns Number of wheel events sent.
 */
export async function scroll(options) {
  return withInputLock(async () => {
    const started = Date.now()
    if (options.x !== undefined || options.y !== undefined) {
      if (!Number.isInteger(options.x) || !Number.isInteger(options.y)) {
        throw new Error('pc_scroll needs both x and y when moving the cursor first')
      }
      await moveCursorTo(options.x, options.y)
      await sleep(options.settleMs)
    }
    const events = []
    if (options.dx !== 0) {
      const sign = Math.sign(options.dx)
      const remaining = Math.abs(options.dx)
      let sent = 0
      while (sent < remaining) {
        const notch = Math.min(3, remaining - sent)
        events.push(mouseInput(MOUSE_HWHEEL, 0, 0, sign * notch * WHEEL_DELTA))
        sent += notch
      }
    }
    if (options.dy !== 0) {
      const sign = Math.sign(options.dy)
      const remaining = Math.abs(options.dy)
      let sent = 0
      while (sent < remaining) {
        const notch = Math.min(3, remaining - sent)
        // Windows reads a positive wheel delta as "rotate forward / scroll up",
        // so a positive dy (meaning "scroll down") has to be sent negated.
        events.push(mouseInput(MOUSE_WHEEL, 0, 0, -sign * notch * WHEEL_DELTA))
        sent += notch
      }
    }
    if (events.length === 0) throw new Error('pc_scroll needs a non-zero dy or dx')
    assertControlAvailable()
    dispatch(events)
    return { events: events.length, elapsedMs: Date.now() - started }
  })
}

/**
 * Resolve one key token to a virtual-key code.
 * @param token - key name such as `ctrl`, `a` or `f5`.
 * @returns Virtual-key code and whether it is an extended key.
 */
function resolveKey(token) {
  const name = token.trim().toLowerCase()
  if (name === '') throw new Error('empty key name')
  if (Object.hasOwn(NAMED_KEYS, name)) {
    const vk = NAMED_KEYS[name]
    return { vk, extended: EXTENDED_KEYS.has(vk) }
  }
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) return { vk: 0x70 + Number(name.slice(1)) - 1, extended: false }
  if (/^[a-z]$/.test(name)) return { vk: name.toUpperCase().charCodeAt(0), extended: false }
  if (/^[0-9]$/.test(name)) return { vk: name.charCodeAt(0), extended: false }
  throw new Error(`unknown key "${token}"; use a letter, a digit, f1-f24 or a name such as enter, tab, esc, space, shift, ctrl, alt, win, arrows, pageup, delete`)
}

/**
 * Split a key expression such as `ctrl+shift+s` into modifiers and a key.
 * @param expression - one key or a plus-joined combination.
 * @returns Modifiers in press order and the final key.
 */
function parseKeyExpression(expression) {
  const parts = expression.split('+').filter((part) => part.trim() !== '')
  if (parts.length === 0) throw new Error('empty key expression')
  if (parts.length === 1) return { modifiers: [], key: resolveKey(parts[0]) }
  const modifiers = parts.slice(0, -1).map((part) => resolveKey(part))
  return { modifiers, key: resolveKey(parts[parts.length - 1]) }
}

/**
 * Scan code for a virtual key, using the active keyboard layout.
 * @param vk - virtual-key code.
 * @returns Scan code (0 when the layout has none).
 */
function scanCodeOf(vk) {
  return win32().call.MapVirtualKeyW(vk, 0) & 0xff
}

/**
 * Build the down/up events for one resolved key.
 * @param key - resolved key.
 * @param up - whether to build the key-up event.
 * @returns INPUT buffer.
 */
function keyEvent(key, up) {
  if (key.vk === VK_ALT) selfAltUntil = Date.now() + 250
  const scan = scanCodeOf(key.vk)
  const flags = KEY_SCANCODE | (up ? KEY_UP : 0) | (key.extended ? KEY_EXTENDED : 0)
  return keyInput(key.vk, scan, flags)
}

/**
 * Press keys, hold keys down, or release keys.
 * @param options - key parameters.
 * @returns What is now held.
 */
export async function pressKeys(options) {
  return withInputLock(async () => {
    const started = Date.now()
    if (options.releaseAll) releaseAll()
    const expressions = options.keys.map(parseKeyExpression)
    const events = []
    if (options.action === 'down') {
      for (const expression of expressions) {
        for (const modifier of expression.modifiers) {
          events.push(keyEvent(modifier, false))
          heldKeys.set(modifier.vk, scanCodeOf(modifier.vk))
        }
        events.push(keyEvent(expression.key, false))
        heldKeys.set(expression.key.vk, scanCodeOf(expression.key.vk))
      }
      dispatch(events)
      return { held: [...heldKeys.keys()], elapsedMs: Date.now() - started }
    }
    if (options.action === 'up') {
      for (const expression of expressions.reverse()) {
        events.push(keyEvent(expression.key, true))
        heldKeys.delete(expression.key.vk)
        for (const modifier of expression.modifiers) {
          events.push(keyEvent(modifier, true))
          heldKeys.delete(modifier.vk)
        }
      }
      dispatch(events)
      return { held: [...heldKeys.keys()], elapsedMs: Date.now() - started }
    }
    // action === 'press': each expression is a complete tap, in order, so
    // `['ctrl+end', 'enter', 'shift+home']` behaves like three separate taps.
    const gap = Math.min(30, Math.max(0, options.clickIntervalMs))
    for (let repeat = 0; repeat < options.repeat; repeat += 1) {
      for (const expression of expressions) {
        assertControlAvailable()
        const downs = []
        for (const modifier of expression.modifiers) downs.push(keyEvent(modifier, false))
        downs.push(keyEvent(expression.key, false))
        dispatch(downs)
        await sleep(options.holdMs)
        const ups = [keyEvent(expression.key, true)]
        for (const modifier of [...expression.modifiers].reverse()) ups.push(keyEvent(modifier, true))
        dispatch(ups)
        await sleep(gap)
      }
      if (repeat + 1 < options.repeat) await sleep(options.clickIntervalMs)
    }
    return { held: [...heldKeys.keys()], elapsedMs: Date.now() - started }
  })
}

/**
 * Type text as Unicode input events, mapping newline to Enter and tab to Tab.
 * @param options - text parameters.
 * @returns Character and event counts.
 */
export async function typeText(options) {
  const text = options.text
  if (typeof text !== 'string' || text === '') throw new Error('pc_type needs non-empty text')
  if (text.length > 2000) throw new Error(`pc_type accepts up to 2000 characters, got ${text.length}`)
  const events = []
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x0d) continue
    if (code === 0x0a) {
      events.push(keyEvent({ vk: 0x0d, extended: false }, false))
      events.push(keyEvent({ vk: 0x0d, extended: false }, true))
      continue
    }
    if (code === 0x09) {
      events.push(keyEvent({ vk: 0x09, extended: false }, false))
      events.push(keyEvent({ vk: 0x09, extended: false }, true))
      continue
    }
    events.push(keyInput(0, code, KEY_UNICODE))
    events.push(keyInput(0, code, KEY_UNICODE | KEY_UP))
  }
  if (events.length === 0) throw new Error('pc_type received only carriage returns')
  return withInputLock(async () => {
    const started = Date.now()
    // Batch generously but not unbounded: one call keeps ordering exact.
    const batch = 512
    for (let start = 0; start < events.length; start += batch) {
      assertControlAvailable()
      dispatch(events.slice(start, start + batch))
    }
    return { codeUnits: text.length, events: events.length, elapsedMs: Date.now() - started }
  })
}
