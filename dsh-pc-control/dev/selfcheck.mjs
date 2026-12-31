/**
 * Offline self-check for dsh-pc-control.
 *
 * Runs the plugin's real modules under the same Electron/Node runtime the DSH
 * host uses, so the koffi bindings, the GDI capture, the vision fit and the
 * SendInput layout are exercised before the plugin is installed into a profile.
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness>.exe" selfcheck.mjs [--e2e]
 *
 * Without --e2e only read-only checks run: fit math, PNG encoding, window
 * enumeration, cursor positioning and one full screenshot. With --e2e the
 * script also launches Notepad, types into it, selects, scrolls and closes it.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findApps } from '../lib/apps.js'
import { CAPTURE_BACKENDS, chooseCaptureBackend, monitorContains } from '../lib/backend.js'
import { captureWithDxgi, recentDxgiFailure, resetDxgiFailure } from '../lib/dxgi.js'
import { imageTokens, visionFit } from '../lib/fit.js'
import { clearTakeover, click, configureTakeover, controlCancelled, drag, pressKeys, releaseAll, scroll, typeText, moveCursorTo } from '../lib/input.js'
import { bgraToRgb, decodePngDimensions, encodePngRgb } from '../lib/png.js'
import { deleteScript, listScripts, loadScript, sanitizeScriptName, scriptsDirectory } from '../lib/record.js'
import { GAMEPAD_BUTTONS, clampAxis, describeButtons, findViGEmClient, padStatus, parseButtons, vigemOk } from '../lib/gamepad.js'
import { buildScreenshot, captureContext, describeScreenshot, resolveCaptureArea, uniformFrameNote } from '../lib/screen.js'
import { createTakeoverWatcher } from '../lib/takeover.js'
import { collectWindows, describeWindows, resolveTargetWindow } from '../lib/windows.js'
import { captureRegion, cursorPosition, describeWindow, focusWindow, foregroundWindow, listMonitors, listWindows, loadWin32, screenMetrics } from '../lib/win32.js'
import { awakeIsHeld, isElevated, keepAwake, releaseAwake } from '../lib/win32.js'
import { sleep } from '../lib/util.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(here, 'out')
const e2e = process.argv.includes('--e2e')

let failures = 0

/**
 * Report one named check.
 * @param label - what was checked.
 * @param ok - whether it passed.
 * @param detail - evidence for the log.
 */
