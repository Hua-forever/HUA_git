/**
 * Win32 bindings through the koffi build that ships inside DSH.
 *
 * DSH itself links koffi for native work, so the plugin has no npm dependency:
 * it imports the unpacked ESM entry from the installation and declares the
 * handful of user32/gdi32/kernel32 prototypes it needs. Everything here is
 * loaded lazily on the first tool call, so a broken native binding only fails
 * that call instead of the whole plugin.
 *
 * @module dsh-pc-control/win32
 */
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sleep } from './util.js'

/** Size of one INPUT struct on x64 Windows. */
export const INPUT_SIZE = 40

/** Input struct type: mouse. */
export const INPUT_MOUSE = 0
/** Input struct type: keyboard. */
export const INPUT_KEYBOARD = 1

/** BitBlt raster operation: copy source pixels. */
const SRCCOPY = 0x00cc0020
/** SM_* indexes used below. */
const SM_CXSCREEN = 0
const SM_CYSCREEN = 1
const SM_XVIRTUALSCREEN = 76
const SM_YVIRTUALSCREEN = 77
const SM_CXVIRTUALSCREEN = 78
const SM_CYVIRTUALSCREEN = 79
const SM_CMONITORS = 80
/** DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 as a pseudo HANDLE. */
const PER_MONITOR_AWARE_V2 = -4
/** SW_RESTORE */
const SW_RESTORE = 9

/** Relative location of the shipped koffi entry inside an Electron resources dir. */
const SHIPPED_KOFFI = ['app.asar.unpacked', 'dsh', 'node_modules', 'koffi', 'src', 'koffi', 'index.js']

/** True when this process can use the Win32 bindings at all. */
export function platformSupported() {
  return process.platform === 'win32'
}

/**
 * Absolute path of the koffi ESM entry the plugin should import.
 * @returns File path; the environment override wins when set.
 */
export function resolveKoffiEntry() {
  const override = process.env.DSH_PC_CONTROL_KOFFI
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const resources = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
  return join(resources, ...SHIPPED_KOFFI)
}

/** Loaded binding, or null before the first successful load. */
let loaded = null
/** In-flight load, shared by concurrent first calls. */
let loading = null
/** Error raised by the most recent failed load, for diagnostics. */
let loadFailure = null

/**
 * The loaded binding.
 * @returns Binding record.
 */
export function win32() {
  if (loaded === null) throw new Error('Win32 bindings are not loaded yet')
  return loaded
}

/**
 * Last binding failure, if any.
 * @returns The error or null.
 */
export function win32Failure() {
  return loadFailure
}

/**
 * Define a named struct once, tolerating a re-run after a module reload.
 * @param koffi - koffi module.
 * @param name - type name.
 * @param fields - field name to koffi type name.
 * @returns The struct type.
 */
function defineStruct(koffi, name, fields) {
  try {
    return koffi.struct(name, fields)
  } catch {
    return koffi.type(name)
  }
}

/**
 * Register a callback prototype, tolerating a second module generation.
 *
 * koffi keeps one type registry per process, so a hot-reloaded plugin finds its
 * own names already taken; reuse the existing type instead of failing.
 *
 * @param koffi - loaded koffi module.
 * @param prototype - full prototype such as `bool __stdcall Name(intptr_t)`.
 * @returns The prototype type usable with `koffi.pointer`.
 */
function defineProto(koffi, prototype) {
  const declared = prototype.split('(')[0].trim().split(/\s+/).pop()
  try {
    return koffi.proto(prototype)
  } catch {
    return koffi.type(declared)
  }
}

/**
 * Load koffi and declare every Win32 prototype the plugin uses.
 * @returns The binding record.
 */
