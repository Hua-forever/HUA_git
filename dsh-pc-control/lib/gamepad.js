/**
 * A second, virtual input device: an Xbox 360 controller through ViGEmBus.
 *
 * A new keyboard or mouse cannot be created from user mode — Windows only lets
 * a kernel/HID driver register devices — but a virtual gamepad is a real, separate
 * device that games already accept, and the ViGEmBus driver is signed and often
 * present on machines that automate games. This module drives it through the
 * ViGEmClient user-mode library, loaded lazily from a configured path or one of
 * the usual places a project bundles it.
 *
 * The pad is removed on disconnect and on plugin teardown, so nothing is left
 * plugged in.
 *
 * @module dsh-pc-control/gamepad
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { win32 } from './win32.js'

/** XUSB button bits, in the order people usually think about them. */
export const GAMEPAD_BUTTONS = Object.freeze({
  dpad_up: 0x0001,
  dpad_down: 0x0002,
  dpad_left: 0x0004,
  dpad_right: 0x0008,
  start: 0x0010,
  back: 0x0020,
  left_thumb: 0x0040,
  right_thumb: 0x0080,
  left_shoulder: 0x0100,
  right_shoulder: 0x0200,
  guide: 0x0400,
  a: 0x1000,
  b: 0x2000,
  x: 0x4000,
  y: 0x8000,
})

/** Reverse lookup for reporting a held state. */
const BUTTON_NAMES = Object.freeze(Object.fromEntries(Object.entries(GAMEPAD_BUTTONS).map(([name, bit]) => [bit, name])))

/** Thumb sticks accept the signed 16-bit range XInput uses. */
export const STICK_RANGE = Object.freeze({ min: -32768, max: 32767 })

/**
 * Success code of a `VIGEM_ERROR`.
 *
 * ViGEmClient reports success as `VIGEM_ERROR_NONE`, which older releases
 * define as 0 and current ones as 0x20000000; both are accepted so one binding
 * works with either DLL.
 */
const VIGEM_NONE = 0x20000000

/**
 * Whether a `VIGEM_ERROR` return code means success.
 * @param code - value returned by a ViGEmClient function.
 * @returns true for either success encoding.
 */
export function vigemOk(code) {
  return code === 0 || (code >>> 0) === VIGEM_NONE
}

/**
 * Format one error code for a message.
 * @param code - value returned by a ViGEmClient function.
 * @returns hex text.
 */
function vigemCode(code) {
  return `0x${(code >>> 0).toString(16)}`
}

/** Where a bundled ViGEmClient.dll usually sits inside another project. */
const BUNDLED_RELATIVE = [
  ['ViGEmClient.dll'],
  ['maafw', 'ViGEmClient.dll'],
  ['runtimes', 'win-x64', 'ViGEmClient.dll'],
]

/** Roots searched once when no path is configured. */
function searchRoots() {
  const roots = []
  for (const variable of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const value = process.env[variable]
    if (typeof value === 'string' && value !== '') roots.push(value)
  }
  for (const drive of ['C:', 'D:', 'E:']) roots.push(`${drive}\\Program Files`, `${drive}\\Program Files (x86)`)
  return [...new Set(roots)].filter((root) => {
    try {
      return existsSync(root) && statSync(root).isDirectory()
    } catch {
      return false
    }
  })
}

/**
 * Find a ViGEmClient.dll to load.
 *
 * @param configured - explicit path from the plugin configuration, if any.
 * @returns absolute path, or null when none was found.
 */
export function findViGEmClient(configured) {
  const explicit = [process.env.DSH_PC_CONTROL_VIGEM, configured]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => value.trim())
  for (const candidate of explicit) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      // An unreadable candidate is simply skipped.
    }
  }
  for (const root of searchRoots()) {
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      for (const relative of BUNDLED_RELATIVE) {
        const candidate = join(root, entry.name, ...relative)
        try {
          if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
        } catch {
          // Keep scanning.
        }
      }
    }
  }
  return null
}

/** Parse `a+b` or `['a','b']` into an XUSB bit mask. */
export function parseButtons(input) {
  const tokens = Array.isArray(input)
    ? input.map((token) => String(token))
    : typeof input === 'string'
      ? input.split(/[+,\s]+/)
      : []
  let mask = 0
  const unknown = []
  for (const token of tokens) {
    const name = token.trim().toLowerCase()
    if (name === '') continue
    const bit = GAMEPAD_BUTTONS[name]
    if (bit === undefined) unknown.push(token)
    else mask |= bit
  }
  if (unknown.length > 0) {
    throw new Error(`unknown gamepad button(s) ${unknown.join(', ')}; use ${Object.keys(GAMEPAD_BUTTONS).join(', ')}`)
  }
  return mask
}

