/**
 * dsh-pc-control — let the model see and drive the Windows desktop.
 *
 * The plugin mirrors how OneDragon controls a game: locate a window, look at
 * pixels, inject real keyboard and mouse events. What it does not mirror is a
 * hardcoded operation chain: the model decides what to do from a screenshot,
 * which is why the screenshot carries an exact image-to-screen mapping.
 *
 * @module dsh-pc-control
 */
import { clearTakeover, click, configureTakeover, drag, pressKeys, releaseAll, scroll, typeText } from './lib/input.js'
import { CAPTURE_BACKENDS } from './lib/backend.js'
import { buildScreenshot, captureContext, describeScreenshot, resolveCaptureArea } from './lib/screen.js'
import { configSpec, toolSpec as defineTool } from './lib/tool.js'
import { clamp } from './lib/util.js'
import { findApps, launchApp } from './lib/apps.js'
import {
  cancelRecording,
  cancelRecordingIfActive,
  deleteScript,
  listScripts,
  loadScript,
  recordingStatus,
  replayScript,
  startRecording,
  stopRecording,
} from './lib/record.js'
import { collectWindows, describeFocus, describeWindows, resolveTargetWindow } from './lib/windows.js'
import { cursorPosition, focusWindow, loadWin32, platformSupported, screenMetrics } from './lib/win32.js'
import { awakeIsHeld, isElevated, keepAwake, releaseAwake } from './lib/win32.js'
import {
  clampAxis,
  connectPad,
  describeButtons,
  disconnectPad,
  padStatus,
  parseButtons,
  readSlot,
  releasePad,
  updatePad,
} from './lib/gamepad.js'
import { sleep } from './lib/util.js'

/** Package id used for logging and for the loader row. */
export const name = 'dsh-pc-control'

/** The plugin only needs the tool registry. */
export const inject = ['tools']

/** Appended to every tool that injects input, so the model knows it can be pre-empted. */
const TAKEOVER_NOTE =
  ' If the user moves the mouse or taps Alt twice, control is cancelled: the action stops, every held key and button is released, and a pc_screen is needed before acting again.'

/** Appended to pc_screen: looking again is how the model gets control back. */
const LOOK_AGAIN_NOTE =
  ' Taking a screenshot also clears a cancelled-control state, so it is the way back in after the user takes over.'

/** Operator-tunable behavior. */
export const Config = configSpec({
  maxImageTokens: {
    type: 'number',
    default: 1024,
    min: 64,
    max: 1024,
    description: 'Vision token budget per screenshot. 1024 is the DeepSeek per-image limit; smaller is cheaper but blurrier.',
  },
  dragStepMs: {
    type: 'number',
    default: 16,
    min: 4,
    max: 200,
    description: 'Milliseconds between interpolated drag steps. Smaller is smoother and slower.',
  },
  settleMs: {
    type: 'number',
    default: 40,
    min: 0,
    max: 2000,
    description: 'Delay after moving the cursor and before pressing a button, so the target window can react.',
  },
  clickIntervalMs: {
    type: 'number',
    default: 90,
    min: 0,
    max: 2000,
    description: 'Delay between the clicks of a double or triple click.',
  },
  captureBackend: {
    type: 'string',
    enum: CAPTURE_BACKENDS,
    default: 'auto',
    description: 'Screenshot backend. auto tries DXGI Desktop Duplication first, so games and DirectX windows appear instead of a blank frame, and falls back to GDI. gdi or dxgi force one backend.',
  },
  dxgiTimeoutMs: {
    type: 'number',
    default: 4000,
    min: 200,
    max: 15000,
    description: 'Deadline in milliseconds for one DXGI capture helper run before it is killed and the capture falls back to GDI.',
  },
  takeoverDistance: {
    type: 'number',
    default: 60,
    min: 0,
    max: 200,
    description: 'How far the pointer must travel away from where the plugin put it before the user is considered to have taken control. 0 disables the mouse signal.',
  },
  takeoverAltTaps: {
    type: 'number',
    default: 2,
    min: 0,
    max: 3,
    description: 'How many quick Alt taps cancel control. 0 disables the keyboard signal.',
  },
  recordSampleMs: {
    type: 'number',
    default: 10,
    min: 2,
    max: 100,
    description: 'How often pc_record samples the keyboard and pointer while recording. Smaller catches faster taps and grows the script.',
  },
  gamepadClient: {
    type: 'string',
    default: '',
    description: 'Path to ViGEmClient.dll for pc_gamepad. Empty searches Program Files for a bundled copy; DSH_PC_CONTROL_VIGEM overrides it.',
  },
})

