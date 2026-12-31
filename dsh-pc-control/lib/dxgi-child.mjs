/**
 * DXGI Desktop Duplication capture helper.
 *
 * Runs in a child process, never inside the host: the COM calls below walk raw
 * vtables, and a wrong index would abort the whole process. Isolating them
 * means a bad call costs one screenshot instead of the DSH session.
 *
 * Protocol (stdout):
 *   one JSON line  {"ok":true,"width":W,"height":H,"stride":W*4,"format":"bgra","ms":n,"protected":false}
 *   then the tightly packed BGRA bytes for the requested region
 * On failure it writes one JSON line to stderr and exits 1:
 *   {"ok":false,"stage":"device|output|duplication|frame|format|crop","reason":"…","hr":n}
 *
 * Requests arrive through DSH_PC_CONTROL_DXGI_ARGS as JSON
 * `{x,y,width,height,timeoutMs}` in virtual-screen pixels.
 *
 * @module dsh-pc-control/dxgi-child
 */

import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Relative location of the shipped koffi entry inside an Electron resources dir. */
const SHIPPED_KOFFI = ['app.asar.unpacked', 'dsh', 'node_modules', 'koffi', 'src', 'koffi', 'index.js']

/** Constants from d3d11.h / dxgi.h / dxgi1_2.h. */
const D3D_DRIVER_TYPE_HARDWARE = 1
const D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20
const D3D11_SDK_VERSION = 7
const D3D_FEATURE_LEVELS = [0xb100, 0xb000, 0xa100, 0xa000, 0x9300, 0x9200, 0x9100]
const DXGI_FORMAT_B8G8R8A8_UNORM = 87
const DXGI_FORMAT_R8G8B8A8_UNORM = 28
const D3D11_USAGE_STAGING = 3
const D3D11_CPU_ACCESS_READ = 0x20000
const D3D11_MAP_READ = 1
const DXGI_ERROR_NOT_FOUND = 0x887a0002
const DXGI_ERROR_ACCESS_LOST = 0x887a0026
const DXGI_ERROR_WAIT_TIMEOUT = 0x887a0027
const S_OK = 0
const S_FALSE = 1

/** Rotation values that mean "upright". */
const UPRIGHT_ROTATIONS = new Set([0, 1])

/** Interface IDs, encoded the way Windows keeps them in memory (Data1-3 little endian). */
const GUID = {
  IDXGIDevice: Buffer.from([0xfa, 0x77, 0xec, 0x54, 0x77, 0x13, 0xe6, 0x44, 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c]),
  IDXGIOutput1: Buffer.from([0xa8, 0xde, 0xcd, 0x00, 0x9b, 0x93, 0x83, 0x4b, 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc]),
  ID3D11Texture2D: Buffer.from([0xf2, 0xaa, 0x15, 0x6f, 0x08, 0xd2, 0x89, 0x4e, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c]),
}

/** Loaded koffi module, filled in by main(). */
let k = null

/**
 * Print one diagnostic line when DSH_PC_CONTROL_DXGI_DEBUG is set.
 * @param message - text to log.
 */
function debug(message) {
  if (process.env.DSH_PC_CONTROL_DXGI_DEBUG === '1') process.stderr.write(`[dxgi] ${message}\n`)
}

/**
 * Report a failure in the protocol shape and exit non-zero.
 * @param stage - which step failed.
 * @param reason - human readable cause.
 * @param hr - optional HRESULT.
 */
function fail(stage, reason, hr) {
  const payload = { ok: false, stage, reason }
  if (hr !== undefined) payload.hr = hr >>> 0
  process.stderr.write(`${JSON.stringify(payload)}\n`)
  process.exit(1)
}

/**
 * Format an HRESULT for a reason string.
 * @param hr - signed 32-bit result.
 * @returns hex text.
 */
