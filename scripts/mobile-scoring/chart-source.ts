export const CHART_TICKS_PER_BEAT = 480
export const CHART_CONTINUATION_TICKS = CHART_TICKS_PER_BEAT / 2

export const OFFICIAL_NOTE_TYPE = {
  normal: 1,
  flick: 2,
  longStart: 3,
  longRelay: 4,
  longContinuation: 5,
  longEnd: 6,
  longFlickEnd: 7
} as const

export type OfficialNoteType = (typeof OFFICIAL_NOTE_TYPE)[keyof typeof OFFICIAL_NOTE_TYPE]

export interface SourceChartEvent {
  tick: number
  noteType: OfficialNoteType
  lane: number
  sourceOrder: number
  width?: number
  critical?: boolean
}

export interface ParsedHolodoriChart {
  musicId: string
  scoreLevel: number
  measureCount: number
  baseBpm: number
  waveOffsetSeconds: number
  headerCounts: ChartHeaderCounts
  specialSkillTicks: Array<number | null>
  bpmChanges: BpmChange[]
  barChanges: Array<[measure: number, beats: number, precedingBeats: number]>
  events: SourceChartEvent[]
  previewHolds: Hold[]
  hiddenBezierPointCount: number
  clientNormalization: {
    inactiveHoldRelayCount: number
    mergedControlMarkerCount: number
    issues: string[]
  }
}

export interface ChartHeaderCounts {
  fullCombo: number
  total: number
  normal: number
  flick: number
  longStart: number
  longEnd: number
  longFlickEnd: number
  longRelay: number
  longContinuation: number
  damage: number
  ghost: number
}

export interface BpmChange {
  tick: number
  bpm: number
}

interface Bar {
  measure: number
  ticksPerMeasure: number
  precedingTicks: number
}

interface SourceNote {
  tick: number
  sourcePosition: string
  lane: number
  width: number
  type: number
  sourceOrder: number
}

interface Hold {
  points: SourceNote[]
  sourceOrder: number
}

function base62(value: string): number {
  const code = value.charCodeAt(0)
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 122) return code - 87
  if (code >= 65 && code <= 90) return code - 29
  throw new Error(`Invalid Holodori base-62 character: ${JSON.stringify(value)}`)
}

function base36(value: string): number {
  const result = Number.parseInt(value, 36)
  if (!Number.isInteger(result)) throw new Error(`Invalid Holodori base-36 character: ${JSON.stringify(value)}`)
  return result
}

function directive(source: string, name: string, fallback?: string): string {
  const match = source.match(new RegExp(`^#${name}\\s+(.+?)\\s*$`, 'mi'))
  if (match) return match[1].trim().replace(/^"|"$/gu, '')
  if (fallback !== undefined) return fallback
  throw new Error(`Missing #${name} chart directive`)
}

function directiveInteger(source: string, name: string, fallback?: number): number {
  const raw = directive(source, name, fallback === undefined ? undefined : String(fallback))
  const result = Number(raw)
  if (!Number.isInteger(result) || result < 0) throw new Error(`Invalid #${name} value: ${raw}`)
  return result
}