async function bind() {
  const entry = resolveKoffiEntry()
  const imported = await import(pathToFileURL(entry).href)
  const koffi = imported.default ?? imported
  const POINT = defineStruct(koffi, 'DSH_PC_CONTROL_POINT', { x: 'long', y: 'long' })
  const RECT = defineStruct(koffi, 'DSH_PC_CONTROL_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })

  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const shell32 = koffi.load('shell32.dll')
  const advapi32 = koffi.load('advapi32.dll')

  const call = {
    // user32: metrics, cursor, windows, focus
    GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int)'),
    GetDpiForSystem: user32.func('unsigned int __stdcall GetDpiForSystem()'),
    SetProcessDpiAwarenessContext: user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr_t)'),
    GetCursorPos: user32.func('bool __stdcall GetCursorPos(_Out_ DSH_PC_CONTROL_POINT *pt)'),
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    GetWindowThreadProcessId: user32.func('unsigned int __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ unsigned int *pid)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t hWnd)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hWnd)'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hWnd, _Out_ uint16_t *buf, int max)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ DSH_PC_CONTROL_RECT *rect)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(intptr_t hWnd, _Out_ DSH_PC_CONTROL_RECT *rect)'),
    ClientToScreen: user32.func('bool __stdcall ClientToScreen(intptr_t hWnd, _Inout_ DSH_PC_CONTROL_POINT *pt)'),
    EnumWindows: user32.func('bool __stdcall EnumWindows(void *proc, intptr_t lParam)'),
    EnumDisplayMonitors: user32.func('bool __stdcall EnumDisplayMonitors(intptr_t hdc, intptr_t clip, void *proc, intptr_t data)'),
    AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(unsigned int attach, unsigned int attachTo, bool doAttach)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int cmd)'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t hWnd)'),
    MapVirtualKeyW: user32.func('unsigned int __stdcall MapVirtualKeyW(unsigned int code, unsigned int mapType)'),
    SendInput: user32.func('unsigned int __stdcall SendInput(unsigned int count, void *inputs, int size)'),
    GetAsyncKeyState: user32.func('short __stdcall GetAsyncKeyState(int vKey)'),
    GetDC: user32.func('intptr_t __stdcall GetDC(intptr_t hWnd)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(intptr_t hWnd, intptr_t hdc)'),
    // gdi32: capture
    CreateCompatibleDC: gdi32.func('intptr_t __stdcall CreateCompatibleDC(intptr_t hdc)'),
    CreateCompatibleBitmap: gdi32.func('intptr_t __stdcall CreateCompatibleBitmap(intptr_t hdc, int width, int height)'),
    SelectObject: gdi32.func('intptr_t __stdcall SelectObject(intptr_t hdc, intptr_t object)'),
    BitBlt: gdi32.func('bool __stdcall BitBlt(intptr_t dst, int x, int y, int width, int height, intptr_t src, int sx, int sy, uint32_t rop)'),
    GetDIBits: gdi32.func('int __stdcall GetDIBits(intptr_t hdc, intptr_t bitmap, uint32_t start, uint32_t lines, void *bits, void *info, uint32_t usage)'),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(intptr_t object)'),
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(intptr_t hdc)'),
    // kernel32: threads, processes
    GetCurrentThreadId: kernel32.func('unsigned int __stdcall GetCurrentThreadId()'),
    GetCurrentProcessId: kernel32.func('unsigned int __stdcall GetCurrentProcessId()'),
    GetCurrentProcess: kernel32.func('intptr_t __stdcall GetCurrentProcess()'),
    SetThreadExecutionState: kernel32.func('uint32_t __stdcall SetThreadExecutionState(uint32_t flags)'),
    // advapi32: token inspection
    OpenProcessToken: advapi32.func('bool __stdcall OpenProcessToken(intptr_t process, uint32_t access, _Out_ intptr_t *token)'),
    GetTokenInformation: advapi32.func('bool __stdcall GetTokenInformation(intptr_t token, int infoClass, void *info, uint32_t length, _Out_ uint32_t *returnLength)'),
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(unsigned int access, bool inherit, unsigned int pid)'),
    QueryFullProcessImageNameW: kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr_t handle, unsigned int flags, _Out_ uint16_t *path, _Inout_ unsigned int *size)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t handle)'),
    // shell32: start programs, documents, folders and URLs
    ShellExecuteW: shell32.func('intptr_t __stdcall ShellExecuteW(intptr_t hwnd, str16 verb, str16 file, str16 params, str16 dir, int show)'),
  }

  try {
    // DSH's main process is normally already PMv2-aware; a redundant call just
    // returns false. Winning the call would still be correct for capture.
    call.SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)
  } catch {
    // Older Windows builds lack the export; capture still uses physical pixels.
  }

  return {
    koffi,
    structs: { POINT, RECT },
    user32,
    gdi32,
    kernel32,
    shell32,
    advapi32,
    call,
    enumWindowsProto: defineProto(koffi, 'bool __stdcall DshPcControlEnumProc(intptr_t hWnd, intptr_t lParam)'),
    monitorProto: defineProto(koffi, 'bool __stdcall DshPcControlMonitorProc(intptr_t monitor, intptr_t hdc, intptr_t rect, intptr_t data)'),
  }
}

