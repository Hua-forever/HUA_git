/**
 * Screenshot pipeline: capture a screen region, shrink it into the vision
 * token budget and encode a PNG.
 *
 * The scale factor between the PNG and the screen is computed here and is the
 * only mapping the model has to use, so the two are produced together.
 *
 * @module dsh-pc-control/screen
 */
import { decodePngDimensions, encodePngRgb, bgraToRgb } from './png.js'
import { visionFit } from './fit.js'
import { captureRegion, cursorPosition, foregroundWindow, listMonitors, screenMetrics } from './win32.js'
import { captureWithDxgi, recentDxgiFailure } from './dxgi.js'
import { chooseCaptureBackend } from './backend.js'
import { formatFactor } from './util.js'

/**
 * Box-filter downscale of packed RGB pixels.
 * @param rgb - source pixels, row-major top-down.
 * @param width - source width.
 * @param height - source height.
 * @param targetWidth - destination width.
 * @param targetHeight - destination height.
 * @returns Downscaled pixels.
 */
export function downscaleRgb(rgb, width, height, targetWidth, targetHeight) {
  if (targetWidth === width && targetHeight === height) return rgb
  const out = Buffer.allocUnsafe(targetWidth * targetHeight * 3)
  const xRatio = width / targetWidth
  const yRatio = height / targetHeight
  for (let targetY = 0; targetY < targetHeight; targetY += 1) {
    const sourceY0 = Math.floor(targetY * yRatio)
    const sourceY1 = Math.min(height, Math.max(sourceY0 + 1, Math.ceil((targetY + 1) * yRatio)))
    for (let targetX = 0; targetX < targetWidth; targetX += 1) {
      const sourceX0 = Math.floor(targetX * xRatio)
      const sourceX1 = Math.min(width, Math.max(sourceX0 + 1, Math.ceil((targetX + 1) * xRatio)))
      let red = 0
      let green = 0
      let blue = 0
      let count = 0
      for (let sourceY = sourceY0; sourceY < sourceY1; sourceY += 1) {
        let source = (sourceY * width + sourceX0) * 3
        for (let sourceX = sourceX0; sourceX < sourceX1; sourceX += 1) {
          red += rgb[source]
          green += rgb[source + 1]
          blue += rgb[source + 2]
          source += 3
          count += 1
        }
      }
      const target = (targetY * targetWidth + targetX) * 3
      out[target] = Math.round(red / count)
      out[target + 1] = Math.round(green / count)
      out[target + 2] = Math.round(blue / count)
    }
  }
  return out
}

/**
 * Resolve the requested capture rectangle against the virtual desktop.
 * @param args - tool arguments that may carry x/y/width/height.
 * @param metrics - virtual desktop metrics.
 * @returns Screen rectangle in virtual-screen pixels.
 */
export function resolveCaptureArea(args, metrics) {
  const virtual = metrics.virtual
  const given = [args.x, args.y, args.width, args.height].filter((value) => value !== undefined && value !== null)
  if (given.length === 0) return { ...virtual }
  if (given.length !== 4) {
    throw new Error('pc_screen needs all four of x, y, width and height to crop a region, or none of them to capture the whole virtual desktop')
  }
  for (const [name, value] of [['x', args.x], ['y', args.y], ['width', args.width], ['height', args.height]]) {
    if (!Number.isInteger(value)) throw new Error(`pc_screen ${name} must be an integer`)
  }
  if (args.width < 1 || args.height < 1) throw new Error('pc_screen width and height must be positive')
  const area = { x: args.x, y: args.y, width: args.width, height: args.height }
  const inside = area.x >= virtual.x
    && area.y >= virtual.y
    && area.x + area.width <= virtual.x + virtual.width
    && area.y + area.height <= virtual.y + virtual.height
  if (!inside) {
    throw new Error(`pc_screen region ${area.width}x${area.height} at ${area.x},${area.y} leaves the virtual desktop ${virtual.width}x${virtual.height} at ${virtual.x},${virtual.y}`)
  }
  return area
}

/**
 * Detect a capture that is one flat colour, which usually means the window did
 * not render rather than the desktop being plain.
 *
 * @param rgb - packed RGB pixels.
 * @param width - image width.
 * @param height - image height.
 * @returns A note for the model, or undefined for a normal frame.
 */
export function uniformFrameNote(rgb, width, height) {
  const pixels = width * height
  if (pixels === 0) return undefined
  const step = Math.max(1, Math.floor(pixels / 4096))
  let firstRed = -1
  let firstGreen = 0
  let firstBlue = 0
  let same = 0
  let sampled = 0
  for (let index = 0; index < pixels; index += step) {
    const offset = index * 3
    const red = rgb[offset]
    const green = rgb[offset + 1]
    const blue = rgb[offset + 2]
    if (firstRed === -1) {
      firstRed = red
      firstGreen = green
      firstBlue = blue
    }
    sampled += 1
    if (red === firstRed && green === firstGreen && blue === firstBlue) same += 1
  }
  if (sampled === 0 || same / sampled < 0.99) return undefined
  if (firstRed > 250 && firstGreen > 250 && firstBlue > 250) {
    return 'the capture is almost entirely white; if a game was expected, its window may be minimized, stalled, or protected from screen capture'
  }
  if (firstRed < 5 && firstGreen < 5 && firstBlue < 5) {
    return 'the capture is almost entirely black; if a game was expected, its window may be minimized, stalled, or protected from screen capture'
  }
  return undefined
}