/**
 * Fail fast with an actionable message when the desktop cannot be driven.
 */
async function requireDesktop() {
  if (!platformSupported()) {
    throw new Error(`pc-control needs Windows 10/11 on x64; this host is ${process.platform}/${process.arch}`)
  }
  await loadWin32()
}

/**
 * Render a screenshot value: facts first, then the image.
 * @param value - screenshot value returned by `pc_screen`.
 * @returns Text block followed by the image block.
 */
function renderScreenshot(value) {
  return [
    { type: 'text', text: describeScreenshot(value) },
    {
      type: 'image',
      attachment: {
        attachmentId: value.image.attachmentId,
        mediaType: value.image.mediaType,
        bytes: value.image.bytes,
        width: value.image.width,
        height: value.image.height,
        name: value.image.name,
      },
    },
  ]
}

/**
 * Wrap a text renderer in the content-block array the tool pipeline expects.
 *
 * The host calls `.some()` on whatever `output.render` returns, so a bare
 * string is a runtime error at display time.
 *
 * @param describe - Function turning a tool value into text.
 * @returns Render function returning one text block.
 */
function textRender(describe) {
  return (_args, value) => [{ type: 'text', text: describe(value) }]
}

/**
 * Render one click result.
 * @param value - click value.
 * @returns Plain text.
 */
function renderClick(value) {
  const landed = value.cursor.x === value.x && value.cursor.y === value.y
  const lines = [
    `clicked ${value.button} x${value.clicks} at ${value.x},${value.y} in ${value.elapsedMs} ms`,
    `cursor: ${value.cursor.x},${value.cursor.y}${landed ? '' : ' (the pointer moved after the click)'}`,
  ]
  return lines.join('\n')
}

/**
 * Render one drag result.
 * @param value - drag value.
 * @returns Plain text.
 */
function renderDrag(value) {
  return [
    `dragged ${value.button} from ${value.x1},${value.y1} to ${value.x2},${value.y2} in ${value.steps} steps over ${value.elapsedMs} ms`,
    `cursor: ${value.cursor.x},${value.cursor.y}`,
  ].join('\n')
}

/**
 * Render one scroll result.
 * @param value - scroll value.
 * @returns Plain text.
 */
function renderScroll(value) {
  return `scrolled dy=${value.dy} dx=${value.dx} as ${value.events} wheel events in ${value.elapsedMs} ms; cursor at ${value.cursor.x},${value.cursor.y}`
}

/**
 * Render one key result.
 * @param value - key value.
 * @returns Plain text.
 */
function renderKeys(value) {
  const held = value.held.length === 0 ? 'none' : value.held.map((vk) => `0x${vk.toString(16)}`).join(', ')
  return `${value.action}: ${value.keys.join(', ')} in ${value.elapsedMs} ms; keys still held: ${held}`
}

/**
 * Render one typing result.
 * @param value - typing value.
 * @returns Plain text.
 */
function renderTyping(value) {
  return `typed ${value.codeUnits} characters as ${value.events} key events in ${value.elapsedMs} ms`
}

/**
 * Render a local program search.
 * @param value - search value.
 * @returns Plain text.
 */
function describeApps(value) {
  if (value.results.length === 0) {
    return `no program matched "${value.query}" in the Start Menu, App Paths or PATH`
  }
  const lines = [`${value.results.length} of ${value.total} match(es) for "${value.query}":`]
  for (const entry of value.results) lines.push(`- ${entry.name} [${entry.kind}] ${entry.path}`)
  return lines.join('\n')
}

/**
 * Render one launch result.
 * @param value - launch value.
 * @returns Plain text.
 */
function renderLaunch(value) {
  const command = value.args === '' ? value.file : `${value.file} ${value.args}`
  if (value.window !== null) {
    return `started ${command} (${value.ms} ms); window ${value.window.hwnd} "${value.window.title}" appeared after ${value.waitedMs} ms — focus it before typing`
  }
  if (value.waitForWindow !== '') {
    return `started ${command} (${value.ms} ms); no window matching "${value.waitForWindow}" appeared within ${value.waitMs} ms — check pc_windows`
  }
  return `started ${command} (${value.ms} ms)`
}

/**
 * Render one recording status or save result.
 * @param value - pc_record value.
 * @returns Plain text.
 */