function check(label, ok, detail) {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail === undefined ? '' : ` :: ${detail}`}`)
}

/**
 * Assert the vision fit stays inside the token budget for a set of sizes.
 */
function checkFit() {
  const sizes = [[1, 1], [64, 64], [640, 480], [1280, 800], [1680, 1050], [1920, 1080], [2560, 1440], [3440, 1440], [5120, 2880], [800, 6000]]
  for (const [width, height] of sizes) {
    const fit = visionFit(width, height)
    const tokens = imageTokens(fit.width, fit.height)
    const inside = fit.width <= width && fit.height <= height
    const aspect = Math.abs((fit.width / fit.height) - (width / height)) < 0.02 || width < 16 || height < 16
    check(`fit ${width}x${height}`, tokens <= 1024 && inside && aspect && fit.scale <= 1,
      `${fit.width}x${fit.height} scale=${fit.scale.toFixed(4)} tokens=${tokens} downscaled=${fit.downscaled}`)
  }
  const budget = visionFit(1680, 1050, 256)
  check('fit honours a smaller budget', imageTokens(budget.width, budget.height) <= 256, `${budget.width}x${budget.height} tokens=${imageTokens(budget.width, budget.height)}`)
}

/**
 * Assert the PNG encoder and the pixel conversion agree with the decoder.
 */
function checkPng() {
  const width = 64
  const height = 32
  const rgb = Buffer.allocUnsafe(width * height * 3)
  for (let index = 0; index < width * height; index += 1) {
    rgb[index * 3] = index % 256
    rgb[index * 3 + 1] = (index * 3) % 256
    rgb[index * 3 + 2] = (index * 7) % 256
  }
  const png = encodePngRgb(rgb, width, height)
  const signature = png.subarray(0, 8).toString('hex')
  const dims = decodePngDimensions(png)
  check('png encode/decode', signature === '89504e470d0a1a0a' && dims.width === width && dims.height === height,
    `signature=${signature} dims=${dims.width}x${dims.height} bytes=${png.length}`)
  const bgra = Buffer.from([1, 2, 3, 255, 9, 8, 7, 255])
  const converted = bgraToRgb(bgra, 2, 1)
  check('bgra to rgb', converted[0] === 3 && converted[1] === 2 && converted[2] === 1 && converted[3] === 7,
    [...converted].join(','))
}

/**
 * Assert window enumeration and monitor reporting produce usable records.
 */
function checkWindows() {
  const metrics = screenMetrics()
  const monitors = listMonitors()
  const windows = listWindows()
  console.log(`screen ${metrics.screen.width}x${metrics.screen.height} virtual ${metrics.virtual.width}x${metrics.virtual.height}@${metrics.virtual.x},${metrics.virtual.y} dpi=${metrics.dpi} monitors=${monitors.length}`)
  check('window enumeration', windows.length > 0, `${windows.length} visible titled windows`)
  const value = collectWindows('deepseek', 30)
  check('window filter', value.matched <= value.total && value.windows.length === Math.min(value.matched, 30),
    `${value.total} total, ${value.matched} matched, showing ${value.windows.length}`)
  console.log(describeWindows(collectWindows(undefined, 6)))
  const described = windows[0] === undefined ? null : describeWindow(windows[0].hwnd)
  check('describeWindow round trip', described !== null && described.hwnd === windows[0].hwnd,
    described === null ? 'no window' : `${described.title} ${described.process}`)
}

/**
 * Assert absolute cursor positioning lands on the requested pixel.
 */
function checkCursor() {
  const before = cursorPosition()
  const metrics = screenMetrics()
  const targetX = metrics.virtual.x + Math.round(metrics.virtual.width * 0.5)
  const targetY = metrics.virtual.y + Math.round(metrics.virtual.height * 0.5)
  moveCursorTo(targetX, targetY)
  const after = cursorPosition()
  check('absolute cursor move', after.x === targetX && after.y === targetY,
    `requested ${targetX},${targetY} got ${after.x},${after.y}`)
  moveCursorTo(before.x, before.y)
  const restored = cursorPosition()
  check('cursor restore', Math.abs(restored.x - before.x) <= 1 && Math.abs(restored.y - before.y) <= 1,
    `restored ${restored.x},${restored.y}`)
}

/**
 * Capture the desktop and write the exact PNG the model would receive.
 */
async function checkScreen() {
  const metrics = screenMetrics()
  const area = resolveCaptureArea({}, metrics)
  const shot = await buildScreenshot(area, { maxImageTokens: 1024 })
  const file = path.join(outDir, 'shot-full.png')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(file, shot.png)
  const context = captureContext()
  const text = describeScreenshot({ ...shot, context })
  const crop = resolveCaptureArea({ x: area.x + 100, y: area.y + 100, width: 200, height: 120 }, metrics)
  const cropped = await buildScreenshot(crop, { maxImageTokens: 1024 })
  fs.writeFileSync(path.join(outDir, 'shot-crop.png'), cropped.png)
  const decoded = decodePngDimensions(shot.png)
  check('full screenshot', shot.png.length > 1000 && decoded.width === shot.image.width && decoded.height === shot.image.height, `${shot.image.width}x${shot.image.height} ${shot.image.bytes} bytes capture ${shot.captureMs} ms encode ${shot.imageMs} ms scale ${shot.scale.toFixed(4)}`)
  check('crop screenshot', cropped.image.width === 200 && cropped.image.height === 120, `${cropped.image.width}x${cropped.image.height} ${cropped.image.bytes} bytes`)
  check('screenshot text', text.includes('coordinates:') && text.includes('virtual desktop'), file)
  check('screenshot names the capture backend', /^capture: (dxgi|gdi)( \(DXGI unavailable: .*\))?$/m.test(text), shot.capture.backend)
  console.log(text)

  const gdi = await buildScreenshot(area, { maxImageTokens: 1024, backend: 'gdi' })
  check('gdi backend can be forced', gdi.capture.backend === 'gdi', gdi.capture.backend)
  check('forced gdi has no fallback reason', gdi.capture.fallbackReason === undefined, String(gdi.capture.fallbackReason))

  try {
    const dxgi = await buildScreenshot(crop, { maxImageTokens: 1024, backend: 'dxgi', dxgiTimeoutMs: 8000 })
    fs.writeFileSync(path.join(outDir, 'shot-dxgi-crop.png'), dxgi.png)
    check('dxgi backend can be forced', dxgi.capture.backend === 'dxgi', `${dxgi.capture.backend} ${dxgi.captureMs} ms`)
    const dxgiFrame = await captureWithDxgi(crop, { timeoutMs: 8000 })
    const gdiFrame = captureRegion(crop)
    let difference = 0
    let samples = 0
    const stride = Math.max(1, Math.floor((crop.width * crop.height) / 20000))
    for (let index = 0; index < crop.width * crop.height; index += stride) {
      const offset = index * 4
      difference += Math.abs(dxgiFrame.bgra[offset] - gdiFrame.bgra[offset])
      difference += Math.abs(dxgiFrame.bgra[offset + 1] - gdiFrame.bgra[offset + 1])
      difference += Math.abs(dxgiFrame.bgra[offset + 2] - gdiFrame.bgra[offset + 2])
      samples += 3
    }
    check('dxgi and gdi agree on the same crop', samples > 0 && difference / samples < 12, `meanAbsDiff=${(difference / Math.max(1, samples)).toFixed(2)}`)
  } catch (error) {
    check('dxgi backend can be forced', false, error instanceof Error ? error.message : String(error))
  }
}

/**
 * Launch Notepad, drive it with the real input path and close it again.
 */
async function checkEndToEnd() {
  const before = new Set(listWindows().map((window) => window.hwnd))
  const child = spawn('notepad.exe', [], { detached: true, stdio: 'ignore' })
  child.unref()
  let target = null
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await sleep(200)
    const fresh = listWindows().filter((window) => !before.has(window.hwnd) && /notepad/i.test(window.process))
    if (fresh.length > 0) {
      target = fresh[0]
      break
    }
  }
  check('notepad launched', target !== null, target === null ? 'no window appeared' : `hwnd ${target.hwnd} "${target.title}" ${target.process}`)
  if (target === null) return
  const pid = target.pid
  let pngIndex = 0
  try {
    const focusResult = await focusWindow(target.hwnd)
    check('focus notepad', focusResult.foreground === target.hwnd, `foreground ${focusResult.foreground} restored=${focusResult.minimized} attached=${focusResult.attached}`)
    await sleep(250)
    const refreshed = describeWindow(target.hwnd)
    check('window still alive after focus', refreshed !== null, refreshed === null ? 'gone' : `${refreshed.client.width}x${refreshed.client.height} client at ${refreshed.client.x},${refreshed.client.y}`)
    if (refreshed === null) return
    const clickX = refreshed.client.x + Math.round(refreshed.client.width * 0.5)
    const clickY = refreshed.client.y + Math.round(refreshed.client.height * 0.5)
    const clickResult = await click({ x: clickX, y: clickY, button: 'left', clicks: 1, holdMs: 0, settleMs: 120, clickIntervalMs: 90 })
    const landed = cursorPosition()
    // A real user may move the mouse at any moment, so accept either an exact
    // cursor landing or the click having activated the target window.
    const activated = foregroundWindow()?.hwnd === target.hwnd
    check('click in the client area', activated || (landed.x === clickX && landed.y === clickY), `clicked ${clickX},${clickY} in ${clickResult.elapsedMs} ms, cursor ${landed.x},${landed.y}, activated=${activated}`)

    const typed = await typeText({ text: '你好，DeepSeek！dsh-pc-control 自检\nline2 dsh-pc-control\nline3 中文输入 OK' })
    await sleep(300)
    const region = { x: refreshed.client.x, y: refreshed.client.y, width: refreshed.client.width, height: refreshed.client.height }
    let shot = await buildScreenshot(region, { maxImageTokens: 1024 })
    fs.writeFileSync(path.join(outDir, `notepad-${pngIndex += 1}.png`), shot.png)
    check('typed text', typed.codeUnits > 20 && typed.events === typed.codeUnits * 2, `${typed.codeUnits} code units, ${typed.events} events, ${typed.elapsedMs} ms`)

    const keys = await pressKeys({ keys: ['ctrl+end', 'enter', 'shift+home'], action: 'press', holdMs: 20, repeat: 1, releaseAll: false, clickIntervalMs: 90 })
    check('key press', keys.held.length === 0, `held ${keys.held.length}, ${keys.elapsedMs} ms`)
    await typeText({ text: 'select-all' })
    await sleep(250)
    shot = await buildScreenshot(region, { maxImageTokens: 1024 })
    fs.writeFileSync(path.join(outDir, `notepad-${pngIndex += 1}.png`), shot.png)

    const scrollResult = await scroll({ dy: 2, dx: 0, x: clickX, y: clickY, settleMs: 60 })
    check('scroll', scrollResult.events === 1, `${scrollResult.events} wheel events in ${scrollResult.elapsedMs} ms`)

    const dragResult = await drag({
      x1: refreshed.client.x + 40,
      y1: refreshed.client.y + 40,
      x2: refreshed.client.x + 240,
      y2: refreshed.client.y + 40,
      durationMs: 400,
      stepMs: 16,
      button: 'left',
      settleMs: 100,
    })
    await sleep(250)
    shot = await buildScreenshot(region, { maxImageTokens: 1024 })
    fs.writeFileSync(path.join(outDir, `notepad-${pngIndex += 1}.png`), shot.png)
    check('drag', dragResult.steps >= 2, `${dragResult.steps} steps in ${dragResult.elapsedMs} ms`)
  } finally {
    releaseAll()
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' })
    } catch (error) {
      console.log(`WARN could not close notepad pid ${pid}: ${error instanceof Error ? error.message : String(error)}`)
    }
    await sleep(400)
    const stillThere = listWindows().some((window) => window.hwnd === target.hwnd)
    check('notepad closed', !stillThere, stillThere ? 'window still visible' : 'window gone')
  }
}

/**
 * Exercise the plugin entry the way the loader does: validate its Config, run
 * apply() against a recording context and inspect the registered tools.
 */
/** Default location of the host's tool schema validator (inside the install). */
const HOST_TOOL_MODULE = 'C:/Users/HUA/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'

/**
 * Load the host's own JSON Schema validator so the check rejects exactly what
 * `tools.register` would reject. The host throws on anything outside the
 * enforced subset, and a throwing `apply()` leaves the plugin active while
 * silently registering no tools.
 *
 * @returns Validator for one JSON Schema node.
 */
async function loadHostValidator() {
  const target = process.env.DSH_TOOL_MODULE ?? HOST_TOOL_MODULE
  try {
    const { assertSupportedJsonSchema } = await import(pathToFileURL(target).href)
    return assertSupportedJsonSchema
  } catch (error) {
    console.log(`skip host schema validator (${error.message})`)
    return () => {}
  }
}

async function checkPlugin() {
  const plugin = await import('../index.js')
  const assertSupportedJsonSchema = await loadHostValidator()
  check('plugin name', plugin.name === 'dsh-pc-control', String(plugin.name))
  check('plugin injects tools', Array.isArray(plugin.inject) && plugin.inject.includes('tools'), JSON.stringify(plugin.inject))
  check('plugin exports Config', plugin.Config !== undefined && typeof plugin.Config['~standard'].validate === 'function')
  check('config describes as JSON', typeof plugin.Config.toJSON === 'function' && plugin.Config.toJSON().type === 'object')
  const defaults = plugin.Config['~standard'].validate({})
  check(
    'config defaults',
    defaults.value?.maxImageTokens === 1024
      && defaults.value?.dragStepMs === 16
      && defaults.value?.settleMs === 40
      && defaults.value?.captureBackend === 'auto'
      && defaults.value?.dxgiTimeoutMs === 4000
      && defaults.value?.recordSampleMs === 10,
    JSON.stringify(defaults),
  )
  check(
    'takeover defaults to 60 px and two Alt taps',
    defaults.value?.takeoverDistance === 60 && defaults.value?.takeoverAltTaps === 2,
    JSON.stringify(defaults.value),
  )
  const clamped = plugin.Config['~standard'].validate({ maxImageTokens: 99999, settleMs: -5, clickIntervalMs: 10.4, dxgiTimeoutMs: 99999 })
  check(
    'config clamps to bounds',
    clamped.value?.maxImageTokens === 1024 && clamped.value?.settleMs === 0 && clamped.value?.clickIntervalMs === 10 && clamped.value?.dxgiTimeoutMs === 15000,
    JSON.stringify(clamped),
  )
  const rejected = plugin.Config['~standard'].validate({ settleMs: 'slow' })
  check('config rejects a non-number', Array.isArray(rejected.issues) && rejected.issues.length === 1, JSON.stringify(rejected))
  const badBackend = plugin.Config['~standard'].validate({ captureBackend: 'yuv' })
  check('config rejects an unknown capture backend', Array.isArray(badBackend.issues), JSON.stringify(badBackend))
  const forcedGdi = plugin.Config['~standard'].validate({ captureBackend: 'gdi' })
  check('config accepts a known capture backend', forcedGdi.value?.captureBackend === 'gdi', JSON.stringify(forcedGdi))

  const registered = []
  const disposers = []
  const logged = []
  const ctx = {
    logger: { warn: (line) => logged.push(line), info: () => {}, error: () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (factory) => {
      const dispose = factory()
      disposers.push(dispose)
      return () => {}
    },
    tools: {
      register: (definition) => {
        // Mirror the host: it validates both schemas and throws on violation.
        assertSupportedJsonSchema(definition.parameters)
        assertSupportedJsonSchema(definition.output.schema)
        registered.push(definition)
        return () => {}
      },
    },
  }
  plugin.apply(ctx, defaults.value)
  check('apply registers fourteen tools', registered.length === 14, registered.map((tool) => tool.name).join(','))
  check(
    'every parameter schema is object-rooted',
    registered.every((tool) => tool.parameters?.type === 'object'),
    registered.map((tool) => String(tool.parameters?.type)).join(','),
  )
  check(
    'tools declare a render and a JSON output schema',
    registered.every((tool) => typeof tool.execute === 'function' && typeof tool.output.render === 'function' && tool.output.schema !== undefined),
  )
  const clickTool = registered.find((tool) => tool.name === 'pc_click')
  check('pc_click requires x and y', JSON.stringify(clickTool?.parameters?.required) === '["x","y"]', JSON.stringify(clickTool?.parameters?.required))
  const screenTool = registered.find((tool) => tool.name === 'pc_screen')
  check(
    'pc_screen exposes the area parameters and a backend override',
    JSON.stringify(Object.keys(screenTool?.parameters?.properties ?? {})) === '["x","y","width","height","backend"]',
    JSON.stringify(Object.keys(screenTool?.parameters?.properties ?? {})),
  )
  const windowsTool = registered.find((tool) => tool.name === 'pc_windows')
  const windowsBlocks = windowsTool?.output.render({}, { total: 1, matched: 1, filter: null, windows: [], foreground: null })
  check(
    'render returns content blocks',
    Array.isArray(windowsBlocks) && windowsBlocks.every((block) => block?.type === 'text' && typeof block.text === 'string'),
    JSON.stringify(windowsBlocks),
  )
  check('no duplicate tool names', new Set(registered.map((tool) => tool.name)).size === registered.length)
  const cancelling = registered.filter((tool) => ['pc_click', 'pc_drag', 'pc_scroll', 'pc_key', 'pc_type', 'pc_script'].includes(tool.name))
  check(
    'input tools explain the takeover',
    cancelling.length === 6 && cancelling.every((tool) => tool.description.includes('control is cancelled')),
    cancelling.map((tool) => `${tool.name}:${tool.description.includes('control is cancelled')}`).join(','),
  )

  const findTool = registered.find((tool) => tool.name === 'pc_find_app')
  check('pc_find_app requires query', JSON.stringify(findTool?.parameters?.required) === '["query"]', JSON.stringify(findTool?.parameters?.required))
  const launchTool = registered.find((tool) => tool.name === 'pc_launch')
  check('pc_launch requires target', JSON.stringify(launchTool?.parameters?.required) === '["target"]', JSON.stringify(launchTool?.parameters?.required))
  check('pc_launch explains the UAC limit', launchTool?.description.includes('UAC') === true, String(launchTool?.description).slice(0, 120))
  const launchBlocks = launchTool?.output.render({}, { file: 'C:\\x.exe', args: '', ms: 5, window: { hwnd: 1, title: 'X' }, waitedMs: 5, waitForWindow: 'X', waitMs: 100 })
  check('pc_launch render returns blocks', Array.isArray(launchBlocks) && launchBlocks[0]?.type === 'text', JSON.stringify(launchBlocks))

  const recordTool = registered.find((tool) => tool.name === 'pc_record')
  check('pc_record requires action', JSON.stringify(recordTool?.parameters?.required) === '["action"]', JSON.stringify(recordTool?.parameters?.required))
  check(
    'pc_record offers start, stop, cancel and status',
    JSON.stringify(recordTool?.parameters?.properties?.action?.enum) === JSON.stringify(['start', 'stop', 'cancel', 'status']),
    JSON.stringify(recordTool?.parameters?.properties?.action?.enum),
  )
  check('pc_record says the wheel is not recorded', recordTool?.description.includes('wheel') === true)
  const recordBlocks = recordTool?.output.render({}, { recording: true, name: 'demo', sampleMs: 10, screen: { width: 100, height: 100 }, instructions: 'go' })
  check('pc_record render returns blocks', Array.isArray(recordBlocks) && recordBlocks[0]?.type === 'text', JSON.stringify(recordBlocks))

  const scriptTool = registered.find((tool) => tool.name === 'pc_script')
  check('pc_script requires action', JSON.stringify(scriptTool?.parameters?.required) === '["action"]', JSON.stringify(scriptTool?.parameters?.required))
  const listBlocks = scriptTool?.output.render({}, { directory: 'D:\\x', scripts: [{ name: 'demo', events: 5, durationMs: 120, bytes: 90, createdAt: 'now' }] })
  check(
    'pc_script render lists a script',
    Array.isArray(listBlocks) && listBlocks[0].text.includes('demo') && listBlocks[0].text.includes('5 events'),
    JSON.stringify(listBlocks),
  )
  const runBlocks = scriptTool?.output.render({}, { replayed: true, name: 'demo', events: 5, speed: 1, elapsedMs: 120 })
  check('pc_script render reports a replay', Array.isArray(runBlocks) && runBlocks[0].text.includes('replayed'), JSON.stringify(runBlocks))

  const awakeTool = registered.find((tool) => tool.name === 'pc_awake')
  check('pc_awake requires action', JSON.stringify(awakeTool?.parameters?.required) === '["action"]', JSON.stringify(awakeTool?.parameters?.required))
  check(
    'pc_awake offers start, stop and status',
    JSON.stringify(awakeTool?.parameters?.properties?.action?.enum) === JSON.stringify(['start', 'stop', 'status']),
    JSON.stringify(awakeTool?.parameters?.properties?.action?.enum),
  )
  const awakeBlocks = awakeTool?.output.render({}, { awake: true, elevated: true, note: 'x' })
  check(
    'pc_awake render reports elevation',
    Array.isArray(awakeBlocks) && awakeBlocks[0].text.includes('administrator') && awakeBlocks[0].text.includes('held'),
    JSON.stringify(awakeBlocks),
  )

  const gamepadTool = registered.find((tool) => tool.name === 'pc_gamepad')
  check('pc_gamepad requires action', JSON.stringify(gamepadTool?.parameters?.required) === '["action"]', JSON.stringify(gamepadTool?.parameters?.required))
  check(
    'pc_gamepad offers the six actions',
    JSON.stringify(gamepadTool?.parameters?.properties?.action?.enum) === JSON.stringify(['connect', 'disconnect', 'status', 'press', 'update', 'read']),
    JSON.stringify(gamepadTool?.parameters?.properties?.action?.enum),
  )
  const padBlocks = gamepadTool?.output.render({}, { applied: { buttons: 'a', leftTrigger: 0, rightTrigger: 0, leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } }, heldMs: 120 })
  check('pc_gamepad render describes a press', Array.isArray(padBlocks) && padBlocks[0].text.includes('held buttons=a'), JSON.stringify(padBlocks))
  await loadWin32()
  const elevated = isElevated()
  check('isElevated reports a boolean or null', elevated === true || elevated === false || elevated === null, String(elevated))
  check('keepAwake holds the request', keepAwake().awake === true && awakeIsHeld() === true)
  check('releaseAwake clears the request', releaseAwake() === true && awakeIsHeld() === false)
  check('releaseAwake is idempotent', releaseAwake() === false)

  const found = findApps('notepad', 5)
  check(
    'pc_find_app locates notepad on this machine',
    found.total > 0 && found.results.every((entry) => entry.name !== '' && entry.path !== ''),
    JSON.stringify(found.results.slice(0, 3)),
  )
  check('pc_find_app rejects a blank query', (() => {
    try {
      findApps('   ', 5)
      return false
    } catch {
      return true
    }
  })())
  for (const dispose of disposers.reverse()) {
    if (typeof dispose === 'function') dispose()
  }
}

/**
 * Exercise the script store without injecting any input.
 */
function checkScripts() {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(outDir, 'script-home')
  const directory = scriptsDirectory()
  check('scripts live under DSH_HOME', directory.replace(/\\/g, '/').includes('/pc-control/scripts'), directory)

  const rejectedNames = ['', '   ', '../evil', 'a/b', 'a\\b', 'x'.repeat(61)]
  check(
    'script names reject traversal and blanks',
    rejectedNames.every((name) => {
      try {
        sanitizeScriptName(name)
        return false
      } catch {
        return true
      }
    }),
    JSON.stringify(rejectedNames),
  )
  check('script names accept a normal name', sanitizeScriptName(' daily-login ') === 'daily-login')

  const sample = {
    format: 1,
    name: 'demo',
    createdAt: '2026-01-01T00:00:00.000Z',
    durationMs: 120,
    sampleMs: 10,
    screen: { x: 0, y: 0, width: 100, height: 100 },
    events: [
      { t: 0, k: 'm', x: 1, y: 2 },
      { t: 10, k: 'b', b: 'left', d: 1, x: 1, y: 2 },
      { t: 20, k: 'b', b: 'left', d: 0 },
      { t: 30, k: 'k', vk: 65, scan: 30, d: 1 },
      { t: 40, k: 'k', vk: 65, scan: 30, d: 0 },
    ],
  }
  fs.writeFileSync(path.join(directory, 'demo.json'), JSON.stringify(sample))

  const listed = listScripts()
  check(
    'listScripts reports the demo',
    listed.scripts.length === 1
      && listed.scripts[0].name === 'demo'
      && listed.scripts[0].events === 5
      && listed.scripts[0].durationMs === 120,
    JSON.stringify(listed.scripts),
  )
  const loaded = loadScript('demo')
  check('loadScript returns the events', loaded.events.length === 5 && loaded.events[2].b === 'left')

  fs.writeFileSync(path.join(directory, 'broken.json'), '{"format":1,"events":[{"k":"x"}]}')
  check('loadScript rejects an unknown event', (() => {
    try {
      loadScript('broken')
      return false
    } catch {
      return true
    }
  })())
  check('loadScript reports a missing script', (() => {
    try {
      loadScript('nope')
      return false
    } catch (error) {
      return error instanceof Error && error.message.includes('no script named')
    }
  })())

  check('deleteScript removes the file', deleteScript('demo').deleted === true)
  check('deleted script is gone', (() => {
    try {
      loadScript('demo')
      return false
    } catch {
      return true
    }
  })())

  fs.rmSync(directory, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
}

/**
 * Exercise the virtual-gamepad helpers without plugging a device in.
 */
function checkGamepad() {
  check('buttons parse from text', parseButtons('a+b') === (0x1000 | 0x2000), String(parseButtons('a+b')))
  check('buttons parse from a list', parseButtons(['x', 'y']) === (0x4000 | 0x8000), String(parseButtons(['x', 'y'])))
  check('unknown button rejected', (() => {
    try {
      parseButtons('nope')
      return false
    } catch {
      return true
    }
  })())
  check('describe reverses parse', describeButtons(parseButtons('dpad_up+start')) === 'dpad_up+start', describeButtons(parseButtons('dpad_up+start')))
  check('empty mask described as none', describeButtons(0) === 'none')
  check('axes clamp to the 16-bit range', clampAxis(99999) === 32767 && clampAxis(-99999) === -32768 && clampAxis('x') === 0)
  check('both success encodings accepted', vigemOk(0x20000000) === true && vigemOk(0) === true && vigemOk(0xE0000001) === false)
  check('button table is complete', Object.keys(GAMEPAD_BUTTONS).length === 15, String(Object.keys(GAMEPAD_BUTTONS).length))
  const client = findViGEmClient('')
  check('ViGEmClient discovery returns a path or null', client === null || typeof client === 'string', String(client))
  const status = padStatus()
  check(
    'pad status has the documented shape',
    typeof status.connected === 'boolean' && typeof status.path === 'string' && typeof status.lastError === 'string',
    JSON.stringify(status),
  )
}

/**
 * Exercise the takeover state machine without touching the real desktop.
 */
function checkTakeover() {
  const watcher = createTakeoverWatcher()
  watcher.markExpected({ x: 100, y: 100 })
  check('the plugin\'s own move is not a takeover', watcher.sampleCursor({ x: 100, y: 100 }, 0) === null)
  check('drift below the threshold is ignored', watcher.sampleCursor({ x: 130, y: 100 }, 10) === null)
  const mouse = watcher.sampleCursor({ x: 160, y: 100 }, 20)
  check('drift beyond the threshold cancels control', mouse !== null && mouse.reason === 'mouse', JSON.stringify(mouse))
  check(
    'the cancel message sends the model back to pc_screen',
    typeof mouse?.message === 'string' && mouse.message.includes('pc_screen'),
    mouse?.message,
  )
  watcher.reset()
  check('reset clears the cancellation', watcher.cancelled === null)

  const keyboard = createTakeoverWatcher()
  check('one Alt tap is not enough', keyboard.sampleAlt(true, 0) === null && keyboard.sampleAlt(false, 40) === null)
  const alt = keyboard.sampleAlt(true, 300)
  check('two quick Alt taps cancel control', alt !== null && alt.reason === 'alt', JSON.stringify(alt))

  const slow = createTakeoverWatcher()
  slow.sampleAlt(true, 0)
  slow.sampleAlt(false, 40)
  slow.sampleAlt(true, 2000)
  check('slow Alt taps are ignored', slow.cancelled === null)

  const disabled = createTakeoverWatcher()
  disabled.configure({ distancePx: 0, altTaps: 0 })
  disabled.markExpected({ x: 0, y: 0 })
  disabled.sampleCursor({ x: 400, y: 400 }, 0)
  disabled.sampleAlt(true, 0)
  disabled.sampleAlt(false, 20)
  disabled.sampleAlt(true, 60)
  check('a zero setting disables both signals', disabled.cancelled === null)
}

/**
 * Exercise the backend decision table without capturing anything.
 */
function checkBackendChoice() {
  const monitor = { x: 0, y: 0, width: 1680, height: 1050, primary: true }
  const area = { x: 0, y: 0, width: 800, height: 600 }
  check('auto prefers dxgi', chooseCaptureBackend({ requested: 'auto', area, monitors: [monitor], failure: null }).backend === 'dxgi')
  check('gdi is honoured', chooseCaptureBackend({ requested: 'gdi', area, monitors: [monitor], failure: null }).backend === 'gdi')
  check('dxgi is honoured', chooseCaptureBackend({ requested: 'dxgi', area, monitors: [monitor], failure: null }).backend === 'dxgi')
  const remembered = chooseCaptureBackend({ requested: 'auto', area, monitors: [monitor], failure: { reason: 'access denied' } })
  check('a remembered failure falls back', remembered.backend === 'gdi' && remembered.reason === 'access denied', JSON.stringify(remembered))
  const spanning = chooseCaptureBackend({
    requested: 'auto',
    area: { x: 1000, y: 0, width: 1200, height: 600 },
    monitors: [monitor, { x: 1680, y: 0, width: 800, height: 600 }],
    failure: null,
  })
  check('a region spanning outputs falls back', spanning.backend === 'gdi' && /spans/.test(spanning.reason ?? ''), JSON.stringify(spanning))
  check('monitorContains is exact', monitorContains(monitor, area) === true && monitorContains(monitor, { x: 1600, y: 0, width: 200, height: 100 }) === false)
  check('capture backends are listed', JSON.stringify(CAPTURE_BACKENDS) === '["auto","gdi","dxgi"]', JSON.stringify(CAPTURE_BACKENDS))
}

/**
 * Exercise the flat-frame detector the screenshot text relies on.
 */
function checkUniformNote() {
  const white = Buffer.alloc(8 * 8 * 3, 255)
  check('a white frame is called out', /almost entirely white/.test(uniformFrameNote(white, 8, 8) ?? ''), String(uniformFrameNote(white, 8, 8)))
  const black = Buffer.alloc(8 * 8 * 3, 0)
  check('a black frame is called out', /almost entirely black/.test(uniformFrameNote(black, 8, 8) ?? ''), String(uniformFrameNote(black, 8, 8)))
  const varied = Buffer.alloc(8 * 8 * 3)
  for (let index = 0; index < varied.length; index += 1) varied[index] = index % 256
  check('a normal frame is left alone', uniformFrameNote(varied, 8, 8) === undefined, String(uniformFrameNote(varied, 8, 8)))
}

/**
 * Exercise the DXGI helper protocol with stub children: success, reported
 * failure, crash and hang. None of these touch the real desktop.
 */
async function checkDxgiProtocol() {
  fs.mkdirSync(outDir, { recursive: true })
  const okay = path.join(outDir, 'dxgi-stub-ok.mjs')
  const failing = path.join(outDir, 'dxgi-stub-fail.mjs')
  const crashing = path.join(outDir, 'dxgi-stub-crash.mjs')
  const hanging = path.join(outDir, 'dxgi-stub-hang.mjs')
  fs.writeFileSync(okay, [
    'const pixels = Buffer.alloc(4 * 2 * 4)',
    'for (let index = 0; index < pixels.length; index += 1) pixels[index] = (index * 7) & 0xff',
    "process.stdout.write(JSON.stringify({ ok: true, width: 4, height: 2, stride: 16, format: 'bgra', ms: 1, protected: false }) + '\\n')",
    'process.stdout.write(pixels)',
  ].join('\n'))
  fs.writeFileSync(failing, [
    "process.stderr.write(JSON.stringify({ ok: false, stage: 'duplication', reason: 'access denied: stub', hr: 0x80070005 }) + '\\n')",
    'process.exit(1)',
  ].join('\n'))
  fs.writeFileSync(crashing, 'process.exit(3)\n')
  fs.writeFileSync(hanging, 'setTimeout(() => {}, 5000)\n')
  const saved = process.env.DSH_PC_CONTROL_DXGI_HELPER
  try {
    process.env.DSH_PC_CONTROL_DXGI_HELPER = okay
    resetDxgiFailure()
    const frame = await captureWithDxgi({ x: 0, y: 0, width: 4, height: 2 }, { timeoutMs: 3000 })
    check('helper protocol round trip', frame.bgra.length === 32 && frame.bgra[1] === 7 && frame.width === 4 && frame.height === 2,
      `${frame.width}x${frame.height} bytes=${frame.bgra.length} backend=${frame.backend}`)
    check('a good run clears the failure', recentDxgiFailure() === null)

    process.env.DSH_PC_CONTROL_DXGI_HELPER = failing
    let reported = ''
    try {
      await captureWithDxgi({ x: 0, y: 0, width: 4, height: 2 }, { timeoutMs: 3000 })
    } catch (error) {
      reported = error instanceof Error ? error.message : String(error)
    }
    check('a reported failure surfaces its reason', /access denied: stub/.test(reported), reported)
    check('the failure is remembered', (recentDxgiFailure()?.reason ?? '').includes('access denied'), JSON.stringify(recentDxgiFailure()))

    process.env.DSH_PC_CONTROL_DXGI_HELPER = crashing
    let crashed = ''
    try {
      await captureWithDxgi({ x: 0, y: 0, width: 4, height: 2 }, { timeoutMs: 3000 })
    } catch (error) {
      crashed = error instanceof Error ? error.message : String(error)
    }
    check('a crashing helper fails the capture cleanly', crashed !== '', crashed)

    process.env.DSH_PC_CONTROL_DXGI_HELPER = hanging
    const started = Date.now()
    let timedOut = ''
    try {
      await captureWithDxgi({ x: 0, y: 0, width: 4, height: 2 }, { timeoutMs: 300 })
    } catch (error) {
      timedOut = error instanceof Error ? error.message : String(error)
    }
    const waited = Date.now() - started
    check('a hanging helper times out', /timed out|did not answer/.test(timedOut) && waited < 5000, `${waited} ms: ${timedOut}`)
  } finally {
    if (saved === undefined) delete process.env.DSH_PC_CONTROL_DXGI_HELPER
    else process.env.DSH_PC_CONTROL_DXGI_HELPER = saved
    resetDxgiFailure()
  }
}

try {
  await checkPlugin()
  checkScripts()
  checkGamepad()
  checkTakeover()
  checkBackendChoice()
  checkUniformNote()
  await checkDxgiProtocol()
  checkFit()
  checkPng()
  await loadWin32()
  checkWindows()
  await checkCursor()
  await checkScreen()
  if (e2e) await checkEndToEnd()
} catch (error) {
  failures += 1
  console.log(`FAIL uncaught: ${error instanceof Error ? error.stack : String(error)}`)
  releaseAll()
} finally {
  releaseAll()
}

console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`)
process.exitCode = failures === 0 ? 0 : 1