/**
 * Load the Win32 bindings once, sharing the in-flight promise.
 * @returns The binding record.
 */
export async function loadWin32() {
  if (loaded !== null) return loaded
  if (!platformSupported()) throw new Error('computer control needs Windows; this process runs on ' + process.platform)
  if (loading === null) {
    loading = bind().then(
      (binding) => {
        loaded = binding
        loadFailure = null
        return binding
      },
      (error) => {
        loadFailure = error
        loading = null
        throw error
      },
    )
  }
  return loading
}

/**
 * Screen, virtual-desktop and monitor metrics in physical pixels.
 * @returns Metrics record.
 */
export function screenMetrics() {
  const { call } = win32()
  return {
    screen: { width: call.GetSystemMetrics(SM_CXSCREEN), height: call.GetSystemMetrics(SM_CYSCREEN) },
    virtual: {
      x: call.GetSystemMetrics(SM_XVIRTUALSCREEN),
      y: call.GetSystemMetrics(SM_YVIRTUALSCREEN),
      width: call.GetSystemMetrics(SM_CXVIRTUALSCREEN),
      height: call.GetSystemMetrics(SM_CYVIRTUALSCREEN),
    },
    monitorCount: call.GetSystemMetrics(SM_CMONITORS),
    dpi: call.GetDpiForSystem(),
  }
}

/**
 * Current cursor position in virtual-screen pixels.
 * @returns Point record.
 */
export function cursorPosition() {
  const point = {}
  win32().call.GetCursorPos(point)
  return { x: point.x, y: point.y }
}

/**
 * Whether a key is down right now, as the system sees it.
 *
 * `GetAsyncKeyState` also reports keys pressed by other processes, including
 * synthetic input, so callers that inject keys must ignore their own events.
 *
 * @param vk - virtual-key code.
 * @returns True while the key is down.
 */
export function keyIsDown(vk) {
  const state = Number(win32().call.GetAsyncKeyState(vk)) & 0xffff
  return (state & 0x8000) !== 0
}

/** TOKEN_QUERY access right used to read the process token. */
const TOKEN_QUERY = 0x0008

/** `TokenElevation` information class. */
const TOKEN_ELEVATION = 20

/** `SetThreadExecutionState` flags: stay continuous and keep system and display on. */
const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001
const ES_DISPLAY_REQUIRED = 0x00000002

/** Cached elevation answer; the process cannot change it while it runs. */
let elevationCache = null

/** Whether this plugin is currently holding the display awake. */
let awakeHeld = false

/**
 * Whether the hosting process runs with an elevated (administrator) token.
 *
 * UIPI silently drops synthetic input aimed at higher-integrity windows, so
 * this is the difference between driving Task Scheduler and being ignored. The
 * answer is cached because a process cannot change its own integrity level.
 *
 * @returns true when the process token is elevated, or null when the check failed.
 */
export function isElevated() {
  if (elevationCache !== null) return elevationCache
  try {
    const { call } = win32()
    const token = Buffer.alloc(8)
    if (!call.OpenProcessToken(call.GetCurrentProcess(), TOKEN_QUERY, token)) return (elevationCache = null)
    const handle = Number(token.readBigInt64LE(0))
    try {
      const info = Buffer.alloc(4)
      const size = Buffer.alloc(4)
      if (!call.GetTokenInformation(handle, TOKEN_ELEVATION, info, 4, size)) return (elevationCache = null)
      elevationCache = info.readUInt32LE(0) !== 0
      return elevationCache
    } finally {
      call.CloseHandle(handle)
    }
  } catch {
    return (elevationCache = null)
  }
}