function renderRecord(value) {
  if (value.recording === false) return 'not recording; pc_record with action "start" begins one'
  if (value.saved === true) {
    return `saved script "${value.name}": ${value.events} events over ${Number(value.durationMs).toLocaleString()} ms\nfile: ${value.path}\nreplay it with pc_script action "run"`
  }
  if (value.cancelled === true) {
    return `cancelled recording "${value.name}" after ${value.events} events; nothing was saved`
  }
  if (value.recording === true && value.instructions !== undefined) {
    return `recording "${value.name}" every ${value.sampleMs} ms on ${value.screen.width}x${value.screen.height}\n${value.instructions}`
  }
  if (value.recording === true) {
    return `recording "${value.name}": ${value.events} events in ${Number(value.elapsedMs).toLocaleString()} ms`
  }
  return JSON.stringify(value)
}

/**
 * Render one script listing, preview, replay or delete result.
 * @param value - pc_script value.
 * @returns Plain text.
 */
function renderScript(value) {
  if (Array.isArray(value.scripts)) {
    if (value.scripts.length === 0) return `no recorded scripts yet; record one with pc_record action "start"\nscripts directory: ${value.directory}`
    const lines = [`${value.scripts.length} script(s) in ${value.directory}:`]
    for (const entry of value.scripts) {
      lines.push(`- ${entry.name}: ${entry.events} events, ${Number(entry.durationMs).toLocaleString()} ms, ${entry.bytes} bytes, recorded ${entry.createdAt || 'unknown'}`)
    }
    return lines.join('\n')
  }
  if (value.deleted === true) return `deleted script "${value.name}"`
  if (value.replayed === true) {
    return `replayed "${value.name}": ${value.events} events at speed ${value.speed} in ${Number(value.elapsedMs).toLocaleString()} ms\ncheck the result with pc_screen`
  }
  if (value.events !== undefined && value.preview !== undefined) {
    const lines = [
      `script "${value.name}": ${value.events} events, ${Number(value.durationMs).toLocaleString()} ms, recorded ${value.createdAt || 'unknown'}`,
      `screen: ${value.screen.width}x${value.screen.height} at ${value.screen.x},${value.screen.y}; sample ${value.sampleMs} ms`,
      'first events:',
    ]
    for (const event of value.preview) lines.push(`  ${JSON.stringify(event)}`)
    return lines.join('\n')
  }
  return JSON.stringify(value)
}

/**
 * Render one keep-awake status or change.
 * @param value - pc_awake value.
 * @returns Plain text.
 */
function renderAwake(value) {
  const lines = [`awake: ${value.awake === true ? 'held (system and display stay on)' : 'not held'}`]
  if (value.elevated === true) lines.push('elevation: administrator — synthetic input reaches administrator windows')
  else if (value.elevated === false) lines.push('elevation: standard — Windows drops input aimed at administrator windows; run DSH as administrator to control them')
  else lines.push('elevation: unknown (the token query failed)')
  if (typeof value.note === 'string' && value.note !== '') lines.push(value.note)
  return lines.join('\n')
}

/**
 * Render one virtual-gamepad result.
 * @param value - pc_gamepad value.
 * @returns Plain text.
 */
function renderGamepad(value) {
  if (Array.isArray(value.slots)) {
    const lines = [value.connected === true ? 'virtual pad: connected' : 'virtual pad: not connected']
    if (value.slots.length === 0) lines.push('XInput sees no controller')
    for (const slot of value.slots) {
      lines.push(`slot ${slot.slot}: buttons=${describeButtons(slot.buttons)}, LT=${slot.leftTrigger}, RT=${slot.rightTrigger}, LS=${slot.leftStick.x},${slot.leftStick.y}, RS=${slot.rightStick.x},${slot.rightStick.y}`)
    }
    return lines.join('\n')
  }
  if (value.applied !== undefined && value.applied !== null) {
    const applied = value.applied
    const head = value.heldMs !== undefined
      ? `held buttons=${applied.buttons} for ${value.heldMs} ms, then released`
      : `report applied: buttons=${applied.buttons}, LT=${applied.leftTrigger}, RT=${applied.rightTrigger}, LS=${applied.leftStick.x},${applied.leftStick.y}, RS=${applied.rightStick.x},${applied.rightStick.y}`
    return head
  }
  if (value.connected === true) {
    const slot = value.slot === null || value.slot === undefined ? 'not yet visible to XInput' : `XInput slot ${value.slot}`
    return `virtual pad connected (${slot})\nViGEmClient: ${value.path}`
  }
  if (value.connected === false && value.released !== undefined) return 'virtual pad removed; nothing is left plugged in'
  if (value.connected === false && value.clientFound !== undefined) {
    const lines = ['virtual pad: not connected']
    if (value.lastError) lines.push(`last error: ${value.lastError}`)
    else if (value.clientFound === false) lines.push('ViGEmClient.dll not found; set DSH_PC_CONTROL_VIGEM or the gamepadClient option')
    else lines.push('ViGEmClient is available; call action "connect" to plug one in')
    return lines.join('\n')
  }
  return JSON.stringify(value)
}

