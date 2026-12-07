/**
 * ISOBMFF structural validation, trailing/interleaved data detection,
 * polyglot inspection, and pre-decode scanning for HEIC/HEIF inputs
 * (Guardian P8.22, matching ts-images P8.19).
 */

import { findBox, parseIloc, parseISOBMFF } from './container/heif'

export type EmbeddedPayloadType = 'zip' | 'html' | 'script' | 'pe' | 'elf'

export interface ImageInspection {
  /** Detected format ('heif' when valid ftyp HEIC/HEIF brand, else null). */
  format: string | null
  /** Total input buffer size in bytes. */
  byteLength: number
  /** Offset immediately after the last valid top-level ISOBMFF box, or null. */
  logicalEnd: number | null
  /** Bytes present after `logicalEnd`. */
  trailingLength: number
  /** True when `trailingLength > 0`. */
  hasTrailingData: boolean
  /** Embedded container/script/executable signatures found in trailing or hidden bytes. */
  embeddedTypes: EmbeddedPayloadType[]
  /** True when `embeddedTypes.length > 0`. */
  polyglot: boolean
  /** Bytes hidden inside container gaps or non-standard padding boxes between boxes. */
  interleavedLength: number
  /** Structural validation errors (bad box sizes, nesting, or out-of-bounds iloc extents). */
  structureErrors: string[]
  /** True when `structureErrors.length === 0`. */
  validStructure: boolean
}

export type PreDecodeScanVerdict =
  | boolean
  | { clean: true }
  | { clean: false, signature?: string, reason?: string }

export type PreDecodeScanner = (
  buffer: Uint8Array,
  inspection: ImageInspection,
) => PreDecodeScanVerdict

/** Minimal structural type matching `@zig-utils/anti-virus`'s `ZavEngine`. */
export interface ZavEngineLike {
  scanBuffer: (bytes: Uint8Array) => { verdict: string, signature?: string | null }
}

/**
 * Structurally typed adapter over `@zig-utils/anti-virus` (`ZavEngine`).
 */
export function createZavScanner(engine: ZavEngineLike): PreDecodeScanner {
  return (buffer: Uint8Array): PreDecodeScanVerdict => {
    const res = engine.scanBuffer(buffer)
    if (res.verdict === 'clean')
      return { clean: true }

    const signature = res.signature ?? undefined
    return {
      clean: false,
      ...(signature ? { signature } : {}),
      reason: res.verdict === 'infected'
        ? `malware detected: ${signature ?? 'unknown'}`
        : `scan verdict: ${res.verdict}`,
    }
  }
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'miaf'])
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'meta', 'iprp', 'ipco', 'iref', 'grpl'])
const FULL_CONTAINER_BOXES = new Set(['meta', 'iref'])
const KNOWN_TOP_LEVEL_BOXES = new Set([
  'ftyp', 'meta', 'mdat', 'free', 'skip', 'moov', 'moof', 'mfra',
  'pdin', 'styp', 'sidx', 'ssix', 'prft', 'uuid', 'wide',
])
const MAX_BOX_DEPTH = 16

function readU32BE(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0
}

function readU32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0
}

function readFourCC(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3])
}

function isPrintableFourCC(b: Uint8Array, off: number): boolean {
  for (let i = 0; i < 4; i++) {
    const c = b[off + i]
    if (c < 0x20 || c > 0x7E)
      return false
  }
  return true
}

function indexOfBytes(haystack: Uint8Array, needle: readonly number[]): number {
  const limit = haystack.length - needle.length
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j])
        continue outer
    }
    return i
  }
  return -1
}

/** Detect embedded polyglot signatures (zip, html, script, pe, elf) in untrusted bytes. */
export function detectEmbeddedPayloads(bytes: Uint8Array): EmbeddedPayloadType[] {
  if (bytes.length === 0)
    return []

  const found: EmbeddedPayloadType[] = []

  if (
    indexOfBytes(bytes, [0x50, 0x4B, 0x03, 0x04]) !== -1
    || indexOfBytes(bytes, [0x50, 0x4B, 0x05, 0x06]) !== -1
    || indexOfBytes(bytes, [0x50, 0x4B, 0x07, 0x08]) !== -1
  ) {
    found.push('zip')
  }

  if (indexOfBytes(bytes, [0x7F, 0x45, 0x4C, 0x46]) !== -1)
    found.push('elf')

  let isPe = false
  for (let i = 0; i + 64 <= bytes.length; i++) {
    if (bytes[i] === 0x4D && bytes[i + 1] === 0x5A) {
      const peOff = readU32LE(bytes, i + 60)
      if (
        peOff >= 64
        && i + peOff + 4 <= bytes.length
        && bytes[i + peOff] === 0x50
        && bytes[i + peOff + 1] === 0x45
        && bytes[i + peOff + 2] === 0x00
        && bytes[i + peOff + 3] === 0x00
      ) {
        isPe = true
        break
      }
    }
  }
  if (!isPe && indexOfBytes(bytes, [0x50, 0x45, 0x00, 0x00]) !== -1 && indexOfBytes(bytes, [0x4D, 0x5A]) !== -1)
    isPe = true
  if (isPe)
    found.push('pe')

  const sampleLen = Math.min(bytes.length, 64 * 1024)
  let lower = ''
  for (let i = 0; i < sampleLen; i++) {
    const c = bytes[i]
    lower += (c >= 0x41 && c <= 0x5A) ? String.fromCharCode(c + 32) : String.fromCharCode(c)
  }

  if (
    lower.includes('<!doctype html')
    || lower.includes('<html')
    || lower.includes('<head')
    || lower.includes('<body')
    || lower.includes('<iframe')
    || lower.includes('<svg')
  ) {
    found.push('html')
  }

  if (
    lower.includes('<script')
    || lower.includes('javascript:')
    || lower.includes('<?php')
    || lower.includes('#!/')
  ) {
    found.push('script')
  }

  return found
}

