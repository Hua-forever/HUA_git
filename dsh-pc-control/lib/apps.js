/**
 * Locate and start programs that already live on this machine.
 *
 * A model driving a desktop should not have to guess where a program is
 * installed. Windows keeps the answer in three readable places — Start Menu
 * shortcuts, registered App Paths, and PATH — so the plugin searches those and
 * launches the result through the shell, which also understands `.lnk`
 * shortcuts, documents and URLs.
 *
 * @module dsh-pc-control/apps
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { listWindows, shellExecute } from './win32.js'
import { sleep } from './util.js'

/** Start Menu roots that hold per-machine and per-user shortcuts. */
const START_MENU_ROOTS = [
  join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
]

/** Registry roots holding registered executables. */
const APP_PATH_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
]

/** How deep to walk the Start Menu tree. */
const MAX_MENU_DEPTH = 6
/** Cap on directory entries read per Start Menu folder. */
const MAX_ENTRIES = 4000

/**
 * Expand `%NAME%` references using this process's environment.
 *
 * @param text - raw path from configuration or a shortcut.
 * @returns the expanded text; unknown variables are left alone.
 */
export function expandEnv(text) {
  if (typeof text !== 'string' || !text.includes('%')) return text
  return text.replace(/%([^%]+)%/g, (whole, name) => {
    const value = process.env[name]
    return value === undefined ? whole : value
  })
}

/**
 * Walk one directory and collect matching shortcut names.
 *
 * @param dir - directory to walk.
 * @param query - lowercased search text.
 * @param depth - remaining recursion depth.
 * @param out - accumulator for `{ name, path }` records.
 */
function walkShortcuts(dir, query, depth, out) {
  if (depth > MAX_MENU_DEPTH || out.length >= MAX_ENTRIES) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (out.length >= MAX_ENTRIES) return
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkShortcuts(full, query, depth + 1, out)
      continue
    }
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.lnk') continue
    const name = basename(entry.name, extname(entry.name))
    if (name.toLowerCase().includes(query)) out.push({ name, path: full })
  }
}

/**
 * Read App Paths registrations through `reg.exe` (read-only, no dependency).
 *
 * @param query - lowercased search text.
 * @param out - accumulator for `{ name, path }` records.
 */
function readAppPaths(query, out) {
  for (const key of APP_PATH_KEYS) {
    if (out.length >= MAX_ENTRIES) return
    let text
    try {
      text = execFileSync('reg.exe', ['query', key, '/s'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      continue
    }
    let currentKey = ''
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('HKEY_')) {
        currentKey = trimmed
        continue
      }
      const match = /^\(Default\)\s+REG_\w+\s+(.+)$/i.exec(trimmed)
      if (match === null || currentKey === '') continue
      const exe = currentKey.replace(/.*\\App Paths\\/i, '')
      if (!exe.toLowerCase().includes(query)) continue
      const target = expandEnv(match[1].trim().replace(/^"|"$/g, ''))
      if (target !== '') out.push({ name: basename(exe, extname(exe)), path: target })
    }
  }
}

/**
 * Scan PATH directories for executables whose name matches.
 *
 * @param query - lowercased search text.
 * @param out - accumulator for `{ name, path }` records.
 */
function readPathExecutables(query, out) {
  const seen = new Set()
  for (const raw of (process.env.PATH ?? '').split(';')) {
    const dir = raw.trim().replace(/^"|"$/g, '')
    if (dir === '' || seen.has(dir.toLowerCase())) continue
    seen.add(dir.toLowerCase())
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (out.length >= MAX_ENTRIES) return
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.exe') continue
      const name = basename(entry.name, '.exe')
      if (!name.toLowerCase().includes(query)) continue
      out.push({ name, path: join(dir, entry.name) })
    }
  }
}

/**
 * Search this computer for programs matching a name fragment.
 *
 * @param query - program name or fragment, case-insensitive.
 * @param limit - maximum results to return.
 * @returns `{ query, total, results }`, best matches first.
 */
