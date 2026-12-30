import { isIP } from 'node:net'

/**
 * The address a proxy or the socket reports, without what some add to it: a port, brackets, the
 * zone of a local address. Whatever is not an address is cut, since it ends up in limits and logs.
 */
export function plainAddress(value: string): string {
  let v = value.trim()
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v)
  if (bracketed) v = bracketed[1] as string
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(v)) v = v.slice(0, v.indexOf(':'))
  v = v.split('%', 1)[0] as string
  // An IPv4 address seen through an IPv6 socket.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v)
  return (mapped ? (mapped[1] as string) : v).slice(0, 64)
}

/**
 * Who limits count against. An IPv6 connection comes with billions of addresses of its own (a /64):
 * counting each apart would be no limit at all, so the whole network counts as one.
 */
export function networkOf(address: string): string {
  const v = plainAddress(address)
  if (isIP(v) !== 6) return v
  const [head = '', tail] = v.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const missing = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length)
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right].slice(0, 4)
  return `${groups.map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}
