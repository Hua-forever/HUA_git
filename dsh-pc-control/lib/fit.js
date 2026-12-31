/**
 * DeepSeek vision-token geometry.
 *
 * The provider charges one image at most 1024 vision tokens: it scales small
 * images up, aligns the result to a 14 px patch grid, downsamples 3:1 per axis
 * into token cells and caps the grid. If the image DSH hands over already
 * fits the budget, DSH forwards those exact pixels; otherwise it re-encodes a
 * smaller copy and the model sees different pixels than the plugin reports.
 * This module ports the provider's published calculator so the screenshot we
 * encode is already inside the budget and the reported scale stays exact.
 *
 * @module dsh-pc-control/fit
 */

/** Vision patch edge in pixels. */
export const PATCH_SIZE = 14
/** Per-axis patch-to-token downsampling ratio. */
export const DOWNSAMPLE_RATIO = 3
/** Provider cap on tokens for one request image. */
export const MAX_IMAGE_TOKENS = 1024
/** Pixels covered by one token cell along either axis. */
export const CELL_SIZE = PATCH_SIZE * DOWNSAMPLE_RATIO

/**
 * Integer floor division.
 * @param value - dividend.
 * @param divisor - positive divisor.
 * @returns floor(value / divisor).
 */
function intDiv(value, divisor) {
  return Math.floor(value / divisor)
}

/**
 * Integer ceiling division.
 * @param value - dividend.
 * @param divisor - positive divisor.
 * @returns ceil(value / divisor).
 */
function ceilDiv(value, divisor) {
  return Math.floor((value + divisor - 1) / divisor)
}

/**
 * Token count of one grid: every row carries a separator, plus two framing tokens.
 * @param gridHeight - token cells along the height axis.
 * @param gridWidth - token cells along the width axis.
 * @returns Vision tokens for that grid.
 */
export function gridTokens(gridHeight, gridWidth) {
  return gridHeight * (gridWidth + 1) + 2
}

/**
 * Token-cell count along one padded pixel axis.
 * @param paddedLength - patch-aligned pixel length.
 * @returns Cell count.
 */
export function gridCells(paddedLength) {
  return ceilDiv(intDiv(paddedLength, PATCH_SIZE), DOWNSAMPLE_RATIO)
}

/**
 * Vision tokens the provider charges for exactly these pixels.
 * @param width - positive image width in pixels.
 * @param height - positive image height in pixels.
 * @returns Token count (may exceed the per-image cap).
 */
export function imageTokens(width, height) {
  const paddedWidth = ceilDiv(width, PATCH_SIZE) * PATCH_SIZE
  const paddedHeight = ceilDiv(height, PATCH_SIZE) * PATCH_SIZE
  return gridTokens(gridCells(paddedHeight), gridCells(paddedWidth))
}

/**
 * Largest aspect-preserving grid within a token budget.
 * @param height - source height in pixels.
 * @param width - source width in pixels.
 * @param budget - token budget.
 * @returns Solved grid and its exact pixel dimensions.
 */
function solveResizeRatio(height, width, budget) {
  const aspect = height / width
  const idealGridWidth = Math.sqrt((budget - 2) / aspect + 0.25) - 0.5
  const idealGridHeight = idealGridWidth * aspect
  let bestHeight
  let bestWidth
  if (idealGridWidth < 1) {
    const solvedGridWidth = 1
    const solvedGridHeight = intDiv(budget - 2, solvedGridWidth + 1)
    bestWidth = solvedGridWidth * CELL_SIZE
    bestHeight = solvedGridHeight * CELL_SIZE
  } else if (idealGridHeight < 1) {
    const solvedGridHeight = 1
    const solvedGridWidth = intDiv(budget - 2, solvedGridHeight) - 1
    bestWidth = solvedGridWidth * CELL_SIZE
    bestHeight = solvedGridHeight * CELL_SIZE
  } else {
    const solvedGridWidth = Math.trunc(idealGridWidth)
    const solvedGridHeight = Math.trunc(idealGridHeight)
    const scale = Math.min((solvedGridWidth * CELL_SIZE) / width, (solvedGridHeight * CELL_SIZE) / height)
    bestWidth = Math.trunc((width * scale) / PATCH_SIZE) * PATCH_SIZE
    bestHeight = Math.trunc((height * scale) / PATCH_SIZE) * PATCH_SIZE
  }
  return { bestWidth, bestHeight }
}

/**
 * Aspect-preserving dimensions with an exact long edge.
 * @param width - source width in pixels.
 * @param height - source height in pixels.
 * @param longEdge - target length for the longer source edge.
 * @returns Target dimensions (never larger than the source).
 */
export function longEdgeDimensions(width, height, longEdge) {
  if (longEdge >= Math.max(width, height)) return { width, height }
  return width >= height
    ? { width: longEdge, height: Math.max(1, Math.round((longEdge * height) / width)) }
    : { width: Math.max(1, Math.round((longEdge * width) / height)), height: longEdge }
}

/**
 * Dimensions the harness sends to the provider for an encoded image.
 * Mirrors {@link deepSeekRequestImageDimensions} so tests can prove that our
 * own downscale is a fixed point (no second, unreported resize).
 * @param width - positive image width in pixels.
 * @param height - positive image height in pixels.
 * @returns Dimensions the provider receives.
 */
export function deepSeekRequestDimensions(width, height) {
  if (imageTokens(width, height) <= MAX_IMAGE_TOKENS) return { width, height }
  const solved = solveResizeRatio(height, width, MAX_IMAGE_TOKENS)
  return longEdgeDimensions(width, height, width >= height ? solved.bestWidth : solved.bestHeight)
}

/**
 * Fit an image into the per-image vision budget, preserving aspect ratio.
 * @param width - source width in pixels.
 * @param height - source height in pixels.
 * @param maxTokens - token budget (clamped to the provider cap).
 * @returns Encodable dimensions plus the image-to-screen scale factor.
 */
export function visionFit(width, height, maxTokens = MAX_IMAGE_TOKENS) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`invalid image size ${width}x${height}`)
  }
  const budget = Math.min(MAX_IMAGE_TOKENS, Math.max(64, Math.trunc(maxTokens)))
  if (imageTokens(width, height) <= budget) {
    return { width, height, scale: 1, downscaled: false }
  }
  const solved = solveResizeRatio(height, width, budget)
  let longEdge = width >= height ? solved.bestWidth : solved.bestHeight
  let dimensions = longEdgeDimensions(width, height, longEdge)
  // The provider's short-edge rounding can land one cell over budget; shrink
  // by whole pixels until the encoded image really fits.
  for (let attempt = 0; attempt < 64 && imageTokens(dimensions.width, dimensions.height) > budget; attempt += 1) {
    longEdge = Math.max(PATCH_SIZE, longEdge - PATCH_SIZE)
    dimensions = longEdgeDimensions(width, height, longEdge)
  }
  if (imageTokens(dimensions.width, dimensions.height) > budget) {
    throw new Error(`cannot fit ${width}x${height} into ${budget} image tokens`)
  }
  return { width: dimensions.width, height: dimensions.height, scale: dimensions.width / width, downscaled: true }
}
