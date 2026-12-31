/**
 * User-takeover detection: the person at the keyboard can always take control
 * back from the model.
 *
 * Two independent signals cancel control:
 *  - the pointer moves somewhere the plugin did not put it (a person moved the
 *    mouse or touchpad);
 *  - Alt is tapped twice quickly (a keyboard-only escape hatch).
 *
 * The watcher is pure: callers feed it cursor samples and Alt key edges, so the
 * state machine is testable without touching the real desktop.
 *
 * @module dsh-pc-control/takeover
 */

/** Defaults for the two takeover signals; zero disables a signal. */
export const TAKEOVER_DEFAULTS = Object.freeze({ distancePx: 60, altTaps: 2, altWindowMs: 700 })

/**
 * Distance in pixels below which cursor noise is ignored.
 * @type {number}
 */
const NOISE_PX = 1.5

/**
 * Build the message shown to the model when control was cancelled.
 * @param reason - which signal fired.
 * @returns Model-facing sentence.
 */
function cancelMessage(reason) {
  const what =
    reason === 'mouse'
      ? 'the user moved the mouse'
      : 'the user tapped Alt twice'
  return `control cancelled: ${what}. Every key and button was released; the user is in charge now. Look again with pc_screen before acting, and stop if the user has not asked you to continue.`
}

/**
 * Create one takeover watcher.
 * @param options - initial settings, see {@link TAKEOVER_DEFAULTS}.
 * @returns Watcher with sampling, reset and cancellation accessors.
 */
export function createTakeoverWatcher(options = {}) {
  const state = {
    distancePx: TAKEOVER_DEFAULTS.distancePx,
    altTaps: TAKEOVER_DEFAULTS.altTaps,
    altWindowMs: TAKEOVER_DEFAULTS.altWindowMs,
  }
  /** Last position the plugin itself put the pointer at. */
  let expected = null
  /** Distance the pointer travelled away from the expected position. */
  let drift = 0
  /** Whether Alt was down at the previous sample. */
  let altDown = false
  /** Alt taps counted inside the current window. */
  let altCount = 0
  /** Timestamp of the first tap inside the current window. */
  let altFirstAt = 0
  /** Timestamp of the previous tap. */
  let altLastAt = 0
  /** Set once control is cancelled. */
  let cancel = null

  /**
   * Apply settings, ignoring unknown or out-of-range values.
   * @param next - partial settings.
   */
  function configure(next = {}) {
    if (Number.isFinite(next.distancePx)) state.distancePx = Math.max(0, Math.min(500, next.distancePx))
    if (Number.isFinite(next.altTaps)) state.altTaps = Math.max(0, Math.min(3, Math.trunc(next.altTaps)))
    if (Number.isFinite(next.altWindowMs)) state.altWindowMs = Math.max(200, Math.min(2000, next.altWindowMs))
  }

  /**
   * Record a cancellation.
   * @param reason - `mouse` or `alt`.
   * @param at - when it happened.
   * @returns The new cancellation record.
   */
  function trigger(reason, at) {
    if (cancel === null) cancel = { reason, at, message: cancelMessage(reason) }
    return cancel
  }

  /**
   * Tell the watcher where the plugin is about to move the pointer, so its own
   * motion is not mistaken for a person.
   * @param point - expected screen position.
   */
  function markExpected(point) {
    expected = { x: point.x, y: point.y }
  }

  /**
   * Clear the cancellation and every sampling cursor.
   */
  function reset() {
    expected = null
    drift = 0
    altDown = false
    altCount = 0
    altFirstAt = 0
    altLastAt = 0
    cancel = null
  }

  /**
   * Feed one cursor sample.
   * @param point - current screen position.
   * @param now - current timestamp in milliseconds.
   * @returns The cancellation record, or null while control is live.
   */
  function sampleCursor(point, now) {
    if (cancel !== null) return cancel
    if (expected === null) {
      expected = { x: point.x, y: point.y }
      return null
    }
    const distance = Math.hypot(point.x - expected.x, point.y - expected.y)
    if (distance > NOISE_PX) drift += distance
    expected = { x: point.x, y: point.y }
    if (state.distancePx > 0 && drift >= state.distancePx) return trigger('mouse', now)
    return null
  }

  /**
   * Feed one Alt key sample.
   * @param down - whether Alt is down now.
   * @param now - current timestamp in milliseconds.
   * @returns The cancellation record, or null while control is live.
   */
  function sampleAlt(down, now) {
    if (cancel !== null) return cancel
    if (down && !altDown) {
      const insideWindow = now - altLastAt <= state.altWindowMs
      altCount = insideWindow ? altCount + 1 : 1
      altFirstAt = insideWindow ? altFirstAt : now
      altLastAt = now
      if (state.altTaps > 0 && altCount >= state.altTaps && now - altFirstAt <= state.altWindowMs) {
        return trigger('alt', now)
      }
    }
    altDown = down
    return null
  }

  return {
    configure,
    markExpected,
    reset,
    sampleCursor,
    sampleAlt,
    /** The cancellation record, or null. */
    get cancelled() {
      return cancel
    },
    /** Settings in use, for diagnostics and tests. */
    get settings() {
      return { ...state }
    },
  }
}
