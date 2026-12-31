/**
 * Manual probe for the DXGI capture helper.
 *
 * Runs the production helper exactly the way the plugin does, prints frame
 * statistics, optionally saves a PNG to eyeball, and can diff the result
 * against the GDI backend.
 *
 * Usage (Electron runtime, same as the plugin):
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness>.exe" dxgi-probe.mjs [--area x,y,w,h] [--save out.png] [--gdi]
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bgraToRgb, encodePngRgb } from '../lib/png.js'
import { captureRegion, loadWin32, screenMetrics } from '../lib/win32.js'

const here = dirname(fileURLToPath(import.meta.url))
const child = join(here, '..', 'lib', 'dxgi-child.mjs')

/**
 * Read `--name value` from argv.
 * @param {string} name - flag name including dashes.
 * @param {string} [fallback] - value when the flag is absent.
 * @returns {string|undefined} the value.
 */
function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const metrics = (() => {
  try {
    return screenMetrics()
  } catch {
    return { virtual: { x: 0, y: 0, width: 1680, height: 1050 } }
  }
})()

const areaArg = arg('--area')
const area = areaArg === undefined
  ? { ...metrics.virtual }
  : (() => {
      const [x, y, width, height] = areaArg.split(',').map((value) => Number.parseInt(value, 10))
      return { x, y, width, height }
    })()

const request = JSON.stringify({ ...area, timeoutMs: 15000 })
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  DSH_PC_CONTROL_DXGI_DEBUG: '1',
  DSH_PC_CONTROL_DXGI_ARGS: request,
}
const started = Date.now()
const run = spawnSync(process.execPath, [child], { env, windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
const elapsed = Date.now() - started

if (run.stderr !== null && run.stderr.length > 0) process.stderr.write(run.stderr)
if (run.status !== 0) {
  console.log(`dxgi capture FAILED status=${run.status} after ${elapsed} ms`)
  process.exitCode = 1
} else {
  const newline = run.stdout.indexOf(0x0a)
  const meta = JSON.parse(run.stdout.subarray(0, newline).toString('utf8'))
  const bgra = run.stdout.subarray(newline + 1)
  console.log(`dxgi capture ok: ${meta.width}x${meta.height} stride=${meta.stride} bytes=${bgra.length} helper=${meta.ms}ms total=${elapsed}ms protected=${meta.protected}`)

  const rgb = bgraToRgb(bgra, meta.width, meta.height)
  const step = Math.max(1, Math.floor((meta.width * meta.height) / 20000))
  const colors = new Set()
  let min = 255
  let max = 0
  let sum = 0
  let count = 0
  for (let index = 0; index < meta.width * meta.height; index += step) {
    const offset = index * 3
    const red = rgb[offset]
    const green = rgb[offset + 1]
    const blue = rgb[offset + 2]
    colors.add((red << 16) | (green << 8) | blue)
    for (const channel of [red, green, blue]) {
      if (channel < min) min = channel
      if (channel > max) max = channel
      sum += channel
      count += 1
    }
  }
  console.log(`pixels: sampled=${count / 3} distinctColors=${colors.size} min=${min} max=${max} mean=${(sum / count).toFixed(1)}`)
  if (colors.size === 1) console.log('WARNING: the frame is a single colour, the output may be blank or protected')

  const save = arg('--save')
  if (save !== undefined) {
    const png = encodePngRgb(rgb, meta.width, meta.height)
    mkdirSync(dirname(save), { recursive: true })
    writeFileSync(save, png)
    console.log(`saved ${save} (${png.length} bytes)`)
  }

  if (process.argv.includes('--gdi')) {
    await loadWin32()
    const gdi = captureRegion(area)
    const compare = bgraToRgb(gdi.bgra, gdi.width, gdi.height)
    let difference = 0
    let samples = 0
    const sampleStep = Math.max(1, Math.floor((gdi.width * gdi.height) / 20000))
    for (let index = 0; index < gdi.width * gdi.height; index += sampleStep) {
      const offset = index * 3
      difference += Math.abs(rgb[offset] - compare[offset])
      difference += Math.abs(rgb[offset + 1] - compare[offset + 1])
      difference += Math.abs(rgb[offset + 2] - compare[offset + 2])
      samples += 3
    }
    console.log(`gdi compare: ${gdi.width}x${gdi.height} meanAbsDiff=${(difference / samples).toFixed(2)} (0 means the backends agree)`)
  }
}