/**
 * Ask Windows to keep the system and the display awake while this process runs.
 *
 * This is the difference between a remote session that survives an idle hour and
 * one that dies into the lock screen. It changes no system setting: the request
 * is cleared by the matching {@link releaseAwake}, by plugin teardown, or when
 * the process exits.
 *
 * @returns the previous execution state reported by the system.
 */
export function keepAwake() {
  const { call } = win32()
  const previous = Number(call.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)) >>> 0
  if (previous === 0) throw new Error('Windows refused SetThreadExecutionState; keeping the machine awake needs an interactive desktop')
  awakeHeld = true
  return { awake: true, previous }
}

/**
 * Release the keep-awake request, if one is held.
 * Safe to call multiple times and from teardown.
 *
 * @returns true when a request was actually released.
 */
export function releaseAwake() {
  if (!awakeHeld) return false
  try {
    win32().call.SetThreadExecutionState(ES_CONTINUOUS)
  } catch {
    // Teardown must never throw; clearing must never fail while the process lives.
  }
  awakeHeld = false
  return true
}

/**
 * Whether this process currently holds the keep-awake request.
 * @returns true while {@link keepAwake} is in effect.
 */
export function awakeIsHeld() {
  return awakeHeld
}

/**
 * Raw `GetAsyncKeyState` bits for a key.
 *
 * Bit 15 is "down now"; bit 0 is "pressed since the previous call", which a
 * poller can use to catch a tap shorter than its interval.
 *
 * @param vk - virtual-key code.
 * @returns The 16-bit state.
 */
export function keyState(vk) {
  return Number(win32().call.GetAsyncKeyState(vk)) & 0xffff
}

/**
 * Read a window title.
 * @param hwnd - window handle.
 * @returns UTF-16 title, empty when unreadable.
 */
function windowTitle(hwnd) {
  const buffer = new Uint16Array(512)
  const length = win32().call.GetWindowTextW(hwnd, buffer, buffer.length)
  if (length <= 0) return ''
  return Buffer.from(buffer.buffer, 0, length * 2).toString('utf16le')
}

/**
 * Owning process id of a window.
 * @param hwnd - window handle.
 * @returns Process id, or 0.
 */
function windowProcessId(hwnd) {
  const reference = new Uint32Array(1)
  win32().call.GetWindowThreadProcessId(hwnd, reference)
  return reference[0]
}

/**
 * Executable file name of a process.
 * @param pid - process id.
 * @returns Base name such as `explorer.exe`, or an empty string.
 */
function processName(pid) {
  if (!pid) return ''
  const { call } = win32()
  const handle = call.OpenProcess(0x1000, false, pid) // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) return ''
  try {
    const buffer = new Uint16Array(1024)
    const size = new Uint32Array(1)
    size[0] = buffer.length
    if (!call.QueryFullProcessImageNameW(handle, 0, buffer, size)) return ''
    const full = Buffer.from(buffer.buffer, 0, size[0] * 2).toString('utf16le')
    return full.replace(/^.*[\\/]/, '')
  } finally {
    call.CloseHandle(handle)
  }
}

/**
 * Window rectangle in virtual-screen pixels.
 * @param hwnd - window handle.
 * @returns Rectangle record.
 */
function windowRect(hwnd) {
  const rect = {}
  win32().call.GetWindowRect(hwnd, rect)
  return { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top }
}

/**
 * Client-area rectangle in virtual-screen pixels.
 * @param hwnd - window handle.
 * @returns Rectangle record (x/y is the client area's top-left on screen).
 */
function clientRect(hwnd) {
  const { call } = win32()
  const rect = {}
  call.GetClientRect(hwnd, rect)
  const origin = { x: 0, y: 0 }
  call.ClientToScreen(hwnd, origin)
  return { x: origin.x, y: origin.y, width: rect.right, height: rect.bottom }
}

/**
 * Describe one window.
 * @param hwnd - window handle.
 * @returns Window record, or null for a dead handle.
 */
