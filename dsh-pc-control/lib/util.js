/**
 * Small numeric and timing helpers shared by the plugin modules.
 *
 * @module dsh-pc-control/util
 */

/**
 * Wait for a number of milliseconds.
 * @param milliseconds - delay length.
 * @returns Promise resolved after the delay.
 */
export function sleep(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, milliseconds))
  })
}

/**
 * Clamp a number into an inclusive range.
 * @param value - candidate value.
 * @param minimum - lower bound.
 * @param maximum - upper bound.
 * @returns The clamped value.
 */
export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value))
}

/**
 * Format a positive multiplier with at most four decimals for prompt text.
 * @param value - positive number.
 * @returns Decimal string without exponent notation.
 */
export function formatFactor(value) {
  return String(Math.round(value * 1e4) / 1e4)
}