/** Describe a mask as `a+b`. */
export function describeButtons(mask) {
  const names = []
  for (const [bit, name] of Object.entries(BUTTON_NAMES)) {
    if ((mask & Number(bit)) !== 0) names.push(name)
  }
  return names.length === 0 ? 'none' : names.join('+')
}

/**
 * Clamp one stick axis to the signed 16-bit range.
 * @param value - requested axis value.
 * @returns integer within range.
 */
export function clampAxis(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(STICK_RANGE.max, Math.max(STICK_RANGE.min, Math.round(number)))
}

/** Connection state for the single virtual pad this plugin owns. */
const state = {
  client: null,
  target: null,
  koffi: null,
  xusbType: null,
  xinput: null,
  path: '',
  connectedAt: null,
}

/** Last error string, for status reporting. */
let lastError = ''

/**
 * Load ViGEmClient and declare its prototypes.
 * @param configuredPath - explicit DLL path, if configured.
 * @returns the binding record.
 */
function loadClient(configuredPath) {
  if (state.koffi !== null) return state
  const path = findViGEmClient(configuredPath)
  if (path === null) {
    lastError = 'ViGEmClient.dll was not found; set DSH_PC_CONTROL_VIGEM or the gamepadClient option to its path'
    throw new Error(lastError)
  }
  const koffi = win32().koffi
  const library = koffi.load(path)
  let XUSB_REPORT
  try {
    XUSB_REPORT = koffi.struct('DSH_PC_CONTROL_XUSB_REPORT', {
      wButtons: 'uint16_t',
      bLeftTrigger: 'uint8_t',
      bRightTrigger: 'uint8_t',
      sThumbLX: 'int16_t',
      sThumbLY: 'int16_t',
      sThumbRX: 'int16_t',
      sThumbRY: 'int16_t',
    })
  } catch {
    // A hot-reloaded plugin finds its own struct name already declared.
    XUSB_REPORT = koffi.type('DSH_PC_CONTROL_XUSB_REPORT')
  }
  state.koffi = {
    path,
    library,
    XUSB_REPORT,
    alloc: library.func('void * vigem_alloc()'),
    free: library.func('void vigem_free(void *client)'),
    connect: library.func('int vigem_connect(void *client)'),
    disconnect: library.func('void vigem_disconnect(void *client)'),
    targetAlloc: library.func('void * vigem_target_x360_alloc()'),
    targetFree: library.func('void vigem_target_free(void *target)'),
    targetAdd: library.func('int vigem_target_add(void *client, void *target)'),
    targetRemove: library.func('int vigem_target_remove(void *client, void *target)'),
    update: library.func('int vigem_target_x360_update(void *client, void *target, DSH_PC_CONTROL_XUSB_REPORT report)'),
  }
  state.xusbType = XUSB_REPORT
  state.path = path
  return state
}

/**
 * Load XInput for reading the pad state back.
 * @returns reader function, or null when XInput is unavailable.
 */
function loadXInput() {
  if (state.xinput !== null) return state.xinput
  try {
    const koffi = win32().koffi
    let library
    try {
      library = koffi.load('xinput1_4.dll')
    } catch {
      library = koffi.load('xinput9_1_0.dll')
    }
    state.xinput = {
      getState: library.func('uint32 XInputGetState(uint32 userIndex, _Out_ void *state)'),
      koffi,
    }
  } catch {
    state.xinput = null
  }
  return state.xinput
}

/**
 * Create and plug in a virtual Xbox 360 controller.
 *
 * @param options - connection options.
 * @param options.clientPath - explicit ViGEmClient.dll path.
 * @returns status summary.
 */
export function connectPad(options = {}) {
  if (state.target !== null) {
    return { connected: true, path: state.path, alreadyConnected: true }
  }
  try {
    loadClient(options.clientPath)
    const binding = state.koffi
    const client = binding.alloc()
    if (!client) throw new Error('vigem_alloc returned null')
    const connectError = binding.connect(client)
    if (!vigemOk(connectError)) {
      binding.free(client)
      throw new Error(`vigem_connect failed with ${vigemCode(connectError)}; is the ViGEmBus driver installed and running?`)
    }
    const target = binding.targetAlloc()
    if (!target) {
      binding.disconnect(client)
      binding.free(client)
      throw new Error('vigem_target_x360_alloc returned null')
    }
    const addError = binding.targetAdd(client, target)
    if (!vigemOk(addError)) {
      binding.targetFree(target)
      binding.disconnect(client)
      binding.free(client)
      throw new Error(`vigem_target_add failed with ${vigemCode(addError)}; the driver may have reached its device limit`)
    }
    state.client = client
    state.target = target
    state.connectedAt = Date.now()
    lastError = ''
    return { connected: true, path: state.path, slot: findSlot() }
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    throw error
  }
}

