/**
 * Window discovery and rendering.
 *
 * The model cannot click what it cannot name, so the plugin reports the same
 * facts OneDragon's window helper collects: handle, title, process, outer and
 * client rectangles, whether the window is minimized, and which one is in
 * front. Rectangles are virtual-screen physical pixels, the same space
 * `pc_click` and `pc_screen` use.
 *
 * @module dsh-pc-control/windows
 */
import { describeWindow, foregroundWindow, listWindows } from './win32.js'

/**
 * List visible titled windows, optionally filtered by title or process.
 * @param filter - case-insensitive substring matched against title and process.
 * @param limit - maximum number of windows to return.
 * @returns Value record with the matches and the foreground window.
 */
export function collectWindows(filter, limit) {
  const all = listWindows()
  const needle = typeof filter === 'string' ? filter.trim().toLowerCase() : ''
  const matched = needle === ''
    ? all
    : all.filter((window) => window.title.toLowerCase().includes(needle) || window.process.toLowerCase().includes(needle))
  const foreground = foregroundWindow()
  const shown = matched.slice(0, limit)
  return {
    total: all.length,
    matched: matched.length,
    filter: needle === '' ? null : filter,
    windows: shown.map((window) => ({
      ...window,
      focused: foreground !== null && foreground.hwnd === window.hwnd,
    })),
    foreground,
  }
}

/**
 * Resolve a window handle from an explicit handle or a title query.
 * @param args - tool arguments with `hwnd` and/or `title`.
 * @returns The window record to focus.
 */
export function resolveTargetWindow(args) {
  if (typeof args.hwnd === 'number' && Number.isFinite(args.hwnd)) {
    const described = describeWindow(args.hwnd)
    if (described === null) throw new Error(`hwnd ${args.hwnd} is not an open window; run pc_windows and pick a current handle`)
    return described
  }
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  if (title === '') throw new Error('pc_focus needs a window handle (hwnd) or a title to search for')
  const windows = listWindows()
  const needle = title.toLowerCase()
  const exact = windows.filter((window) => window.title.toLowerCase() === needle)
  const candidates = exact.length > 0 ? exact : windows.filter((window) => window.title.toLowerCase().includes(needle))
  if (candidates.length === 0) throw new Error(`no visible window title matches "${title}"; run pc_windows to list the open windows`)
  if (candidates.length > 1) {
    const listed = candidates.slice(0, 8).map((window) => `${window.hwnd} "${window.title}"`).join(', ')
    throw new Error(`"${title}" matches ${candidates.length} windows (${listed}); pass hwnd instead`)
  }
  return candidates[0]
}

/**
 * Render a window list as compact text.
 * @param value - value returned by {@link collectWindows}.
 * @returns Plain text.
 */
export function describeWindows(value) {
  const lines = []
  const filterText = value.filter === null ? '' : ` matching "${value.filter}"`
  lines.push(`windows: ${value.total} visible, ${value.matched}${filterText}, showing ${value.windows.length}`)
  if (value.windows.length === 0) {
    lines.push('no windows matched; try pc_windows without a filter')
    return lines.join('\n')
  }
  lines.push('coordinates are virtual-screen pixels: rect is the outer frame, client the usable area')
  for (const window of value.windows) {
    const flags = [window.focused ? 'fg' : '', window.minimized ? 'minimized' : ''].filter((flag) => flag !== '').join(' ')
    const process = window.process === '' ? '?' : window.process
    lines.push(`hwnd ${window.hwnd} "${window.title}" ${process}${flags === '' ? '' : ` [${flags}]`} rect ${window.rect.x},${window.rect.y} ${window.rect.width}x${window.rect.height} client ${window.client.x},${window.client.y} ${window.client.width}x${window.client.height}`)
  }
  return lines.join('\n')
}

/**
 * Render one focused window as compact text.
 * @param target - window record that was activated.
 * @param result - activation result from `focusWindow`.
 * @returns Plain text.
 */
export function describeFocus(target, result) {
  const active = result.foreground === target.hwnd
  return [
    `focus ${active ? 'ok' : 'not confirmed'}: hwnd ${target.hwnd} "${target.title}" (${target.process || '?'})`,
    `foreground now hwnd ${result.foreground}${active ? '' : '; another window took the foreground, try pc_focus again'}`,
    `restored from minimized: ${result.minimized ? 'yes' : 'no'}; thread input attached: ${result.attached ? 'yes' : 'no'}`,
    `window rect ${target.rect.x},${target.rect.y} ${target.rect.width}x${target.rect.height}; client ${target.client.x},${target.client.y} ${target.client.width}x${target.client.height}`,
  ].join('\n')
}
