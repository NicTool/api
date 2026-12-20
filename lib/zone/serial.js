const MAX_SERIAL = 0xffffffff
// NicTool 2 reads a serial above this as YYYYMMDDNN, and one up to it as a counter
const MAX_COUNTER = 1970000000

function firstSerialOf(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return Number(`${date.getFullYear()}${month}${day}00`)
}

// The serial NicTool 2 would give a changed zone, as both can write one database.
export function nextSerial(current, now = new Date()) {
  const serial = Number(current ?? 0)
  if (serial >= MAX_SERIAL) return 1
  if (serial <= MAX_COUNTER) return serial + 1
  return Math.max(serial + 1, firstSerialOf(now))
}
