import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { createZavScanner, decodeHeic, inspect, inspectHeic } from '../src'

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint32(0, size)
  for (let i = 0; i < 4; i++)
    out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function makeMinimalHeic(): Uint8Array {
  const ftypPayload = new Uint8Array(12)
  for (let i = 0; i < 4; i++)
    ftypPayload[i] = 'heic'.charCodeAt(i)
  for (let i = 0; i < 4; i++)
    ftypPayload[8 + i] = 'heic'.charCodeAt(i)
  const ftyp = makeBox('ftyp', ftypPayload)
  const mdat = makeBox('mdat', new Uint8Array([1, 2, 3, 4]))
  return concat(ftyp, mdat)
}

describe('ts-heic: ISOBMFF inspection, polyglots, and pre-decode scan (Guardian P8.22)', () => {
  const realHeic = new Uint8Array(readFileSync(join(import.meta.dir, 'fixtures/iphone-small.heic')))

  it('validates a real clean HEIC fixture with zero trailing or interleaved bytes', () => {
    const info = inspectHeic(realHeic)
    expect(info.format).toBe('heif')
    expect(info.validStructure).toBe(true)
    expect(info.structureErrors).toEqual([])
    expect(info.logicalEnd).toBe(realHeic.length)
    expect(info.trailingLength).toBe(0)
    expect(info.hasTrailingData).toBe(false)
    expect(info.interleavedLength).toBe(0)
    expect(info.embeddedTypes).toEqual([])
    expect(info.polyglot).toBe(false)
  })

  it('detects crafted HEIC + ZIP polyglot before decode', () => {
    const zipBytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00])
    const polyglot = concat(realHeic, zipBytes)

    const info = inspect(polyglot)
    expect(info.format).toBe('heif')
    expect(info.validStructure).toBe(true)
    expect(info.logicalEnd).toBe(realHeic.length)
    expect(info.trailingLength).toBe(zipBytes.length)
    expect(info.hasTrailingData).toBe(true)
    expect(info.embeddedTypes).toContain('zip')
    expect(info.polyglot).toBe(true)

    expect(() => decodeHeic(polyglot, { strict: true })).toThrow('trailing')
  })

  it('detects crafted HEIC + HTML/script polyglot before decode', () => {
    const html = new TextEncoder().encode('<html><body><script>alert(1)</script></body></html>')
    const polyglot = concat(realHeic, html)

    const info = inspectHeic(polyglot)
    expect(info.trailingLength).toBe(html.length)
    expect(info.embeddedTypes).toContain('html')
    expect(info.embeddedTypes).toContain('script')
    expect(info.polyglot).toBe(true)

    expect(() => decodeHeic(polyglot, { strict: true })).toThrow('embedded: html, script')
  })

  it('detects hidden polyglot data interleaved inside a free box between boxes', () => {
    const ftypPayload = new Uint8Array(12)
    for (let i = 0; i < 4; i++)
      ftypPayload[i] = 'heic'.charCodeAt(i)
    const ftyp = makeBox('ftyp', ftypPayload)
    const hiddenHtml = new TextEncoder().encode('<html><script>evil()</script></html>')
    const freeBox = makeBox('free', hiddenHtml)
    const mdat = makeBox('mdat', new Uint8Array([1, 2, 3, 4]))
    const combined = concat(ftyp, freeBox, mdat)

    const info = inspectHeic(combined)
    expect(info.validStructure).toBe(true)
    expect(info.trailingLength).toBe(0)
    expect(info.interleavedLength).toBe(hiddenHtml.length)
    expect(info.embeddedTypes).toContain('html')
    expect(info.embeddedTypes).toContain('script')
    expect(info.polyglot).toBe(true)

    expect(() => decodeHeic(combined, { strict: true })).toThrow('interleaved bytes')
  })

  it('rejects oversized box and out-of-bounds iloc item extents before decode', () => {
    // 1. Oversized box extending past EOF
    const badBox = makeMinimalHeic()
    const view = new DataView(badBox.buffer)
    // mdat starts at offset 20; set its declared size to 99999
    view.setUint32(20, 99999)
    const badInfo = inspectHeic(badBox)
    expect(badInfo.validStructure).toBe(false)
    expect(badInfo.structureErrors.some(e => e.includes('extends past container end'))).toBe(true)
    expect(() => decodeHeic(badBox)).toThrow('invalid ISOBMFF structure')

    // 2. Out-of-bounds iloc extent
    const ftypPayload = new Uint8Array(12)
    for (let i = 0; i < 4; i++)
      ftypPayload[i] = 'heic'.charCodeAt(i)
    const ftyp = makeBox('ftyp', ftypPayload)
    // iloc v0: flags(4) + offsetSize=4/lengthSize=4 (0x44) + baseOffset=0/res=0 (0x00)
    // + itemCount=1 (0x00,0x01) + itemId=1 (0x00,0x01) + dref=0 (0x00,0x00) + extentCount=1 (0x00,0x01)
    // + extentOffset=0x00010000 + extentLength=0x00000100 (way past EOF)
    const ilocPayload = new Uint8Array([
      0, 0, 0, 0,
      0x44, 0x00,
      0x00, 0x01,
      0x00, 0x01,
      0x00, 0x00,
      0x00, 0x01,
      0x00, 0x01, 0x00, 0x00,
      0x00, 0x00, 0x01, 0x00,
    ])
    const iloc = makeBox('iloc', ilocPayload)
    const meta = makeBox('meta', concat(new Uint8Array(4), iloc))
    const outOfBoundsHeic = concat(ftyp, meta)

    const ilocInfo = inspectHeic(outOfBoundsHeic)
    expect(ilocInfo.validStructure).toBe(false)
    expect(ilocInfo.structureErrors.some(e => e.includes('iloc item 1'))).toBe(true)
    expect(() => decodeHeic(outOfBoundsHeic)).toThrow('invalid ISOBMFF structure')
  })

  it('invokes the optional pre-decode scan hook and refuses EICAR before decode', () => {
    const eicarHeic = concat(realHeic, new TextEncoder().encode(EICAR))
    const zavLike = {
      scanBuffer(bytes: Uint8Array) {
        return Buffer.from(bytes).toString('utf8').includes(EICAR)
          ? { verdict: 'infected', signature: 'Eicar-Test-Signature' }
          : { verdict: 'clean', signature: null }
      },
    }
    const scan = createZavScanner(zavLike)

    expect(() => decodeHeic(eicarHeic, { scan })).toThrow('Eicar-Test-Signature')

    // Clean HEIC passes the scan hook and decodes normally
    const decoded = decodeHeic(realHeic, { scan })
    expect(decoded.width).toBeGreaterThan(0)
    expect(decoded.height).toBeGreaterThan(0)
  })
})
