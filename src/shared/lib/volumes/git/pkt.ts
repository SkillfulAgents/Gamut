export const FLUSH = Buffer.from('0000')
export const DELIM = Buffer.from('0001')

export function pkt(data: string | Buffer): Buffer {
  const body = typeof data === 'string' ? Buffer.from(data) : data
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body])
}

export type Packet = Buffer | 'flush' | 'delim'

/** Packets up to the end of `body`, or up to the first flush when `untilFlush`; `rest` is what follows. */
export function readPackets(body: Buffer, untilFlush = false): { packets: Packet[]; rest: Buffer } {
  const packets: Packet[] = []
  let at = 0
  while (at + 4 <= body.length) {
    const hex = body.toString('latin1', at, at + 4)
    // parseInt alone takes a sign or spaces, and a negative length would walk backwards forever.
    const length = /^[0-9a-f]{4}$/i.test(hex) ? parseInt(hex, 16) : NaN
    if (Number.isNaN(length) || length === 3 || at + Math.max(length, 4) > body.length) throw new Error('Malformed pkt-line')
    if (length === 0) {
      at += 4
      packets.push('flush')
      if (untilFlush) break
      continue
    }
    if (length === 1 || length === 2) {
      at += 4
      packets.push('delim')
      continue
    }
    packets.push(body.subarray(at + 4, at + length))
    at += length
  }
  return { packets, rest: body.subarray(at) }
}

export const line = (packet: Packet) => typeof packet === 'string' ? null : packet.toString('utf8').replace(/\n$/, '')