/** The fourteen tools this plugin adds to every agent. */
function buildTools(config, ctx) {
  const screen = defineTool({
    name: 'pc_screen',
    description: 'Capture the Windows desktop, or a rectangle of it, and see it as an image. Returns the image together with the exact image-to-screen mapping, the cursor position, the foreground window and which capture backend served it. DXGI Desktop Duplication runs first, so games and DirectX windows show real content; GDI is the fallback. Every pc_* tool uses virtual-screen pixels: screenX = area.x + round(imageX / scale). Call this before acting, and again after acting to check the result.',
    parameters: {
      x: { type: 'integer', description: 'Left edge of the region to capture, in screen pixels. Give x, y, width and height together, or none of them to capture the whole desktop.' },
      y: { type: 'integer', description: 'Top edge of the region to capture, in screen pixels.' },
      width: { type: 'integer', description: 'Width of the region to capture, in screen pixels.' },
      height: { type: 'integer', description: 'Height of the region to capture, in screen pixels.' },
      backend: { type: 'string', enum: CAPTURE_BACKENDS, description: 'Capture backend for this call: auto (default), gdi or dxgi. Use gdi to compare or when DXGI misbehaves.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => renderScreenshot(value) },
    execute: async (args) => {
      await requireDesktop()
      // Looking again is the model's way back in after the user took over.
      clearTakeover()
      const area = resolveCaptureArea(args, screenMetrics())
      const shot = await buildScreenshot(area, {
        maxImageTokens: config.maxImageTokens,
        backend: typeof args.backend === 'string' ? args.backend : config.captureBackend,
        dxgiTimeoutMs: config.dxgiTimeoutMs,
      })
      const context = captureContext()
      const store = ctx.get('attachments')
      if (store === undefined || store === null || typeof store.saveImage !== 'function') {
        throw new Error('pc_screen needs the attachment service to hand the image to the model, but this session has none')
      }
      const ref = await store.saveImage({
        data: shot.png,
        mediaType: 'image/png',
        name: `screen-${area.width}x${area.height}.png`,
      })
      return {
        area: shot.area,
        scale: shot.scale,
        downscaled: shot.downscaled,
        captureMs: shot.captureMs,
        imageMs: shot.imageMs,
        capture: shot.capture,
        ...(shot.blankNote === undefined ? {} : { blankNote: shot.blankNote }),
        image: {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          name: ref.name,
        },
        context,
      }
    },
  })

  const windows = defineTool({
    name: 'pc_windows',
    description: 'List visible top-level windows with their handle, title, process, frame and client rectangles, whether they are minimized and which one has the foreground. Use it to find the window to focus, or to confirm that an action opened or closed something. Rectangles are virtual-screen pixels.',
    parameters: {
      filter: { type: 'string', description: 'Case-insensitive text matched against window titles and process names.' },
      limit: { type: 'integer', description: 'Maximum windows to list, 1-200. Defaults to 30.' },
    },
    output: { schema: { type: 'json' }, render: textRender(describeWindows) },
    execute: async (args) => {
      await requireDesktop()
      const limit = clamp(args.limit ?? 30, 1, 200)
      return collectWindows(args.filter, limit)
    },
  })

  const focus = defineTool({
    name: 'pc_focus',
    description: 'Bring a window to the foreground, restoring it first when it is minimized. Keyboard and mouse input goes to whatever has the foreground, so focus the target window before typing or using shortcuts. Identify the window by handle from pc_windows, or by a title that matches exactly one window.',
    parameters: {
      hwnd: { type: 'integer', description: 'Window handle from pc_windows.' },
      title: { type: 'string', description: 'Window title to search for; must match exactly one visible window.' },
    },
    output: { schema: { type: 'json' }, render: textRender((value) => describeFocus(value.target, value.result)) },
    execute: async (args) => {
      await requireDesktop()
      const target = resolveTargetWindow(args)
      const result = await focusWindow(target.hwnd)
      return { target, result, active: result.foreground === target.hwnd }
    },
  })

  const clickTool = defineTool({
    name: 'pc_click',
    description: 'Move the cursor to a screen position and click a mouse button there. Pass coordinates in screen pixels derived from the last pc_screen image. The result reports where the cursor actually ended up.',
    parameters: {
      x: { type: 'integer', required: true, description: 'Screen x in pixels.' },
      y: { type: 'integer', required: true, description: 'Screen y in pixels.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button, defaults to left.' },
      clicks: { type: 'integer', description: 'Number of clicks, 1-3. Defaults to 1.' },
      holdMs: { type: 'integer', description: 'Milliseconds to hold the button down, 0-5000. Defaults to 0.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderClick) },
    execute: async (args) => {
      await requireDesktop()
      const clicks = clamp(args.clicks ?? 1, 1, 3)
      const holdMs = clamp(args.holdMs ?? 0, 0, 5000)
      const result = await click({
        x: args.x,
        y: args.y,
        button: args.button ?? 'left',
        clicks,
        holdMs,
        settleMs: config.settleMs,
        clickIntervalMs: config.clickIntervalMs,
      })
      return {
        x: args.x,
        y: args.y,
        button: args.button ?? 'left',
        clicks,
        holdMs,
        cursor: cursorPosition(),
        elapsedMs: result.elapsedMs,
      }
    },
  })

  const dragTool = defineTool({
    name: 'pc_drag',
    description: 'Press a mouse button at one screen position, move to another position over time, then release. Use it for sliders, selections, window moves and dragging items. Some targets need a longer duration to register the gesture.',
    parameters: {
      x1: { type: 'integer', required: true, description: 'Start screen x in pixels.' },
      y1: { type: 'integer', required: true, description: 'Start screen y in pixels.' },
      x2: { type: 'integer', required: true, description: 'End screen x in pixels.' },
      y2: { type: 'integer', required: true, description: 'End screen y in pixels.' },
      durationMs: { type: 'integer', description: 'How long the press-and-move takes, at least 100 ms. Defaults to 400.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button, defaults to left.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderDrag) },
    execute: async (args) => {
      await requireDesktop()
      const durationMs = Math.max(100, args.durationMs ?? 400)
      const result = await drag({
        x1: args.x1,
        y1: args.y1,
        x2: args.x2,
        y2: args.y2,
        durationMs,
        stepMs: config.dragStepMs,
        button: args.button ?? 'left',
        settleMs: config.settleMs,
      })
      return {
        x1: args.x1,
        y1: args.y1,
        x2: args.x2,
        y2: args.y2,
        durationMs,
        button: args.button ?? 'left',
        steps: result.steps,
        cursor: cursorPosition(),
        elapsedMs: result.elapsedMs,
      }
    },
  })

  const scrollTool = defineTool({
    name: 'pc_scroll',
    description: 'Scroll the mouse wheel at the current cursor position, or move to a screen position first. One notch is one line in most applications; positive dy scrolls down and positive dx scrolls right.',
    parameters: {
      dy: { type: 'integer', required: true, description: 'Vertical wheel notches; positive scrolls down.' },
      dx: { type: 'integer', description: 'Horizontal wheel notches; positive scrolls right. Defaults to 0.' },
      x: { type: 'integer', description: 'Screen x to move to before scrolling.' },
      y: { type: 'integer', description: 'Screen y to move to before scrolling.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderScroll) },
    execute: async (args) => {
      await requireDesktop()
      const result = await scroll({
        dy: args.dy,
        dx: args.dx ?? 0,
        x: args.x,
        y: args.y,
        settleMs: config.settleMs,
      })
      return {
        dy: args.dy,
        dx: args.dx ?? 0,
        events: result.events,
        cursor: cursorPosition(),
        elapsedMs: result.elapsedMs,
      }
    },
  })

  const keyTool = defineTool({
    name: 'pc_key',
    description: 'Send key presses to the foreground window using virtual-key scan codes, which is what games and raw-input applications read. Keys are named: a, 5, enter, tab, esc, space, backspace, delete, insert, home, end, pageup, pagedown, up, down, left, right, f1-f24, shift, ctrl, alt, win. Combine keys with plus, for example ctrl+shift+s. Use action down and up for holds; releaseAll drops everything this plugin is holding.',
    parameters: {
      keys: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Keys or combinations to send, in order.',
      },
      action: { type: 'string', enum: ['press', 'down', 'up'], description: 'press taps and releases, down holds, up releases. Defaults to press.' },
      holdMs: { type: 'integer', description: 'Milliseconds a press keeps the key down, 0-5000. Defaults to 0.' },
      repeat: { type: 'integer', description: 'How many times to repeat a press, 1-20. Defaults to 1.' },
      releaseAll: { type: 'boolean', description: 'Release every held key and button before sending. Defaults to false.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderKeys) },
    execute: async (args) => {
      await requireDesktop()
      const keys = Array.isArray(args.keys) ? args.keys : []
      if (keys.length === 0) throw new Error('pc_key needs at least one key')
      if (keys.length > 12) throw new Error(`pc_key accepts up to 12 keys per call, got ${keys.length}`)
      const result = await pressKeys({
        keys,
        action: args.action ?? 'press',
        holdMs: clamp(args.holdMs ?? 0, 0, 5000),
        repeat: clamp(args.repeat ?? 1, 1, 20),
        releaseAll: args.releaseAll === true,
        clickIntervalMs: config.clickIntervalMs,
      })
      return {
        action: args.action ?? 'press',
        keys,
        held: result.held,
        elapsedMs: result.elapsedMs,
      }
    },
  })

  const typeTool = defineTool({
    name: 'pc_type',
    description: 'Type text into the foreground window using Unicode input, so Chinese and other non-ASCII characters arrive intact. Newlines press Enter and tabs press Tab. Focus the target window with pc_focus first, because the text goes wherever the keyboard focus is.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to type, up to 2000 characters.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderTyping) },
    execute: async (args) => {
      await requireDesktop()
      const result = await typeText({ text: args.text })
      return { codeUnits: result.codeUnits, events: result.events, elapsedMs: result.elapsedMs }
    },
  })

  const findAppTool = defineTool({
    name: 'pc_find_app',
    description: 'Search this computer for programs the user already has: Start Menu shortcuts, registered App Paths, and executables on PATH. Call it instead of guessing an install path. Returns the program name, how it was found, and the path or shortcut to start.',
    parameters: {
      query: { type: 'string', required: true, description: 'Program name or fragment, case-insensitive, such as "notepad" or "任务计划".' },
      limit: { type: 'integer', description: 'Maximum results, 1-50. Defaults to 15.' },
    },
    output: { schema: { type: 'json' }, render: textRender(describeApps) },
    execute: async (args) => {
      await requireDesktop()
      return findApps(args.query, clamp(args.limit ?? 15, 1, 50))
    },
  })

  const launchTool = defineTool({
    name: 'pc_launch',
    description: 'Start a program, shortcut, document, folder or URL through the Windows shell, optionally waiting for its window to appear. Pass a path from pc_find_app, or a bare program name it can resolve. Use pc_windows and pc_focus before sending input. Windows shows a UAC prompt for programs that need administrator rights; only a person can accept it.',
    parameters: {
      target: { type: 'string', required: true, description: 'Program path, .lnk shortcut, document, folder or URL. A bare name is looked up with pc_find_app.' },
      args: { type: 'string', description: 'Raw parameter string passed to the program, for example a document path.' },
      cwd: { type: 'string', description: 'Working directory for the new process; defaults to the program directory.' },
      waitForWindow: { type: 'string', description: 'Title fragment of the window that should appear; the call waits for it.' },
      waitMs: { type: 'integer', description: 'How long to wait for that window, 200-30000 ms. Defaults to 6000.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderLaunch) },
    execute: async (args) => {
      await requireDesktop()
      return launchApp({
        target: args.target,
        args: typeof args.args === 'string' ? args.args : '',
        cwd: typeof args.cwd === 'string' ? args.cwd : '',
        waitForWindow: typeof args.waitForWindow === 'string' ? args.waitForWindow : '',
        waitMs: clamp(args.waitMs ?? 6000, 200, 30000),
      })
    },
  })

  const recordTool = defineTool({
    name: 'pc_record',
    description: 'Record the person\'s real keyboard and mouse into a replayable script. Start it, then let them drive the desktop; stop saves what was captured and cancel discards it. Keys, modifiers, mouse buttons and pointer motion are captured; the mouse wheel is not, and a tap shorter than the sampling interval can be missed. Scripts are replayed with pc_script.',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'stop', 'cancel', 'status'], description: 'start begins a recording, stop saves it as a script, cancel discards it, status reports the active one.' },
      name: { type: 'string', description: 'Script name for action start, for example "daily-login". Letters, digits, spaces, dashes and dots.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderRecord) },
    execute: async (args) => {
      await requireDesktop()
      if (args.action === 'start') {
        if (typeof args.name !== 'string' || args.name.trim() === '') throw new Error('pc_record start needs a script name')
        return startRecording({ name: args.name, sampleMs: config.recordSampleMs })
      }
      if (args.action === 'stop') return stopRecording()
      if (args.action === 'cancel') return cancelRecording()
      return recordingStatus()
    },
  })

  const scriptTool = defineTool({
    name: 'pc_script',
    description: 'List, inspect, replay or delete recorded keyboard-and-mouse scripts (see pc_record). Replay injects the recorded events in order through the real input pipeline, so focus the target window with pc_focus first; the events go wherever the foreground is. Use speed to slow down or hurry the replay. Scripts contain scan codes, so a Chinese IME in pinyin mode turns replayed letters into composition text: switch to English (shift) before replaying literal ASCII. Check the result with pc_screen afterwards.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'show', 'run', 'delete'], description: 'list shows scripts, show previews one, run replays one, delete removes it.' },
      name: { type: 'string', description: 'Script name for show, run and delete.' },
      speed: { type: 'number', description: 'Replay speed multiplier, 0.25-4. Defaults to 1, the recorded pace.' },
      limit: { type: 'integer', description: 'Maximum scripts to list, 1-100. Defaults to 20.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderScript) },
    execute: async (args) => {
      await requireDesktop()
      if (args.action === 'list') {
        const all = listScripts()
        return { directory: all.directory, scripts: all.scripts.slice(0, clamp(args.limit ?? 20, 1, 100)) }
      }
      if (typeof args.name !== 'string' || args.name.trim() === '') {
        throw new Error(`pc_script ${args.action} needs a script name; use action "list" to see the names`)
      }
      if (args.action === 'show') {
        const script = loadScript(args.name)
        return {
          name: script.name ?? args.name,
          createdAt: script.createdAt ?? '',
          durationMs: script.durationMs ?? 0,
          sampleMs: script.sampleMs ?? 0,
          screen: script.screen ?? { x: 0, y: 0, width: 0, height: 0 },
          events: script.events.length,
          preview: script.events.slice(0, 8),
        }
      }
      if (args.action === 'delete') return deleteScript(args.name)
      return replayScript(args.name, { speed: args.speed })
    },
  })

  const awakeTool = defineTool({
    name: 'pc_awake',
    description: 'Keep Windows and the display awake while a remote session still needs the desktop, or release that request. Useful when nobody is at the machine: an idle sleep or screen-off ends the session with a lock screen nobody can unlock remotely. start holds the request until stop, plugin teardown, or process exit; it changes no system setting. status also reports whether this DSH process is elevated, which decides whether synthetic input can reach administrator windows.',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'stop', 'status'], description: 'start holds the keep-awake request, stop releases it, status reports the current state and elevation.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderAwake) },
    execute: async (args) => {
      await requireDesktop()
      const elevated = isElevated()
      if (args.action === 'start') {
        keepAwake()
        return { awake: true, elevated, note: 'system and display stay on until pc_awake stop, plugin teardown or process exit' }
      }
      if (args.action === 'stop') {
        releaseAwake()
        return { awake: awakeIsHeld(), elevated }
      }
      return { awake: awakeIsHeld(), elevated }
    },
  })

  const gamepadTool = defineTool({
    name: 'pc_gamepad',
    description: 'Plug in, drive, or remove a virtual Xbox 360 controller through ViGEmBus. This is a separate input device, so games that ignore synthetic keyboard and mouse still accept it. connect needs the ViGEmBus driver and a ViGEmClient.dll (searched automatically, or set gamepadClient / DSH_PC_CONTROL_VIGEM). press holds buttons for holdMs then releases; update sets a persistent state; read shows what XInput currently reports. The pad is removed on disconnect and on plugin teardown.',
    parameters: {
      action: { type: 'string', required: true, enum: ['connect', 'disconnect', 'status', 'press', 'update', 'read'], description: 'connect plugs the pad in, disconnect removes it, status reports the driver/client state, press taps buttons, update sets a held state, read shows the XInput view.' },
      buttons: { type: 'string', description: 'Buttons for press/update, joined with + such as "a+b" or "dpad_up"; names: a b x y start back guide dpad_up dpad_down dpad_left dpad_right left_shoulder right_shoulder left_thumb right_thumb.' },
      leftTrigger: { type: 'integer', description: 'Left trigger for press/update, 0-255.' },
      rightTrigger: { type: 'integer', description: 'Right trigger for press/update, 0-255.' },
      leftStickX: { type: 'integer', description: 'Left stick x for press/update, -32768 to 32767.' },
      leftStickY: { type: 'integer', description: 'Left stick y for press/update, -32768 to 32767.' },
      rightStickX: { type: 'integer', description: 'Right stick x for press/update, -32768 to 32767.' },
      rightStickY: { type: 'integer', description: 'Right stick y for press/update, -32768 to 32767.' },
      holdMs: { type: 'integer', description: 'How long press holds the buttons, 0-10000 ms (default 120). For update, a positive value applies the report, waits, then releases.' },
    },
    output: { schema: { type: 'json' }, render: textRender(renderGamepad) },
    execute: async (args) => {
      await requireDesktop()
      if (args.action === 'connect') return connectPad({ clientPath: config.gamepadClient })
      if (args.action === 'disconnect') return disconnectPad()
      if (args.action === 'status') return padStatus()
      if (args.action === 'read') {
        const slots = []
        for (let index = 0; index < 4; index += 1) {
          const slot = readSlot(index)
          if (slot !== null) slots.push(slot)
        }
        return { connected: padStatus().connected, slots }
      }
      const report = {
        buttons: args.buttons === undefined ? 0 : parseButtons(args.buttons),
        leftTrigger: args.leftTrigger,
        rightTrigger: args.rightTrigger,
        leftStick: { x: clampAxis(args.leftStickX), y: clampAxis(args.leftStickY) },
        rightStick: { x: clampAxis(args.rightStickX), y: clampAxis(args.rightStickY) },
      }
      if (args.action === 'press') {
        const holdMs = clamp(args.holdMs ?? 120, 0, 10000)
        const applied = updatePad(report)
        await sleep(holdMs)
        updatePad({ buttons: 0 })
        return { applied, heldMs: holdMs }
      }
      const holdMs = clamp(args.holdMs ?? 0, 0, 10000)
      const applied = updatePad(report)
      if (holdMs > 0) {
        await sleep(holdMs)
        updatePad({ buttons: 0 })
        return { applied, heldMs: holdMs }
      }
      return { applied }
    },
  })

  const cancelling = new Set(['pc_click', 'pc_drag', 'pc_scroll', 'pc_key', 'pc_type', 'pc_script'])
  const tools = [screen, windows, focus, clickTool, dragTool, scrollTool, keyTool, typeTool, findAppTool, launchTool, recordTool, scriptTool, awakeTool, gamepadTool]
  for (const tool of tools) {
    if (cancelling.has(tool.name)) tool.description += TAKEOVER_NOTE
    if (tool.name === 'pc_screen') tool.description += LOOK_AGAIN_NOTE
  }
  return tools
}

/**
 * Register the tools and the teardown that releases held input.
 * @param ctx - plugin context.
 * @param config - validated plugin config.
 */
export function apply(ctx, config) {
  const settings = {
    maxImageTokens: 1024,
    dragStepMs: 16,
    settleMs: 40,
    clickIntervalMs: 90,
    captureBackend: 'auto',
    dxgiTimeoutMs: 4000,
    takeoverDistance: 60,
    takeoverAltTaps: 2,
    recordSampleMs: 10,
    gamepadClient: '',
    ...(config ?? {}),
  }
  configureTakeover({ distancePx: settings.takeoverDistance, altTaps: settings.takeoverAltTaps })
  const tools = buildTools(settings, ctx)
  try {
    ctx.effect(() => {
      const disposers = tools.map((tool) => ctx.tools.register(tool))
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    }, 'pc-control: tools')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    raiseWarning(ctx, `could not register the pc-control tools: ${detail}`)
    return
  }
  ctx.effect(() => () => {
    cancelRecordingIfActive()
    releasePad()
    releaseAwake()
    releaseAll()
  }, 'pc-control: release input')
  if (!platformSupported()) {
    raiseWarning(ctx, `pc-control needs Windows 10/11 on x64; this host is ${process.platform}/${process.arch}, so its tools will refuse to run`)
  } else {
    loadWin32().then(() => {
      if (isElevated() === false) {
        raiseWarning(ctx, 'this DSH process runs with a standard token, so Windows will drop synthetic input aimed at administrator windows; start DSH as administrator to control those windows too')
      }
    }).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      raiseWarning(ctx, `could not load the Win32 bindings, so pc-control cannot drive the desktop: ${detail}`)
    })
  }
}

/**
 * Log one warning without ever throwing out of apply().
 * @param ctx - plugin context.
 * @param message - text to log.
 */
function raiseWarning(ctx, message) {
  try {
    const candidate = ctx?.logger
    const sink = typeof candidate === 'function' ? candidate(name) : candidate ?? null
    const line = `[${name}] ${message}`
    if (sink !== null && typeof sink.warn === 'function') sink.warn(line)
    else if (typeof console !== 'undefined') console.warn(line)
  } catch {
    // Logging must never break the boot.
  }
}
