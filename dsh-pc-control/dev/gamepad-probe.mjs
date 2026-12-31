/**
 * Probe the virtual gamepad without touching the desktop.
 *
 * Run with the Electron runtime DSH ships:
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness>.exe" gamepad-probe.mjs
 *
 * It loads ViGEmClient, plugs in a virtual Xbox 360 pad, presses A, reads the
 * pad back through XInput to prove the device really exists, then removes it.
 */

import { loadWin32 } from '../lib/win32.js'
import {
  connectPad,
  describeButtons,
  disconnectPad,
  findSlot,
  findViGEmClient,
  padStatus,
  parseButtons,
  readSlot,
  updatePad,
} from '../lib/gamepad.js'

let failures = 0

/**
 * Report one check.
 * @param label - what was checked.
 * @param ok - whether it passed.
 * @param detail - optional context.
 */
function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail === undefined ? '' : ` :: ${detail}`}`)
  if (!ok) failures += 1
}

await loadWin32()

const candidate = findViGEmClient('')
check('found ViGEmClient.dll', candidate !== null, String(candidate))
check('parses button names', parseButtons('a+b') === 0x3000, String(parseButtons('a+b')))
check('describes a mask', describeButtons(0x3000) === 'a+b', describeButtons(0x3000))

const before = padStatus()
console.log('status before:', JSON.stringify(before))

try {
  const connected = connectPad({})
  check('pad connected', connected.connected === true, JSON.stringify(connected))
  const updated = updatePad({ buttons: parseButtons('a'), leftTrigger: 10 })
  check('report applied', updated.buttons === 'a' && updated.leftTrigger === 10, JSON.stringify(updated))

  // The driver needs a moment before XInput sees the new device.
  let slot = null
  for (let attempt = 0; attempt < 20 && slot === null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    slot = findSlot()
  }
  check('XInput sees the virtual pad', slot !== null, String(slot))
  if (slot !== null) {
    const read = readSlot(slot)
    check('XInput reports the pressed A button', read !== null && (read.buttons & 0x1000) !== 0, JSON.stringify(read))
    check('XInput reports the trigger', read !== null && read.leftTrigger === 10, JSON.stringify(read))
  }
} finally {
  const removed = disconnectPad()
  check('pad removed', removed.connected === false, JSON.stringify(removed))
}

const after = padStatus()
check('status no longer connected', after.connected === false, JSON.stringify(after))

if (failures > 0) {
  console.log(`${failures} CHECK(S) FAILED`)
  process.exitCode = 1
} else {
  console.log('ALL CHECKS PASSED')
}
