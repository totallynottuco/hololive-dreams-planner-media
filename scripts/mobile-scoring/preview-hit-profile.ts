import { CHART_TICKS_PER_BEAT, OFFICIAL_NOTE_TYPE, chartTickToMicroseconds, type ParsedHolodoriChart } from './chart-source'

/** A compact sidecar keyed to the same sorted events used for chart scoring. */
export function previewHitProfile(chart: ParsedHolodoriChart, officialHash: string): [string, number, string] {
  if (chart.events.length > 0x10000) throw Error('Chart hit profile exceeds 16-bit event indexes')
  const critical: number[] = []
  const endpoints = new Map<number, number>()
  chart.events.forEach((event, index) => {
    if (event.critical) critical.push(index)
    if (event.noteType === OFFICIAL_NOTE_TYPE.longStart || event.noteType === OFFICIAL_NOTE_TYPE.longEnd
      || event.noteType === OFFICIAL_NOTE_TYPE.longFlickEnd) endpoints.set(event.sourceOrder, index)
  })
  const buffer = Buffer.alloc(2 * critical.length + 4 * chart.previewHolds.length)
  critical.forEach((index, ordinal) => buffer.writeUInt16LE(index, ordinal * 2))
  chart.previewHolds.forEach(({ points }, ordinal) => {
    const start = endpoints.get(points[0].sourceOrder)
    const end = endpoints.get(points[points.length - 1].sourceOrder)
    if (start === undefined || end === undefined || start >= end) throw Error('Invalid paired hit profile endpoints')
    const offset = 2 * critical.length + 4 * ordinal
    buffer.writeUInt16LE(start, offset)
    buffer.writeUInt16LE(end, offset + 2)
  })
  return [officialHash, critical.length, buffer.toString('base64')]
}

// Keep the existing nibble format for integral lanes. The h2: prefix is
// deliberately outside base64 so older readers cannot mistake half-lanes for it.
const fractional = ({ lane, width }: { lane: number, width?: number }) =>
  !Number.isInteger(lane) || !Number.isInteger(width)

function writeLane(buffer: Buffer, offset: number, lane: number, width: number, wide: boolean) {
  if (!Number.isInteger(lane * 2) || !Number.isInteger(width * 2) || lane < 2 || width <= 0 || lane + width > 14) return false
  if (wide) {
    buffer[offset] = lane * 2
    buffer[offset + 1] = width * 2
  } else buffer[offset] = lane * 16 + width
  return true
}

export function previewLanes(chart: ParsedHolodoriChart): string | null {
  const wide = chart.events.some(fractional)
  const stride = wide ? 2 : 1
  const lanes = Buffer.alloc(stride * chart.events.length)
  for (const [index, { lane, width }] of chart.events.entries()) {
    if (!writeLane(lanes, index * stride, lane, width ?? 0, wide)) return null
  }
  return (wide ? 'h2:' : '') + lanes.toString('base64')
}

export function previewChartGeometry(chart: ParsedHolodoriChart) {
  const time = (tick: number) => chartTickToMicroseconds(tick, chart.bpmChanges, chart.waveOffsetSeconds)
  const bpms = chart.bpmChanges.map(({ tick, bpm }) => [tick / CHART_TICKS_PER_BEAT, bpm, time(tick) / 1e6])
  const bars = chart.barChanges
  const lastBeat = (chart.events.at(-1)?.tick ?? 0) / CHART_TICKS_PER_BEAT
  const [measure, beats, preceding] = bars.findLast(([, , beat]) => beat <= lastBeat) ?? bars[0]
  const columns = Math.max(1, Math.ceil((measure + (lastBeat - preceding) / beats) / 4))
  const wide = chart.previewHolds.some(({ points }) => points.some(fractional))
  const stride = wide ? 6 : 5
  const holds = Buffer.alloc(chart.previewHolds.reduce((sum, hold) => sum + 2 + stride * hold.points.length, 0))
  let offset = 0
  for (const { points } of chart.previewHolds) {
    holds.writeUInt16LE(points.length, offset)
    offset += 2
    for (const { tick, lane, width } of points) {
      const micros = time(tick)
      if (micros < 0 || micros > 0xffffffff || !writeLane(holds, offset + 4, lane, width, wide)) return null
      holds.writeUInt32LE(micros, offset)
      offset += stride
    }
  }
  return [columns, bpms, bars, (wide ? 'h2:' : '') + holds.toString('base64')] as const
}