export function findApps(query, limit = 15) {
  const text = typeof query === 'string' ? query.trim() : ''
  if (text === '') throw new Error('pc_find_app needs a program name or fragment to search for')
  const needle = text.toLowerCase()
  const shortcuts = []
  walkShortcuts(START_MENU_ROOTS[0], needle, 0, shortcuts)
  walkShortcuts(START_MENU_ROOTS[1], needle, 0, shortcuts)
  const appPaths = []
  readAppPaths(needle, appPaths)
  const pathExecutables = []
  readPathExecutables(needle, pathExecutables)

  const rank = { shortcut: 0, 'app-path': 1, path: 2 }
  const merged = []
  const seen = new Set()
  const add = (entry, kind, source) => {
    const key = `${kind}:${entry.path.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    merged.push({ name: entry.name, kind, source, path: entry.path })
  }
  for (const entry of shortcuts) add(entry, 'shortcut', 'start-menu')
  for (const entry of appPaths) add(entry, 'app-path', 'registry')
  for (const entry of pathExecutables) add(entry, 'path', 'PATH')

  merged.sort((left, right) => {
    const byKind = rank[left.kind] - rank[right.kind]
    if (byKind !== 0) return byKind
    const leftExact = left.name.toLowerCase() === needle ? 0 : 1
    const rightExact = right.name.toLowerCase() === needle ? 0 : 1
    if (leftExact !== rightExact) return leftExact - rightExact
    return left.name.length - right.name.length
  })

  return { query: text, total: merged.length, results: merged.slice(0, Math.max(1, limit)) }
}

/**
 * Resolve a bare program name through {@link findApps}.
 *
 * @param target - program name or path.
 * @returns the path to hand to the shell, or the original target.
 */
function resolveTarget(target) {
  const text = expandEnv(target.trim())
  if (text === '') throw new Error('pc_launch needs a target path, shortcut, folder or URL')
  if (text.includes('/') || text.includes('\\')) return text
  if (extname(text) !== '') return text
  const found = findApps(text, 5)
  const exact = found.results.find((entry) => entry.name.toLowerCase() === text.toLowerCase())
  const pick = exact ?? found.results[0]
  if (pick === undefined) {
    throw new Error(`no program named "${text}" was found; call pc_find_app first to see what is installed`)
  }
  return pick.path
}

/**
 * Wait for a new top-level window to appear.
 *
 * @param before - window handles that already existed.
 * @param filter - case-insensitive title fragment, or empty for any new window.
 * @param waitMs - how long to wait.
 * @returns `{ window, waitedMs }`; window is null on timeout.
 */
async function waitForNewWindow(before, filter, waitMs) {
  const needle = filter.toLowerCase()
  const deadline = Date.now() + waitMs
  let waited = 0
  for (;;) {
    let windows = []
    try {
      windows = listWindows()
    } catch {
      windows = []
    }
    const fresh = windows.filter((win) => !before.has(String(win.hwnd)))
    const match = needle === ''
      ? fresh[0]
      : fresh.find((win) => String(win.title ?? '').toLowerCase().includes(needle))
    if (match !== undefined) {
      return { window: { hwnd: match.hwnd, title: match.title, process: match.process }, waitedMs: waited }
    }
    if (Date.now() >= deadline) return { window: null, waitedMs: waited }
    await sleep(150)
    waited += 150
  }
}

/**
 * Start a program, document, folder or URL through the Windows shell.
 *
 * @param options - launch options.
 * @param options.target - program path, shortcut, document, folder or URL.
 * @param options.args - raw parameter string passed to the target.
 * @param options.cwd - working directory for the target.
 * @param options.waitForWindow - title fragment of the window to wait for.
 * @param options.waitMs - how long to wait for that window.
 * @returns launch summary.
 */
export async function launchApp(options) {
  const target = typeof options?.target === 'string' ? options.target : ''
  const file = resolveTarget(target)
  if (!existsSync(file) && !/^(https?|mailto|ms-|shell):/i.test(file)) {
    // The shell can still resolve it, but a missing path is the common mistake.
    throw new Error(`pc_launch could not find "${file}"; call pc_find_app to locate the program`)
  }
  let before = new Set()
  const waitForWindow = typeof options.waitForWindow === 'string' ? options.waitForWindow.trim() : ''
  const waitMs = Number.isInteger(options.waitMs) ? options.waitMs : 6000
  if (waitForWindow !== '') {
    try {
      before = new Set(listWindows().map((win) => String(win.hwnd)))
    } catch {
      before = new Set()
    }
  }
  const started = Date.now()
  const result = shellExecute({
    file,
    parameters: typeof options.args === 'string' ? options.args : '',
    directory: typeof options.cwd === 'string' ? expandEnv(options.cwd) : '',
  })
  if (!result.ok) {
    throw new Error(`Windows refused to start "${file}" (shell code ${result.code})${explainShellCode(result.code)}`)
  }
  const base = {
    file,
    args: typeof options.args === 'string' ? options.args : '',
    ms: Date.now() - started,
    started: true,
    waitForWindow,
    waitMs,
  }
  if (waitForWindow === '') return { ...base, window: null }
  const waited = await waitForNewWindow(before, waitForWindow, waitMs)
  return { ...base, window: waited.window, waitedMs: waited.waitedMs, ms: Date.now() - started }
}

/**
 * Explain a ShellExecute error code in one short clause.
 *
 * @param code - value returned by the shell.
 * @returns the explanation, or an empty string.
 */
function explainShellCode(code) {
  switch (code) {
    case 2:
      return ': the file was not found'
    case 3:
      return ': the path was not found'
    case 5:
      return ': access denied, which usually means the program needs administrator rights'
    case 31:
      return ': Windows has no program associated with this file type'
    default:
      return ''
  }
}
