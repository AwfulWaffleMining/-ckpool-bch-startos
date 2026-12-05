import { createHash } from 'node:crypto'

/* Bitcoin Cash MAINNET address check for the Payout action, so a typo is
 * refused while the operator is still looking at the form.
 *
 * The same rules as stratum/sha256d-solo.mjs, which stays the authority: it
 * decodes the address again at start and refuses to serve work if it fails.
 * Mainnet only, because the node package runs mainnet only.
 *
 * Returns null when valid, otherwise a reason. */

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function polymod(values: number[]): bigint {
  const GEN = [
    0x98f2bc8e61n,
    0x79b76d99e2n,
    0xf33e5fb3c4n,
    0xae2eabe2a8n,
    0x1e4f43e470n,
  ]
  let c = 1n
  for (const d of values) {
    const c0 = c >> 35n
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d)
    for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= GEN[i]
  }
  return c ^ 1n
}

function cashAddrProblem(addr: string): string | null {
  if (addr.toLowerCase() !== addr && addr.toUpperCase() !== addr) {
    return 'mixes upper and lower case'
  }
  const lower = addr.toLowerCase()
  const colon = lower.indexOf(':')
  const prefix = colon === -1 ? 'bitcoincash' : lower.slice(0, colon)
  const body = colon === -1 ? lower : lower.slice(colon + 1)
  if (prefix !== 'bitcoincash') {
    return `is a "${prefix}" address; this node runs mainnet (bitcoincash:)`
  }
  if (![...body].every((ch) => CHARSET.includes(ch))) {
    return 'contains characters CashAddr does not use'
  }
  const data = [...body].map((ch) => CHARSET.indexOf(ch))
  const pre = [...prefix].map((ch) => ch.charCodeAt(0) & 0x1f)
  if (polymod([...pre, 0, ...data]) !== 0n) return 'checksum does not match'
  // 5-bit groups to bytes; first byte is the version.
  let acc = 0
  let bits = 0
  const bytes: number[] = []
  for (const v of data.slice(0, -8)) {
    acc = (acc << 5) | v
    bits += 5
    while (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 0xff)
    }
    acc &= (1 << bits) - 1
  }
  const version = bytes[0]
  const hashLen = bytes.length - 1
  const type = (version >> 3) & 0x0f
  const okP2pkh = (type === 0 || type === 2) && hashLen === 20
  const okP2sh =
    (type === 1 || type === 3) && (hashLen === 20 || hashLen === 32)
  return okP2pkh || okP2sh ? null : 'is not a P2PKH or P2SH address'
}

function legacyProblem(addr: string): string | null {
  let num = 0n
  for (const ch of addr) {
    const i = B58.indexOf(ch)
    if (i < 0) return 'is not a Bitcoin Cash address'
    num = num * 58n + BigInt(i)
  }
  let hex = num.toString(16)
  if (hex.length % 2) hex = '0' + hex
  let leading = 0
  for (const ch of addr) {
    if (ch === '1') leading++
    else break
  }
  const d = Buffer.concat([Buffer.alloc(leading), Buffer.from(hex, 'hex')])
  if (d.length !== 25) return 'has the wrong length'
  const sum = createHash('sha256')
    .update(createHash('sha256').update(d.subarray(0, 21)).digest())
    .digest()
  if (!sum.subarray(0, 4).equals(d.subarray(21))) {
    return 'checksum does not match'
  }
  return d[0] === 0 || d[0] === 5
    ? null
    : 'is not a Bitcoin Cash mainnet address'
}

export function bchAddressProblem(input: string): string | null {
  const addr = input.trim()
  if (!addr) return 'is empty'
  /* Legacy mainnet addresses start with 1 or 3. A CashAddr body never does:
     its first character encodes the type (q, p, z or r). */
  return /^[13]/.test(addr) ? legacyProblem(addr) : cashAddrProblem(addr)
}