/**
 * Capture a region with the best available backend and turn it into a PNG the
 * vision pipeline keeps as-is.
 *
 * DXGI runs first so DirectX windows and games appear instead of a blank frame;
 * GDI answers when DXGI cannot serve the request, and the screenshot text says
 * why.
 *
 * @param area - screen rectangle in virtual-screen pixels.
 * @param options - capture options (`maxImageTokens`, `backend`, `dxgiTimeoutMs`).
 * @returns PNG bytes, image geometry, timing and which backend served it.
 */
export async function buildScreenshot(area, options = {}) {
  const captureStarted = Date.now()
  const requested = options.backend ?? 'auto'
  let monitors = []
  try {
    monitors = listMonitors()
  } catch {
    monitors = []
  }
  const decision = chooseCaptureBackend({ requested, area, monitors, failure: recentDxgiFailure() })
  let frame = null
  let fallbackReason = decision.reason
  if (decision.backend === 'dxgi') {
    try {
      frame = await captureWithDxgi(area, { timeoutMs: options.dxgiTimeoutMs })
    } catch (error) {
      if (requested === 'dxgi') {
        throw new Error(`DXGI capture failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      fallbackReason = error instanceof Error ? error.message : String(error)
    }
  }
  if (frame === null) {
    const gdi = captureRegion(area)
    frame = { bgra: gdi.bgra, width: gdi.width, height: gdi.height, backend: 'gdi' }
  }
  const captureMs = Date.now() - captureStarted
  const encodeStarted = Date.now()
  const rgb = bgraToRgb(frame.bgra, frame.width, frame.height)
  const fit = visionFit(frame.width, frame.height, options.maxImageTokens)
  const pixels = fit.downscaled ? downscaleRgb(rgb, frame.width, frame.height, fit.width, fit.height) : rgb
  const png = encodePngRgb(pixels, fit.width, fit.height)
  const imageMs = Date.now() - encodeStarted
  const dimensions = decodePngDimensions(png)
  if (dimensions.width !== fit.width || dimensions.height !== fit.height) {
    throw new Error(`encoded image is ${dimensions.width}x${dimensions.height}, expected ${fit.width}x${fit.height}`)
  }
  const capture = { backend: frame.backend }
  if (fallbackReason !== undefined && fallbackReason !== '') capture.fallbackReason = fallbackReason
  if (frame.note !== undefined) capture.note = frame.note
  return {
    png,
    area,
    image: { width: fit.width, height: fit.height, bytes: png.length },
    scale: fit.scale,
    downscaled: fit.downscaled,
    captureMs,
    imageMs,
    capture,
    blankNote: uniformFrameNote(pixels, fit.width, fit.height),
  }
}

/**
 * Collect the live desktop context reported next to a screenshot.
 * @returns Screen, cursor, foreground window and monitor facts.
 */
export function captureContext() {
  const metrics = screenMetrics()
  return {
    screen: metrics.screen,
    virtual: metrics.virtual,
    dpi: metrics.dpi,
    cursor: cursorPosition(),
    foreground: foregroundWindow(),
    monitors: listMonitors(),
  }
}

/**
 * Render the screenshot envelope the model reads before the image.
 * @param result - assembled screenshot value.
 * @returns Plain text, one fact per line.
 */
export function describeScreenshot(result) {
  const { area, image, context } = result
  const scale = result.scale
  const lines = []
  lines.push(`virtual desktop ${context.virtual.width}x${context.virtual.height} at ${context.virtual.x},${context.virtual.y}; area ${area.width}x${area.height} at ${area.x},${area.y}; image ${image.width}x${image.height} (scale ${formatFactor(scale)} image px per screen px)`)
  const foreground = context.foreground
  lines.push(foreground === null || foreground === undefined
    ? 'foreground: none'
    : `foreground: hwnd ${foreground.hwnd} "${foreground.title}" (${foreground.process || 'unknown'})`)
  lines.push(`cursor: ${context.cursor.x},${context.cursor.y}; dpi ${context.dpi}; monitors ${context.monitors.map((monitor) => `${monitor.width}x${monitor.height}+${monitor.x}+${monitor.y}${monitor.primary ? ' primary' : ''}`).join(', ')}`)
  if (scale === 1) {
    lines.push('coordinates: image pixels equal screen pixels 1:1; use image coordinates directly')
  } else {
    lines.push(`coordinates: screenX = ${area.x} + round(imageX / ${formatFactor(scale)}), screenY = ${area.y} + round(imageY / ${formatFactor(scale)})`)
  }
  lines.push(`timing: capture ${result.captureMs} ms, encode ${result.imageMs} ms`)
  const capture = result.capture ?? { backend: 'gdi' }
  const reason = typeof capture.fallbackReason === 'string' && capture.fallbackReason !== ''
    ? ` (DXGI unavailable: ${capture.fallbackReason})`
    : ''
  lines.push(`capture: ${capture.backend}${reason}`)
  if (typeof capture.note === 'string' && capture.note !== '') lines.push(`capture note: ${capture.note}`)
  if (typeof result.blankNote === 'string' && result.blankNote !== '') lines.push(`image note: ${result.blankNote}`)
  return lines.join('\n')
}