export function describeWindow(hwnd) {
  const handle = Number(hwnd)
  const { call } = win32()
  if (!handle || !call.IsWindow(handle)) return null
  const pid = windowProcessId(handle)
  return {
    hwnd: handle,
    title: windowTitle(handle),
    process: processName(pid),
    pid,
    rect: windowRect(handle),
    client: clientRect(handle),
    minimized: Boolean(call.IsIconic(handle)),
  }
}

/**
 * Enumerate visible top-level windows that carry a title.
 * @returns Window records.
 */
export function listWindows() {
  const binding = win32()
  const { call, koffi, enumWindowsProto } = binding
  const windows = []
  const processes = new Map()
  const callback = koffi.register((hwnd) => {
    try {
      if (!call.IsWindowVisible(hwnd)) return true
      const title = windowTitle(hwnd)
      if (title === '') return true
      const pid = windowProcessId(hwnd)
      if (!processes.has(pid)) processes.set(pid, processName(pid))
      windows.push({
        hwnd: Number(hwnd),
        title,
        process: processes.get(pid),
        pid,
        rect: windowRect(hwnd),
        client: clientRect(hwnd),
        minimized: Boolean(call.IsIconic(hwnd)),
      })
    } catch {
      // One unreadable window must not abort the enumeration.
    }
    return true
  }, koffi.pointer(enumWindowsProto))
  try {
    call.EnumWindows(callback, 0)
  } finally {
    koffi.unregister(callback)
  }
  return windows
}

/**
 * Describe the foreground window.
 * @returns Window record without the process handle fields, or null.
 */
export function foregroundWindow() {
  const handle = Number(win32().call.GetForegroundWindow())
  if (!handle) return null
  const described = describeWindow(handle)
  if (described === null) return null
  return { hwnd: described.hwnd, title: described.title, process: described.process, rect: described.rect, minimized: described.minimized }
}

/**
 * Bring a window to the foreground, restoring it when minimized.
 *
 * Windows refuses foreground changes from a background process, so the caller
 * thread briefly attaches to the target's input queue, which is the classic
 * and side-effect-free workaround.
 *
 * @param hwnd - target window handle.
 * @returns Activation result including what actually became foreground.
 */
export async function focusWindow(hwnd) {
  const binding = win32()
  const { call } = binding
  const handle = Number(hwnd)
  if (!handle || !call.IsWindow(handle)) throw new Error(`hwnd ${String(hwnd)} is not an open window`)
  const targetThread = call.GetWindowThreadProcessId(handle, null)
  const currentThread = call.GetCurrentThreadId()
  const attached = targetThread !== 0 && targetThread !== currentThread
    ? Boolean(call.AttachThreadInput(currentThread, targetThread, true))
    : false
  try {
    const wasMinimized = Boolean(call.IsIconic(handle))
    if (wasMinimized) call.ShowWindow(handle, SW_RESTORE)
    const raised = Boolean(call.SetForegroundWindow(handle))
    await sleep(120)
    const foreground = Number(call.GetForegroundWindow())
    return { raised, foreground, minimized: wasMinimized, attached }
  } finally {
    if (attached) call.AttachThreadInput(currentThread, targetThread, false)
  }
}

/**
 * Enumerate monitors by their virtual-screen rectangles.
 * @returns Monitor rectangles, primary first.
 */
export function listMonitors() {
  const binding = win32()
  const { call, koffi, monitorProto, structs } = binding
  const monitors = []
  const callback = koffi.register((monitor, hdc, rectPointer) => {
    try {
      const rect = koffi.decode(rectPointer, structs.RECT)
      monitors.push({ x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top })
    } catch {
      // A monitor whose rectangle cannot be decoded is skipped.
    }
    return true
  }, koffi.pointer(monitorProto))
  try {
    call.EnumDisplayMonitors(0, 0, callback, 0)
  } finally {
    koffi.unregister(callback)
  }
  if (monitors.length === 0) {
    const metrics = screenMetrics()
    monitors.push({ x: metrics.virtual.x, y: metrics.virtual.y, width: metrics.virtual.width, height: metrics.virtual.height })
  }
  return monitors.map((monitor) => ({
    ...monitor,
    primary: monitor.x <= 0 && monitor.y <= 0 && monitor.x + monitor.width > 0 && monitor.y + monitor.height > 0,
  }))
}