/**
 * Remove the virtual controller and release the client.
 * @returns status summary.
 */
export function disconnectPad() {
  const binding = state.koffi
  let released = false
  if (binding !== null && state.target !== null) {
    try {
      binding.targetRemove(state.client, state.target)
    } catch {
      // Removal is best effort; freeing below still happens.
    }
    try {
      binding.targetFree(state.target)
    } catch {
      // Same.
    }
    released = true
  }
  if (binding !== null && state.client !== null) {
    try {
      binding.disconnect(state.client)
    } catch {
      // Same.
    }
    try {
      binding.free(state.client)
    } catch {
      // Same.
    }
  }
  state.client = null
  state.target = null
  state.connectedAt = null
  return { connected: false, released }
}

/**
 * Describe the virtual pad and the ViGEm path in use.
 * @returns status summary.
 */
export function padStatus() {
  return {
    connected: state.target !== null,
    path: state.path,
    clientFound: state.koffi !== null || findViGEmClient('') !== null,
    connectedAt: state.connectedAt,
    lastError,
  }
}

/**
 * Send one report to the virtual pad.
 *
 * @param report - report fields; missing fields reset to neutral.
 * @param report.buttons - mask from {@link parseButtons}.
 * @param report.leftTrigger - 0-255.
 * @param report.rightTrigger - 0-255.
 * @param report.leftStick - `{x, y}` in -32768..32767.
 * @param report.rightStick - `{x, y}`.
 * @returns the applied report in plain fields.
 */
export function updatePad(report) {
  const binding = state.koffi
  if (binding === null || state.target === null) {
    throw new Error('no virtual gamepad is connected; call pc_gamepad action "connect" first')
  }
  const applied = {
    buttons: Number.isFinite(report.buttons) ? report.buttons & 0xffff : 0,
    leftTrigger: Math.min(255, Math.max(0, Math.round(Number(report.leftTrigger) || 0))),
    rightTrigger: Math.min(255, Math.max(0, Math.round(Number(report.rightTrigger) || 0))),
    leftStick: {
      x: clampAxis(report.leftStick?.x),
      y: clampAxis(report.leftStick?.y),
    },
    rightStick: {
      x: clampAxis(report.rightStick?.x),
      y: clampAxis(report.rightStick?.y),
    },
  }
  const error = binding.update(state.client, state.target, {
    wButtons: applied.buttons,
    bLeftTrigger: applied.leftTrigger,
    bRightTrigger: applied.rightTrigger,
    sThumbLX: applied.leftStick.x,
    sThumbLY: applied.leftStick.y,
    sThumbRX: applied.rightStick.x,
    sThumbRY: applied.rightStick.y,
  })
  if (!vigemOk(error)) {
    throw new Error(`vigem_target_x360_update failed with ${vigemCode(error)}`)
  }
  return { ...applied, buttons: describeButtons(applied.buttons) }
}

/**
 * Read one XInput slot back, which proves a real device exists.
 * @param index - XInput user index 0-3.
 * @returns pad state, or null when that slot has no controller.
 */
export function readSlot(index) {
  const xinput = loadXInput()
  if (xinput === null) return null
  const buffer = Buffer.alloc(16)
  const code = Number(xinput.getState(index, buffer))
  if (code !== 0) return null
  return {
    slot: index,
    buttons: buffer.readUInt16LE(4),
    leftTrigger: buffer.readUInt8(6),
    rightTrigger: buffer.readUInt8(7),
    leftStick: { x: buffer.readInt16LE(8), y: buffer.readInt16LE(10) },
    rightStick: { x: buffer.readInt16LE(12), y: buffer.readInt16LE(14) },
  }
}

/**
 * Find the XInput slot occupied by the virtual pad, if any.
 * @returns slot index, or null when XInput does not see it yet.
 */
export function findSlot() {
  for (let index = 0; index < 4; index += 1) {
    if (readSlot(index) !== null) return index
  }
  return null
}

/**
 * Release the pad when the plugin unloads.
 * @returns true when a pad was removed.
 */
export function releasePad() {
  if (state.target === null) return false
  disconnectPad()
  return true
}