function buildBars(source: string): Bar[] {
  const lengths: Array<[number, number]> = []
  for (const line of source.split(/\r?\n/gu)) {
    const match = line.trim().match(/^#(\d{3})02:(.+)$/u)
    if (!match) continue
    const length = Number(match[2].trim())
    if (!Number.isFinite(length) || length <= 0) throw new Error(`Invalid measure length: ${line}`)
    lengths.push([Number(match[1]), length])
  }
  if (!lengths.length) lengths.push([0, 4])
  lengths.sort((left, right) => left[0] - right[0])
  return lengths.map(([measure, length], index) => ({
    measure,
    ticksPerMeasure: Math.trunc(length * CHART_TICKS_PER_BEAT),
    precedingTicks: index === 0
      ? 0
      : Math.trunc((measure - lengths[index - 1][0]) * lengths[index - 1][1] * CHART_TICKS_PER_BEAT)
  }))
}

function tickAt(bars: Bar[], measure: number, position: number, total: number): number {
  if (!Number.isInteger(position) || !Number.isInteger(total) || total <= 0) throw new Error('Invalid chart cell position')
  let barIndex = 0
  let accumulatedTicks = 0
  for (let index = 0; index < bars.length; index += 1) {
    if (bars[index].measure > measure) break
    barIndex = index
    accumulatedTicks += bars[index].precedingTicks
  }
  const bar = bars[barIndex]
  return accumulatedTicks
    + (measure - bar.measure) * bar.ticksPerMeasure
    + Math.trunc(position * bar.ticksPerMeasure / total)
}

function compressedCells(data: string): Array<{ position: number; cell: string; total: number }> {
  const found: Array<{ position: number; cell: string; total: number }> = []
  let index = 0
  let position = 0
  while (index < data.length) {
    if (data.slice(index, index + 2) === '0x') {
      if (index + 4 > data.length) throw new Error(`Truncated compressed chart cell: ${data}`)
      position += base62(data[index + 2]) * 62 + base62(data[index + 3])
      index += 4
      continue
    }
    if (index + 2 > data.length) throw new Error(`Odd chart cell data: ${data}`)
    const cell = data.slice(index, index + 2)
    if (cell !== '00') found.push({ position, cell, total: 0 })
    position += 1
    index += 2
  }
  for (const entry of found) entry.total = position
  return found
}

function notesForLine(
  data: string,
  bars: Bar[],
  measure: number,
  laneCharacter: string,
  nextSourceOrder: () => number
): SourceNote[] {
  const lane = base62(laneCharacter)
  const exactPosition = (position: number, total: number): string => {
    let a = position, b = total
    while (b) { const remainder = a % b; a = b; b = remainder }
    return `${measure}:${position / a}/${total / a}`
  }
  return compressedCells(data)
    .filter(({ cell }) => cell[0] !== '0')
    .map(({ position, cell, total }) => ({
      tick: tickAt(bars, measure, position, total),
      sourcePosition: exactPosition(position, total),
      lane,
      width: base62(cell[1]),
      type: base62(cell[0]),
      sourceOrder: nextSourceOrder()
    }))
}

function noteKey(note: Pick<SourceNote, 'tick' | 'lane'>): string {
  return `${note.tick}:${note.lane}`
}

function groupHolds(streams: Map<number, SourceNote[]>): Hold[] {
  const holds: Hold[] = []
  for (const stream of streams.values()) {
    const seen = new Set<string>()
    const sorted = [...stream]
      .sort((left, right) => left.tick - right.tick || left.sourceOrder - right.sourceOrder)
      .filter((note) => {
        const key = `${note.tick}:${note.lane}:${note.type}:${note.width}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    const openStarts: SourceNote[] = []
    const relayStock: SourceNote[] = []
    for (const note of sorted) {
      if (note.type === 1) {
        openStarts.push(note)
        continue
      }
      if (note.type !== 2) {
        relayStock.push(note)
        continue
      }
      const startIndex = openStarts.findIndex((start) => start.tick <= note.tick)
      if (startIndex < 0) continue
      const start = openStarts.splice(startIndex, 1)[0]
      const relays = relayStock
        .filter((relay) => start.tick <= relay.tick && relay.tick <= note.tick)
        .sort((left, right) => left.tick - right.tick || left.sourceOrder - right.sourceOrder)
      for (const relay of relays) relayStock.splice(relayStock.indexOf(relay), 1)
      holds.push({ points: [start, ...relays, note], sourceOrder: start.sourceOrder })
    }
  }
  return holds
}

function consumeFlickEndpoints(holds: Hold[], flicks: SourceNote[]): Set<SourceNote> {
  const result = new Set<SourceNote>()
  const endpoints = new Map<string, SourceNote[]>()
  for (const hold of holds) {
    const endpoint = hold.points.at(-1)
    if (!endpoint) continue
    const key = noteKey(endpoint)
    endpoints.set(key, [...(endpoints.get(key) ?? []), endpoint])
  }
  const overlays = new Map<string, SourceNote[]>()
  for (const flick of flicks) {
    const key = noteKey(flick)
    overlays.set(key, [...(overlays.get(key) ?? []), flick])
  }
  for (const [key, candidates] of endpoints) {
    const available = overlays.get(key) ?? []
    for (const overlay of available) {
      const exact = candidates.find((candidate) => !result.has(candidate) && candidate.width === overlay.width)
      const endpoint = exact ?? candidates.find((candidate) => !result.has(candidate))
      if (endpoint) result.add(endpoint)
    }
  }
  return result
}

function headerCounts(source: string): ChartHeaderCounts {
  return {
    fullCombo: directiveInteger(source, 'FULL_COMBO_NOTE_COUNT'),
    total: directiveInteger(source, 'TOTAL_NOTE_COUNT'),
    normal: directiveInteger(source, 'NORMAL_NOTE_COUNT'),
    flick: directiveInteger(source, 'FLICK_NOTE_COUNT'),
    longStart: directiveInteger(source, 'LONG_START_NOTE_COUNT'),
    longEnd: directiveInteger(source, 'LONG_END_NOTE_COUNT'),
    longFlickEnd: directiveInteger(source, 'LONG_FLICK_END_NOTE_COUNT'),
    longRelay: directiveInteger(source, 'LONG_RELAY_NOTE_COUNT'),
    longContinuation: directiveInteger(source, 'LONG_CONTINUE_NOTE_COUNT'),
    damage: directiveInteger(source, 'DAMAGE_NOTE_COUNT', 0),
    ghost: directiveInteger(source, 'GHOST_NOTE_COUNT', 0)
  }
}

function derivedCounts(events: SourceChartEvent[]): Omit<ChartHeaderCounts, 'total' | 'ghost'> {
  const count = (noteType: OfficialNoteType): number => events.filter((event) => event.noteType === noteType).length
  return {
    fullCombo: events.length,
    normal: count(OFFICIAL_NOTE_TYPE.normal),
    flick: count(OFFICIAL_NOTE_TYPE.flick),
    longStart: count(OFFICIAL_NOTE_TYPE.longStart),
    longEnd: count(OFFICIAL_NOTE_TYPE.longEnd),
    longFlickEnd: count(OFFICIAL_NOTE_TYPE.longFlickEnd),
    longRelay: count(OFFICIAL_NOTE_TYPE.longRelay),
    longContinuation: count(OFFICIAL_NOTE_TYPE.longContinuation),
    damage: 0
  }
}

function assertCounts(source: ChartHeaderCounts, events: SourceChartEvent[]): void {
  if (source.damage !== 0) throw new Error('Damage-note scoring is not modeled; refusing to generate an incomplete chart')
  const derived = derivedCounts(events)
  for (const key of Object.keys(derived) as Array<keyof typeof derived>) {
    if (source[key] !== derived[key]) {
      throw new Error(`Chart ${key} mismatch: header ${source[key]}, parsed ${derived[key]}`)
    }
  }
  if (source.total !== source.fullCombo + source.ghost) {
    throw new Error(`Unsupported TOTAL_NOTE_COUNT semantics: ${source.total} != ${source.fullCombo} combo + ${source.ghost} ghost`)
  }
}

export function parseHolodoriSus(source: string): ParsedHolodoriChart {
  const bars = buildBars(source)
  const bpmDefinitions = new Map<string, number>()
  const bpmChanges: BpmChange[] = []
  const specialSkillTicks: Array<number | null> = [null, null, null, null, null]
  const taps: SourceNote[] = []
  const directionals: SourceNote[] = []
  const holdStreams = new Map<number, SourceNote[]>()
  let sourceOrder = 0
  const nextSourceOrder = (): number => sourceOrder++

  for (const rawLine of source.split(/\r?\n/gu)) {
    const line = rawLine.trim()
    const definition = line.match(/^#BPM([0-9a-zA-Z]{2}):(.+)$/u)
    if (definition) {
      const bpm = Number(definition[2].trim())
      if (!Number.isFinite(bpm) || bpm <= 0) throw new Error(`Invalid BPM definition: ${line}`)
      bpmDefinitions.set(definition[1], bpm)
      continue
    }
    const entry = line.match(/^#(\d{3})([0-9A-Za-z])([0-9A-Za-z]):(.+)$/u)
    if (!entry) continue
    const measure = Number(entry[1])
    const event = entry[2]
    const laneCharacter = entry[3]
    const data = entry[4].trim()
    if (event === '0' && laneCharacter === '8') {
      for (const { position, cell, total } of compressedCells(data)) {
        const bpm = bpmDefinitions.get(cell)
        if (!bpm) throw new Error(`Unknown BPM definition ${cell}`)
        bpmChanges.push({ tick: tickAt(bars, measure, position, total), bpm })
      }
    } else if (event === '0' && laneCharacter.toUpperCase() === 'B') {
      for (const { position, cell, total } of compressedCells(data)) {
        const slot = base62(cell[0]) * 62 + base62(cell[1])
        if (slot < 1 || slot > 5) throw new Error(`Invalid SP skill slot ${slot}`)
        if (specialSkillTicks[slot - 1] !== null) throw new Error(`Duplicate SP skill slot ${slot}`)
        specialSkillTicks[slot - 1] = tickAt(bars, measure, position, total)
      }
    } else if (event === '1') {
      taps.push(...notesForLine(data, bars, measure, laneCharacter, nextSourceOrder))
    } else if (event === '5') {
      directionals.push(...notesForLine(data, bars, measure, laneCharacter, nextSourceOrder))
    }
  }

  // The long-note header is #mmm3<lane><channel>. The generic three-character event matcher above
  // cannot retain both suffix characters, so parse long streams in a dedicated pass.
  holdStreams.clear()
  for (const rawLine of source.split(/\r?\n/gu)) {
    const match = rawLine.trim().match(/^#(\d{3})3([0-9a-z])([0-9a-zA-Z]):(.+)$/u)
    if (!match) continue
    const measure = Number(match[1])
    const channel = base36(match[3])
    holdStreams.set(channel, [
      ...(holdStreams.get(channel) ?? []),
      ...notesForLine(match[4].trim(), bars, measure, match[2], nextSourceOrder)
    ])
  }

  // Format 4.0.0 doubles the horizontal resolution of the playable area.
  // The left edge remains 2. Normalize taps, control markers and hold points
  // together before matching them. Never round a half-lane or discard a note.
  const format = directive(source, 'VISION_SUS_FORMAT_VERSION', '')
  if (format && format !== '2' && format !== '4.0.0') throw new Error('Unsupported SUS format ' + format)
  if (format === '4.0.0') {
    const normalize = (note: SourceNote) => {
      if (note.lane < 2 || note.width <= 0 || note.lane + note.width > 26) {
        throw new Error('Unsupported v4 note geometry in ' + directive(source, 'MUSIC_ID'))
      }
      note.lane = 2 + (note.lane - 2) / 2
      note.width /= 2
    }
    taps.forEach(normalize)
    directionals.forEach(normalize)
    for (const points of holdStreams.values()) points.forEach(normalize)
  }

  const holds = groupHolds(holdStreams)
  // Denominator-only evidence. Do not insert these points into the retained
  // scoring/combo stream. Native references: docs/live-score-client.md.
  const normalizationIssues = new Set<string>()
  const allLongPoints = [...holdStreams.values()].flat()
  const heldPoints = holds.flatMap(hold => hold.points)
  if (allLongPoints.length !== heldPoints.length) normalizationIssues.add('duplicate-or-unpaired-long-points')
  const longPositions = new Map<string, SourceNote[]>()
  const fullPosition = (note: SourceNote) => `${note.sourcePosition}:${note.lane}:${note.width}`
  for (const point of allLongPoints) {
    const key = fullPosition(point)
    longPositions.set(key, [...(longPositions.get(key) ?? []), point])
    if (![1, 2, 3, 5].includes(point.type)) normalizationIssues.add('unreviewed-long-point-type')
    if (point.lane < 2 || point.width <= 0 || point.lane + point.width > 14) normalizationIssues.add('invalid-long-point-lane')
  }
  if (taps.some(note => ![1, 2, 3].includes(note.type)) || directionals.some(note => ![1, 2, 6].includes(note.type))) normalizationIssues.add('unreviewed-tap-or-directional-type')
  const controls = [...taps.filter(note => note.type === 3), ...directionals.filter(note => note.type === 2 || note.type === 6)]
  for (const marker of controls) {
    // The client consumes matching line-control tokens while retaining the
    // actual long point. Multiple hold channels can share the same position.
    if (!longPositions.has(fullPosition(marker))) normalizationIssues.add('unmerged-control-marker')
  }
  const slideStartKeys = new Set(holds.map((hold) => noteKey(hold.points[0])))
  const slideEndKeys = new Set(holds.map((hold) => noteKey(hold.points.at(-1)!)))
  const tapKeys = new Set(taps.filter((note) => note.type === 1).map(noteKey))
  const flickDirectionals = directionals.filter((note) => note.type === 1 || note.type === 3 || note.type === 4)
  const flickKeys = new Set(flickDirectionals.map(noteKey))
  const flickEndpoints = consumeFlickEndpoints(holds, flickDirectionals)
  const criticalKeys = new Set(taps.filter(note => note.type === 2).map(noteKey))
  const events: SourceChartEvent[] = []
  const emit = (note: SourceNote, noteType: OfficialNoteType, critical = criticalKeys.has(noteKey(note))): void => {
    events.push({ tick: note.tick, lane: note.lane, width: note.width, sourceOrder: note.sourceOrder, noteType, critical })
  }

  for (const tap of taps) {
    if (tap.type !== 1 || tap.lane < 2 || tap.lane >= 14 || slideStartKeys.has(noteKey(tap))) continue
    emit(tap, flickKeys.has(noteKey(tap)) ? OFFICIAL_NOTE_TYPE.flick : OFFICIAL_NOTE_TYPE.normal)
  }
  for (const directional of flickDirectionals) {
    const key = noteKey(directional)
    if (directional.lane < 2 || directional.lane >= 14 || slideStartKeys.has(key) || slideEndKeys.has(key) || tapKeys.has(key)) continue
    emit(directional, OFFICIAL_NOTE_TYPE.flick)
  }
  const occupied = new Set([
    ...taps.filter((note) => note.type === 1).map(noteKey),
    ...flickDirectionals.map(noteKey),
    ...holds.flatMap((hold) => hold.points.map(noteKey))
  ])
  for (const critical of taps) {
    if (critical.type !== 2 || critical.lane < 2 || critical.lane >= 14 || occupied.has(noteKey(critical))) continue
    emit(critical, OFFICIAL_NOTE_TYPE.normal)
  }

  let hiddenBezierPointCount = 0
  for (const hold of holds) {
    const start = hold.points[0]
    const end = hold.points.at(-1)!
    const critical = criticalKeys.has(noteKey(start))
    emit(start, OFFICIAL_NOTE_TYPE.longStart, critical)
    for (const relay of hold.points.slice(1, -1)) {
      if (relay.type === 3) emit(relay, OFFICIAL_NOTE_TYPE.longRelay, critical || criticalKeys.has(noteKey(relay)))
      else if (relay.type === 4) hiddenBezierPointCount += 1
      else if (relay.type !== 5) throw new Error(`Unknown long-note relay type ${relay.type}`)
    }
    emit(end, flickEndpoints.has(end) ? OFFICIAL_NOTE_TYPE.longFlickEnd : OFFICIAL_NOTE_TYPE.longEnd,
      critical || criticalKeys.has(noteKey(end)))
    const firstContinuation = Math.floor(start.tick / CHART_CONTINUATION_TICKS) + 1
    const lastContinuation = Math.ceil(end.tick / CHART_CONTINUATION_TICKS) - 1
    for (let grid = firstContinuation; grid <= lastContinuation; grid += 1) {
      events.push({
        tick: grid * CHART_CONTINUATION_TICKS,
        lane: start.lane,
        width: start.width,
        sourceOrder: start.sourceOrder,
        noteType: OFFICIAL_NOTE_TYPE.longContinuation
      })
    }
  }

  events.sort((left, right) => left.tick - right.tick
    || left.noteType - right.noteType
    || left.lane - right.lane
    || left.sourceOrder - right.sourceOrder)
  const counts = headerCounts(source)
  assertCounts(counts, events)
  if (hiddenBezierPointCount > 0) {
    throw new Error('Bezier control points have unresolved score-coefficient behavior; refusing to guess')
  }

  const baseBpm = Number(directive(source, 'BASEBPM', '120'))
  if (!Number.isFinite(baseBpm) || baseBpm <= 0) throw new Error('Invalid #BASEBPM value')
  if (!bpmChanges.length) bpmChanges.push({ tick: 0, bpm: baseBpm })
  bpmChanges.sort((left, right) => left.tick - right.tick)
  if (bpmChanges[0].tick !== 0) bpmChanges.unshift({ tick: 0, bpm: baseBpm })
  let barTicks = 0
  const barChanges: ParsedHolodoriChart['barChanges'] = bars.map(bar => [
    bar.measure, bar.ticksPerMeasure / CHART_TICKS_PER_BEAT,
    (barTicks += bar.precedingTicks) / CHART_TICKS_PER_BEAT
  ])

  return {
    musicId: directive(source, 'MUSIC_ID'),
    scoreLevel: directiveInteger(source, 'SCORE_LEVEL'),
    measureCount: directiveInteger(source, 'MEASURE_COUNT'),
    baseBpm,
    waveOffsetSeconds: Number(directive(source, 'WAVEOFFSET', '0')),
    headerCounts: counts,
    specialSkillTicks,
    bpmChanges,
    barChanges,
    events,
    previewHolds: holds,
    hiddenBezierPointCount,
    clientNormalization: {
      inactiveHoldRelayCount: heldPoints.filter(point => point.type === 5).length,
      mergedControlMarkerCount: controls.length,
      issues: [...normalizationIssues].sort()
    }
  }
}

export function chartTickToMicroseconds(tick: number, bpmChanges: readonly BpmChange[], waveOffsetSeconds = 0): number {
  if (!bpmChanges.length || bpmChanges[0].tick !== 0) throw new Error('A BPM change at tick zero is required')
  let seconds = -waveOffsetSeconds
  let previousTick = 0
  let previousBpm = bpmChanges[0].bpm
  for (const change of bpmChanges.slice(1)) {
    if (tick <= change.tick) break
    seconds += (change.tick - previousTick) * 60 / (CHART_TICKS_PER_BEAT * previousBpm)
    previousTick = change.tick
    previousBpm = change.bpm
  }
  seconds += (tick - previousTick) * 60 / (CHART_TICKS_PER_BEAT * previousBpm)
  return Math.round(seconds * 1_000_000)
}