/**
 * Copy a screen region into a top-down 32-bit BGRA buffer.
 * @param region - virtual-screen rectangle; must be non-empty.
 * @returns Raw pixels and their dimensions.
 */
export function captureRegion(region) {
  const { call } = win32()
  const screenDC = call.GetDC(0)
  if (!screenDC) throw new Error('cannot open the desktop device context; the session may be locked')
  let memoryDC = 0
  let bitmap = 0
  let previous = 0
  try {
    memoryDC = call.CreateCompatibleDC(screenDC)
    bitmap = call.CreateCompatibleBitmap(screenDC, region.width, region.height)
    if (!memoryDC || !bitmap) throw new Error('cannot allocate the capture bitmap')
    previous = call.SelectObject(memoryDC, bitmap)
    if (!call.BitBlt(memoryDC, 0, 0, region.width, region.height, screenDC, region.x, region.y, SRCCOPY)) {
      throw new Error(`screen capture failed for ${region.width}x${region.height} at ${region.x},${region.y}; the session may be locked or showing a secure desktop`)
    }
    const header = Buffer.alloc(40)
    header.writeUInt32LE(40, 0) // biSize
    header.writeInt32LE(region.width, 4) // biWidth
    header.writeInt32LE(-region.height, 8) // biHeight: negative means top-down rows
    header.writeUInt16LE(1, 12) // biPlanes
    header.writeUInt16LE(32, 14) // biBitCount
    header.writeUInt32LE(0, 16) // BI_RGB
    const pixels = Buffer.alloc(region.width * region.height * 4)
    const lines = call.GetDIBits(memoryDC, bitmap, 0, region.height, pixels, header, 0)
    if (lines !== region.height) throw new Error(`screen capture returned ${lines} of ${region.height} rows`)
    return { bgra: pixels, width: region.width, height: region.height }
  } finally {
    if (memoryDC !== 0 && previous !== 0) call.SelectObject(memoryDC, previous)
    if (bitmap !== 0) call.DeleteObject(bitmap)
    if (memoryDC !== 0) call.DeleteDC(memoryDC)
    call.ReleaseDC(0, screenDC)
  }
}

/**
 * Queue prepared INPUT structs with the system input pipeline.
 * @param inputs - buffer holding `count` 40-byte INPUT structs back to back.
 * @returns Number of events the system accepted.
 */
export function sendInput(inputs) {
  const count = inputs.length / INPUT_SIZE
  if (!Number.isInteger(count) || count < 1) throw new Error('invalid SendInput buffer')
  const inserted = Number(win32().call.SendInput(count, inputs, INPUT_SIZE))
  return inserted
}

/**
 * Ask the Windows shell to start a program, shortcut, document, folder or URL.
 *
 * The shell resolves `.lnk` shortcuts and file associations, and shows the UAC
 * consent prompt when the target needs elevation. This call returns as soon as
 * the request is accepted; the started program announces itself through a
 * window, which is what callers wait for.
 *
 * @param options - what to start.
 * @param options.file - path, shortcut or URL.
 * @param options.parameters - raw parameter string for the target.
 * @param options.directory - working directory for the target.
 * @param options.verb - shell verb; `open` by default.
 * @param options.show - SW_* show command; normal window by default.
 * @returns `{ ok, code }`, where `ok` means the shell accepted the request.
 */
export function shellExecute(options) {
  const file = typeof options?.file === 'string' ? options.file.trim() : ''
  if (file === '') throw new Error('the shell needs a file, shortcut, folder or URL to start')
  const code = Number(win32().call.ShellExecuteW(
    0,
    typeof options.verb === 'string' ? options.verb : 'open',
    file,
    typeof options.parameters === 'string' ? options.parameters : '',
    typeof options.directory === 'string' ? options.directory : '',
    Number.isInteger(options.show) ? options.show : 1,
  ))
  return { file, ok: code > 32, code }
}