function addUnique(target: EmbeddedPayloadType[], items: EmbeddedPayloadType[]): void {
  for (const item of items) {
    if (!target.includes(item))
      target.push(item)
  }
}

interface WalkState {
  structureErrors: string[]
  interleavedLength: number
  embeddedTypes: EmbeddedPayloadType[]
  idatSize: number
  hasMdat: boolean
  mdatRanges: Array<[number, number]>
}

function walkContainer(
  buffer: Uint8Array,
  start: number,
  end: number,
  depth: number,
  isTopLevel: boolean,
  state: WalkState,
): number {
  if (depth > MAX_BOX_DEPTH) {
    state.structureErrors.push(`ISOBMFF nesting depth exceeds ${MAX_BOX_DEPTH}`)
    return start
  }

  let offset = start
  let boxIndex = 0
  while (offset < end) {
    if (offset + 8 > end) {
      if (isTopLevel && boxIndex > 0) {
        // Trailing garbage shorter than a box header after valid top-level boxes
        return offset
      }
      state.structureErrors.push(`truncated box header at offset ${offset}`)
      return offset
    }

    const rawSize = readU32BE(buffer, offset)
    const printable = isPrintableFourCC(buffer, offset + 4)
    const type = printable ? readFourCC(buffer, offset + 4) : ''

    if (isTopLevel && boxIndex === 0 && type !== 'ftyp') {
      state.structureErrors.push(`first top-level box must be 'ftyp' (got ${JSON.stringify(type)})`)
      return offset
    }

    if (isTopLevel && boxIndex > 0 && (!printable || !KNOWN_TOP_LEVEL_BOXES.has(type))) {
      // Stop at trailing data (e.g. appended ZIP/HTML/ELF) rather than treating it as a box
      return offset
    }

    if (!printable) {
      state.structureErrors.push(`invalid non-ASCII box type at offset ${offset}`)
      return offset
    }

    let boxSize = rawSize
    let headerSize = 8
    if (rawSize === 1) {
      if (offset + 16 > end) {
        state.structureErrors.push(`truncated 64-bit box header for '${type}' at offset ${offset}`)
        return offset
      }
      const hi = readU32BE(buffer, offset + 8)
      const lo = readU32BE(buffer, offset + 12)
      boxSize = hi * 0x1_0000_0000 + lo
      headerSize = 16
    }
    else if (rawSize === 0) {
      boxSize = end - offset
    }

    if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) {
      if (isTopLevel && boxIndex > 0)
        return offset
      state.structureErrors.push(`invalid size ${boxSize} for box '${type}' at offset ${offset}`)
      return offset
    }

    if (offset + boxSize > end) {
      if (isTopLevel && boxIndex > 0 && !KNOWN_TOP_LEVEL_BOXES.has(type))
        return offset
      state.structureErrors.push(`box '${type}' at offset ${offset} extends past container end (${offset + boxSize} > ${end})`)
      return offset
    }

    const payloadStart = offset + headerSize
    const payloadEnd = offset + boxSize

    if (type === 'mdat') {
      state.hasMdat = true
      state.mdatRanges.push([payloadStart, payloadEnd])
    }
    else if (type === 'idat') {
      state.idatSize = payloadEnd - payloadStart
    }
    else if (type === 'free' || type === 'skip') {
      const payload = buffer.subarray(payloadStart, payloadEnd)
      const embedded = detectEmbeddedPayloads(payload)
      if (embedded.length > 0) {
        state.interleavedLength += payload.length
        addUnique(state.embeddedTypes, embedded)
      }
    }
    else if (CONTAINER_BOXES.has(type)) {
      const childStart = FULL_CONTAINER_BOXES.has(type) ? payloadStart + 4 : payloadStart
      if (childStart > payloadEnd) {
        state.structureErrors.push(`truncated full box '${type}' at offset ${offset}`)
      }
      else if (childStart < payloadEnd) {
        const consumed = walkContainer(buffer, childStart, payloadEnd, depth + 1, false, state)
        if (consumed < payloadEnd) {
          const gap = payloadEnd - consumed
          state.interleavedLength += gap
          addUnique(state.embeddedTypes, detectEmbeddedPayloads(buffer.subarray(consumed, payloadEnd)))
        }
      }
    }

    offset = payloadEnd
    boxIndex++
  }

  return offset
}

