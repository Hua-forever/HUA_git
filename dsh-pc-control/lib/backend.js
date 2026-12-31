/**
 * Choose the screenshot backend for one capture request.
 *
 * DXGI Desktop Duplication sees DirectX content that GDI BitBlt renders as a
 * blank frame, but it duplicates one output at a time and cannot join monitors.
 * The rules below are pure so the decision is testable without a desktop.
 *
 * @module dsh-pc-control/backend
 */

/** Backends a caller may ask for. */
export const CAPTURE_BACKENDS = ['auto', 'gdi', 'dxgi']

/**
 * Test whether a monitor rectangle fully contains an area.
 *
 * @param monitor - `{x, y, width, height}` from listMonitors().
 * @param area - requested rectangle.
 * @returns true when the area sits inside the monitor.
 */
export function monitorContains(monitor, area) {
  if (monitor === null || typeof monitor !== 'object') return false
  return area.x >= monitor.x
    && area.y >= monitor.y
    && area.x + area.width <= monitor.x + monitor.width
    && area.y + area.height <= monitor.y + monitor.height
}

/**
 * Decide which backend should serve one capture.
 *
 * @param options - decision inputs.
 * @param options.requested - `auto`, `gdi` or `dxgi`.
 * @param options.area - requested rectangle in virtual-screen pixels.
 * @param options.monitors - monitor list from listMonitors().
 * @param options.failure - recent DXGI failure `{reason}` or null.
 * @returns `{ backend, reason }`; reason explains a fallback.
 */
export function chooseCaptureBackend(options) {
  const requested = options?.requested ?? 'auto'
  const area = options?.area
  const monitors = Array.isArray(options?.monitors) ? options.monitors : []
  const failure = options?.failure ?? null

  if (requested === 'gdi') return { backend: 'gdi', reason: undefined }
  if (requested === 'dxgi') {
    // An explicit request surfaces the real error instead of silently falling back.
    return { backend: 'dxgi', reason: undefined, forced: true }
  }
  if (monitors.length > 1 && !monitors.some((monitor) => monitorContains(monitor, area))) {
    return { backend: 'gdi', reason: 'the region spans more than one output, which DXGI duplication cannot join' }
  }
  if (failure !== null && typeof failure.reason === 'string' && failure.reason !== '') {
    return { backend: 'gdi', reason: failure.reason }
  }
  return { backend: 'dxgi', reason: undefined }
}