function hex(hr) {
  return `0x${(hr >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Absolute path of the koffi entry this child should import.
 * @returns file path.
 */
function koffiEntry() {
  const override = process.env.DSH_PC_CONTROL_KOFFI
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const resources = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
  return join(resources, ...SHIPPED_KOFFI)
}

/**
 * Read and validate the capture request.
 * @returns `{x,y,width,height,timeoutMs}`.
 */
function readRequest() {
  const raw = process.env.DSH_PC_CONTROL_DXGI_ARGS
  if (typeof raw !== 'string' || raw === '') fail('request', 'DSH_PC_CONTROL_DXGI_ARGS is missing')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail('request', 'DSH_PC_CONTROL_DXGI_ARGS is not valid JSON')
  }
  const request = {
    x: parsed.x,
    y: parsed.y,
    width: parsed.width,
    height: parsed.height,
    timeoutMs: Number.isInteger(parsed.timeoutMs) ? parsed.timeoutMs : 4000,
  }
  for (const field of ['x', 'y']) {
    if (!Number.isInteger(request[field])) fail('request', `${field} must be an integer`)
  }
  for (const field of ['width', 'height']) {
    if (!Number.isInteger(request[field]) || request[field] < 1) fail('request', `${field} must be a positive integer`)
  }
  return request
}

/**
 * Define a koffi prototype once, tolerating a second generation in one process.
 * @param text - full prototype.
 * @returns prototype type.
 */
function proto(text) {
  const name = text.split('(')[0].trim().split(/\s+/).pop()
  try {
    return k.proto(text)
  } catch {
    return k.type(name)
  }
}

/**
 * Read one vtable slot.
 * @param iface - COM interface pointer.
 * @param index - slot index.
 * @returns function pointer.
 */
function slot(iface, index) {
  const vtable = k.decode(iface, 0, 'void *')
  return k.decode(vtable, index * 8, 'void *')
}

/**
 * Call one COM method through its vtable slot.
 * @param type - prototype declared with proto().
 * @param iface - COM interface pointer (the `this` argument).
 * @param index - vtable slot.
 * @param rest - remaining arguments.
 * @returns the call result.
 */
function com(type, iface, index, ...rest) {
  return k.call(slot(iface, index), type, iface, ...rest)
}

/**
 * Test whether a rectangle sits inside another.
 * @param outer - `{left,top,right,bottom}`.
 * @param area - `{x,y,width,height}`.
 * @returns true when fully contained.
 */
function contains(outer, area) {
  return area.x >= outer.left
    && area.y >= outer.top
    && area.x + area.width <= outer.right
    && area.y + area.height <= outer.bottom
}

/**
 * Build a D3D11_TEXTURE2D_DESC buffer for a staging texture.
 * @param width - texture width.
 * @param height - texture height.
 * @param format - DXGI format.
 * @returns 44-byte descriptor.
 */
function stagingDesc(width, height, format) {
  const desc = Buffer.alloc(44)
  desc.writeUInt32LE(width, 0)
  desc.writeUInt32LE(height, 4)
  desc.writeUInt32LE(1, 8) // MipLevels
  desc.writeUInt32LE(1, 12) // ArraySize
  desc.writeUInt32LE(format, 16)
  desc.writeUInt32LE(1, 20) // SampleDesc.Count
  desc.writeUInt32LE(0, 24) // SampleDesc.Quality
  desc.writeUInt32LE(D3D11_USAGE_STAGING, 28)
  desc.writeUInt32LE(0, 32) // BindFlags
  desc.writeUInt32LE(D3D11_CPU_ACCESS_READ, 36)
  desc.writeUInt32LE(0, 40) // MiscFlags
  return desc
}

/**
 * Swap the red and blue channels in place (RGBA frames from some drivers).
 * @param pixels - tightly packed RGBA bytes.
 */
function rgbaToBgra(pixels) {
  for (let offset = 0; offset + 3 < pixels.length; offset += 4) {
    const red = pixels[offset]
    pixels[offset] = pixels[offset + 2]
    pixels[offset + 2] = red
  }
}

/**
 * Test whether a frame looks like a freshly initialised, empty surface.
 *
 * @param pixels - tightly packed pixels.
 * @returns true when every sampled byte is zero.
 */
function looksEmpty(pixels) {
  const step = Math.max(1, Math.floor(pixels.length / 4096))
  for (let offset = 0; offset < pixels.length; offset += step) {
    if (pixels[offset] !== 0) return false
  }
  return true
}

/**
 * Capture one region through Desktop Duplication.
 * @param request - validated request.
 * @returns `{pixels, width, height, ms, protected}`.
 */
async function capture(request) {
  const started = Date.now()
  const d3d11 = k.load('d3d11.dll')

  const D3D11CreateDevice = d3d11.func('int __stdcall D3D11CreateDevice(void *adapter, int driverType, void *software, uint32_t flags, const void *featureLevels, uint32_t featureLevelCount, uint32_t sdkVersion, _Out_ void **device, _Out_ uint32_t *featureLevel, _Out_ void **context)')
  const QueryInterface = proto('int __stdcall QI(void *self, const void *riid, _Out_ void **ppv)')
  const Release = proto('uint32_t __stdcall Release(void *self)')
  const GetAdapter = proto('int __stdcall GetAdapter(void *self, _Out_ void **adapter)')
  const EnumOutputs = proto('int __stdcall EnumOutputs(void *self, uint32_t index, _Out_ void **output)')
  const GetOutputDesc = proto('int __stdcall GetOutputDesc(void *self, _Out_ uint8_t *desc)')
  const DuplicateOutput = proto('int __stdcall DuplicateOutput(void *self, void *device, _Out_ void **duplication)')
  const AcquireNextFrame = proto('int __stdcall AcquireNextFrame(void *self, uint32_t timeoutMs, _Out_ uint8_t *frameInfo, _Out_ void **resource)')
  const ReleaseFrame = proto('int __stdcall ReleaseFrame(void *self)')
  const GetTextureDesc = proto('void __stdcall GetTextureDesc(void *self, _Out_ uint8_t *desc)')
  const CreateTexture2D = proto('int __stdcall CreateTexture2D(void *self, const void *desc, const void *initialData, _Out_ void **texture)')
  const CopyResource = proto('void __stdcall CopyResource(void *self, void *destination, void *source)')
  const Unmap = proto('void __stdcall Unmap(void *self, void *resource, uint32_t subresource)')
  let MAPPED
  try {
    MAPPED = k.struct('DSHP_MAPPED_SUBRESOURCE', { pData: 'void *', RowPitch: 'uint32_t', DepthPitch: 'uint32_t' })
  } catch {
    MAPPED = k.type('DSHP_MAPPED_SUBRESOURCE')
  }
  const Map = proto('int __stdcall Map(void *self, void *resource, uint32_t subresource, uint32_t mapType, uint32_t mapFlags, _Out_ DSHP_MAPPED_SUBRESOURCE *mapped)')

  const owned = []
  /** Track an interface for release and return it. */
  const own = (iface) => {
    if (iface !== null && iface !== undefined) owned.push(iface)
    return iface
  }
  /** Release everything in reverse acquisition order. */
  const releaseAll = () => {
    while (owned.length > 0) {
      const iface = owned.pop()
      try {
        com(Release, iface, 2)
      } catch {
        // A failed release must not mask the original failure.
      }
    }
  }

  // 1. Device, immediate context, DXGI device and its adapter.
  const featureLevels = Buffer.alloc(4 * D3D_FEATURE_LEVELS.length)
  D3D_FEATURE_LEVELS.forEach((level, index) => featureLevels.writeUInt32LE(level, index * 4))
  const deviceOut = [null]
  const featureLevelOut = [0]
  const contextOut = [null]
  const deviceResult = D3D11CreateDevice(null, D3D_DRIVER_TYPE_HARDWARE, null, D3D11_CREATE_DEVICE_BGRA_SUPPORT, featureLevels, D3D_FEATURE_LEVELS.length, D3D11_SDK_VERSION, deviceOut, featureLevelOut, contextOut)
  if ((deviceResult >>> 0) !== S_OK && (deviceResult >>> 0) !== S_FALSE) fail('device', `D3D11CreateDevice failed with ${hex(deviceResult)}`, deviceResult)
  debug(`device=${hex(deviceResult)} featureLevel=0x${featureLevelOut[0].toString(16)}`)
  const device = own(deviceOut[0])
  const context = own(contextOut[0])

  const dxgiDeviceOut = [null]
  let hr = com(QueryInterface, device, 0, GUID.IDXGIDevice, dxgiDeviceOut)
  if ((hr >>> 0) !== S_OK) fail('device', `QueryInterface(IDXGIDevice) failed with ${hex(hr)}`, hr)
  const dxgiDevice = own(dxgiDeviceOut[0])

  const adapterOut = [null]
  hr = com(GetAdapter, dxgiDevice, 7, adapterOut)
  if ((hr >>> 0) !== S_OK) fail('device', `IDXGIDevice::GetAdapter failed with ${hex(hr)}`, hr)
  const adapter = own(adapterOut[0])

  // 2. Pick the output that contains the requested rectangle.
  const area = { x: request.x, y: request.y, width: request.width, height: request.height }
  let chosen = null
  let outputIndex = 0
  let guard = 0
  while (guard < 16) {
    guard += 1
    const outputOut = [null]
    hr = com(EnumOutputs, adapter, 7, outputIndex, outputOut)
    const code = hr >>> 0
    if (code === DXGI_ERROR_NOT_FOUND) break
    if (code !== S_OK) fail('output', `IDXGIAdapter::EnumOutputs(${outputIndex}) failed with ${hex(hr)}`, hr)
    if (outputOut[0] === null || outputOut[0] === undefined) break
    const output = outputOut[0]
    const desc = Buffer.alloc(96)
    const descResult = com(GetOutputDesc, output, 7, desc)
    if ((descResult >>> 0) !== S_OK) {
      try { com(Release, output, 2) } catch { /* ignore */ }
      fail('output', `IDXGIOutput::GetDesc(${outputIndex}) failed with ${hex(descResult)}`, descResult)
    }
    const bounds = { left: desc.readInt32LE(64), top: desc.readInt32LE(68), right: desc.readInt32LE(72), bottom: desc.readInt32LE(76) }
    const rotation = desc.readInt32LE(84)
    debug(`output ${outputIndex}: ${bounds.left},${bounds.top} ${bounds.right - bounds.left}x${bounds.bottom - bounds.top} rotation=${rotation}`)
    if (rotation === 0 || rotation === 1) {
      if (contains(bounds, area)) {
        chosen = { output, bounds, index: outputIndex }
        break
      }
    } else if (contains(bounds, area)) {
      try { com(Release, output, 2) } catch { /* ignore */ }
      fail('output', `the output under the request is rotated (${rotation}); DXGI capture needs an upright output`)
    }
    try { com(Release, output, 2) } catch { /* ignore */ }
    outputIndex += 1
  }
  if (chosen === null) fail('output', `no DXGI output contains ${area.width}x${area.height} at ${area.x},${area.y}`)
  const output = own(chosen.output)

  const output1Out = [null]
  hr = com(QueryInterface, output, 0, GUID.IDXGIOutput1, output1Out)
  if ((hr >>> 0) !== S_OK) fail('duplication', `QueryInterface(IDXGIOutput1) failed with ${hex(hr)}`, hr)
  const output1 = own(output1Out[0])

  const duplicationOut = [null]
  hr = com(DuplicateOutput, output1, 22, device, duplicationOut)
  const duplicationCode = hr >>> 0
  if (duplicationCode === 0x80070005) fail('duplication', 'access denied: another capture is running, this is an RDP session, or the output is protected')
  if (duplicationCode !== S_OK) fail('duplication', `IDXGIOutput1::DuplicateOutput failed with ${hex(hr)}`, hr)
  const duplication = own(duplicationOut[0])

  // 3. Grab a frame. A freshly created duplication can hand out an empty frame
  //    (present time 0, black pixels), so retry until a real desktop image
  //    arrives and keep the last frame as a fallback.
  const rowBytes = area.width * 4
  let fallback = null
  const releaseOne = (iface) => {
    if (iface === null || iface === undefined) return
    try {
      com(Release, iface, 2)
    } catch {
      // A failed release must not mask the original failure.
    }
  }
  try {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const info = Buffer.alloc(64)
      const resourceOut = [null]
      const result = com(AcquireNextFrame, duplication, 8, 150, info, resourceOut)
      const code = result >>> 0
      if (code === DXGI_ERROR_WAIT_TIMEOUT) {
        debug(`acquire timeout on attempt ${attempt}`)
        await new Promise((resolve) => setTimeout(resolve, 60))
        continue
      }
      if (code === DXGI_ERROR_ACCESS_LOST) fail('frame', 'the desktop duplication was lost (display change or session change)')
      if (code !== S_OK) fail('frame', `IDXGIOutputDuplication::AcquireNextFrame failed with ${hex(result)}`, result)
      const presentTime = info.readBigInt64LE(0)
      const protectedContent = info.readInt32LE(24) !== 0
      const resource = resourceOut[0]
      let texture = null
      let staging = null
      try {
        const textureOut = [null]
        hr = com(QueryInterface, resource, 0, GUID.ID3D11Texture2D, textureOut)
        if ((hr >>> 0) !== S_OK) fail('frame', `QueryInterface(ID3D11Texture2D) failed with ${hex(hr)}`, hr)
        texture = textureOut[0]

        const textureDesc = Buffer.alloc(44)
        com(GetTextureDesc, texture, 10, textureDesc)
        const textureWidth = textureDesc.readUInt32LE(0)
        const textureHeight = textureDesc.readUInt32LE(4)
        const format = textureDesc.readUInt32LE(16)
        if (format !== DXGI_FORMAT_B8G8R8A8_UNORM && format !== DXGI_FORMAT_R8G8B8A8_UNORM) {
          fail('format', `unsupported frame format 0x${format.toString(16)} (only BGRA8/RGBA8)`)
        }
        const offsetX = area.x - chosen.bounds.left
        const offsetY = area.y - chosen.bounds.top
        if (offsetX < 0 || offsetY < 0 || offsetX + area.width > textureWidth || offsetY + area.height > textureHeight) {
          fail('crop', `crop ${offsetX},${offsetY} ${area.width}x${area.height} leaves the ${textureWidth}x${textureHeight} output frame`)
        }

        const stagingOut = [null]
        hr = com(CreateTexture2D, device, 5, stagingDesc(textureWidth, textureHeight, format), null, stagingOut)
        if ((hr >>> 0) !== S_OK) fail('frame', `ID3D11Device::CreateTexture2D failed with ${hex(hr)}`, hr)
        staging = stagingOut[0]

        com(CopyResource, context, 47, staging, texture)

        const mapped = {}
        hr = com(Map, context, 14, staging, 0, D3D11_MAP_READ, 0, mapped)
        if ((hr >>> 0) !== S_OK) fail('frame', `ID3D11DeviceContext::Map failed with ${hex(hr)}`, hr)
        const rowPitch = mapped.RowPitch
        let source
        try {
          if (!Number.isInteger(rowPitch) || rowPitch < rowBytes) fail('frame', `unexpected row pitch ${rowPitch}`)
          source = k.decode(mapped.pData, k.array('uint8_t', rowPitch * textureHeight))
        } finally {
          try { com(Unmap, context, 15, staging, 0) } catch { /* ignore */ }
        }

        const pixels = Buffer.allocUnsafe(rowBytes * area.height)
        for (let row = 0; row < area.height; row += 1) {
          const start = (offsetY + row) * rowPitch + offsetX * 4
          pixels.set(source.subarray(start, start + rowBytes), row * rowBytes)
        }
        if (format === DXGI_FORMAT_R8G8B8A8_UNORM) rgbaToBgra(pixels)
        const captured = { pixels, width: area.width, height: area.height, ms: Date.now() - started, protected: protectedContent }
        const empty = presentTime === 0n || looksEmpty(pixels)
        debug(`attempt ${attempt}: presentTime=${presentTime} protected=${protectedContent} empty=${empty}`)
        if (!empty) return captured
        fallback = captured
      } finally {
        // Drop every reference to the desktop image before asking for the next
        // frame: a held surface makes the following AcquireNextFrame fail with
        // DXGI_ERROR_INVALID_CALL.
        releaseOne(staging)
        releaseOne(texture)
        releaseOne(resource)
        try { com(ReleaseFrame, duplication, 14) } catch { /* ignore */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    if (fallback === null) fail('frame', 'no frame arrived within 450 ms')
    debug('returning the last frame even though it looked empty')
    return fallback
  } finally {
    releaseAll()
  }
}

/**
 * Entry point: parse the request, capture, write the protocol response.
 */
async function main() {
  const request = readRequest()
  const entry = koffiEntry()
  let imported
  try {
    imported = await import(pathToFileURL(entry).href)
  } catch (error) {
    fail('koffi', `cannot load the koffi entry at ${entry}: ${error instanceof Error ? error.message : String(error)}`)
  }
  k = imported.default ?? imported
  const result = await capture(request)
  const header = Buffer.from(`${JSON.stringify({
    ok: true,
    width: result.width,
    height: result.height,
    stride: result.width * 4,
    format: 'bgra',
    ms: result.ms,
    protected: result.protected,
  })}\n`, 'utf8')
  process.stdout.write(Buffer.concat([header, result.pixels]), () => process.exit(0))
}

main().catch((error) => {
  fail('unexpected', error instanceof Error ? error.message : String(error))
})