function sniffHeicBrand(buffer: Uint8Array): boolean {
  if (buffer.length < 16)
    return false
  if (readFourCC(buffer, 4) !== 'ftyp')
    return false
  const boxSize = Math.min(buffer.length, readU32BE(buffer, 0))
  if (boxSize < 16)
    return false
  const major = readFourCC(buffer, 8)
  if (HEIC_BRANDS.has(major))
    return true
  for (let off = 16; off + 4 <= boxSize; off += 4) {
    if (HEIC_BRANDS.has(readFourCC(buffer, off)))
      return true
  }
  return false
}

/**
 * Inspect a HEIC/HEIF buffer for ISOBMFF structural validity, item location
 * bounds, trailing data, interleaved gaps, and embedded polyglot payloads.
 */
export function inspectHeic(buffer: Uint8Array): ImageInspection {
  const isValidBrand = sniffHeicBrand(buffer)
  const format = isValidBrand ? 'heif' : null
  const state: WalkState = {
    structureErrors: [],
    interleavedLength: 0,
    embeddedTypes: [],
    idatSize: 0,
    hasMdat: false,
    mdatRanges: [],
  }

  if (buffer.length < 12) {
    state.structureErrors.push('input is too short to be an ISOBMFF container')
    return {
      format,
      byteLength: buffer.length,
      logicalEnd: null,
      trailingLength: 0,
      hasTrailingData: false,
      embeddedTypes: [],
      polyglot: false,
      interleavedLength: 0,
      structureErrors: state.structureErrors,
      validStructure: false,
    }
  }

  const logicalEnd = walkContainer(buffer, 0, buffer.length, 0, true, state)
  const trailingLength = buffer.length > logicalEnd ? buffer.length - logicalEnd : 0

  if (trailingLength > 0)
    addUnique(state.embeddedTypes, detectEmbeddedPayloads(buffer.subarray(logicalEnd)))

  // Validate iloc item location extents stay within the container logical bounds
  if (state.structureErrors.length === 0 && logicalEnd > 0) {
    const boxes = parseISOBMFF(buffer.subarray(0, logicalEnd))
    const metaBox = findBox(boxes, 'meta')
    const ilocBox = metaBox?.children ? findBox(metaBox.children, 'iloc') : undefined
    if (ilocBox) {
      const locations = parseIloc(ilocBox.data)
      for (const loc of locations) {
        for (const ext of loc.extents) {
          const start = loc.baseOffset + ext.extentOffset
          const end = start + ext.extentLength
          if (loc.constructionMethod === 0) {
            if (start < 0 || ext.extentLength < 0 || end > logicalEnd) {
              state.structureErrors.push(
                `iloc item ${loc.itemId} extent [${start}, ${end}) exceeds container length ${logicalEnd}`,
              )
            }
          }
          else if (loc.constructionMethod === 1) {
            if (start < 0 || ext.extentLength < 0 || end > state.idatSize) {
              state.structureErrors.push(
                `iloc idat item ${loc.itemId} extent [${start}, ${end}) exceeds idat length ${state.idatSize}`,
              )
            }
          }
        }
      }
    }
  }

  return {
    format,
    byteLength: buffer.length,
    logicalEnd: logicalEnd > 0 ? logicalEnd : null,
    trailingLength,
    hasTrailingData: trailingLength > 0,
    embeddedTypes: state.embeddedTypes,
    polyglot: state.embeddedTypes.length > 0,
    interleavedLength: state.interleavedLength,
    structureErrors: state.structureErrors,
    validStructure: state.structureErrors.length === 0,
  }
}

export { inspectHeic as inspect }

/** Run a pre-decode scan hook and throw on rejection. */
export function runPreDecodeScan(
  buffer: Uint8Array,
  inspection: ImageInspection,
  scanner: PreDecodeScanner,
): void {
  const verdict = scanner(buffer, inspection)
  const clean = typeof verdict === 'boolean' ? verdict : verdict.clean
  if (!clean) {
    const detail = typeof verdict === 'object' && verdict !== null && !verdict.clean
      ? (verdict.reason ?? (verdict.signature ? `malware detected: ${verdict.signature}` : 'rejected by scanner'))
      : 'rejected by scanner'
    throw new Error(`ts-heic: pre-decode scan rejected input: ${detail}`)
  }
}
