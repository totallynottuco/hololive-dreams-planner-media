import type { SourceTables } from './project-scoring'
import type { GameOptimizerEvent, GameOptimizerEventChapter } from '../../source/captured-holodori/game-optimizer-event-types'

export const eventTables = ['Condition', 'EventStoryChapter', 'LangEventStoryChapter_Eng', 'Poster', 'LangPoster_Eng'] as const
const relayChapter = /^event_story_chapter-(marathon_event-relay-\d{3})-chapter-(\d{2})$/
const standardPoster = /^poster-(marathon_event-normal-\d{3})-chapter-01$/
const chapterInterval = 48 * 60 * 60 * 1000

export function projectEvents(tables: SourceTables): GameOptimizerEvent[] {
  const language = (table: string) => new Map(tables[table].map(row => [row.id, String(row.text ?? '')]))
  const posterNames = language('LangPoster_Eng')
  const chapterNames = language('LangEventStoryChapter_Eng')
  const posters = new Map(tables.Poster.map(row => [row.id, row]))
  const archiveTimes = new Map(tables.Condition
    .filter(row => /^cd-event_archive-time-marathon_event-relay-\d{3}$/.test(String(row.groupId)))
    .map(row => [String(row.groupId).slice('cd-event_archive-time-'.length), Number(row.startTime)]))
  const songs = tables.Music.filter(row => row.musicSingerType === 'MusicSingerType_MUSIC_SINGER_TYPE_SOLO' &&
    row.categoryType === 'MusicCategoryType_MUSIC_CATEGORY_TYPE_ORIGINAL' &&
    Array.isArray(row.characterIds) && row.characterIds.length === 1 && Number.isSafeInteger(Number(row.startTime)))
  const groups = new Map<string, { names: Set<string>; chapters: GameOptimizerEventChapter[]; expected: number }>()

  for (const row of tables.EventStoryChapter) {
    const match = relayChapter.exec(String(row.id))
    if (!match) continue
    const [, id, chapter] = match
    const number = Number(chapter)
    const group = groups.get(id) ?? { names: new Set<string>(), chapters: [], expected: 0 }
    groups.set(id, group)
    group.expected++
    const priority = String(row.priority)
    const date = /^(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(priority)
    if (!date || date[4] !== chapter) continue
    // The relay group date is encoded in the story order. Require a unique
    // game song scheduled at each chapter boundary before publishing the group.
    const startTime = Date.parse(`20${date[1]}-${date[2]}-${date[3]}T20:00:00+09:00`) + (number - 1) * chapterInterval
    const poster = posters.get(`poster-${id}-chapter-${chapter}`)
    const posterTitle = posterNames.get(poster?.nameLangId)?.match(/^(.+) \([^()]+\)$/)?.[1]
    const title = chapterNames.get(row.titleLangId)
    const matches = songs.filter(song => Number(song.startTime) === startTime)
    if (!posterTitle || !title || matches.length !== 1) continue
    const [song] = matches
    group.names.add(posterTitle)
    group.chapters.push({ number, title, startTime, characterId: String((song.characterIds as string[])[0]), songId: String(song.id) })
  }

  const relays: GameOptimizerEvent[] = [...groups].flatMap(([id, group]) => {
    const chapters = group.chapters.sort((left, right) => left.number - right.number)
    const [name] = group.names
    if (group.names.size !== 1 || chapters.length !== group.expected || !chapters.length ||
      chapters.some((chapter, index) => chapter.number !== index + 1 ||
        chapter.startTime !== chapters[0].startTime + index * chapterInterval)) return []
    const archiveTime = archiveTimes.get(id)
    return [{ id, name, startTime: chapters[0].startTime,
      ...(archiveTime && archiveTime > chapters.at(-1)!.startTime ? { archiveTime } : {}), chapters,
      songIds: chapters.map(chapter => chapter.songId) }]
  }).sort((left, right) => right.startTime - left.startTime)
  const standard: GameOptimizerEvent[] = tables.Poster.flatMap(row => {
    const match = standardPoster.exec(String(row.id))
    const name = posterNames.get(row.nameLangId)
    const date = /^(\d{2})(\d{2})(\d{2})00$/.exec(String(row.priority))
    if (!match || !name || !date) return []
    const dateLabel = `20${date[1]}-${date[2]}-${date[3]}`
    return [{ id: match[1], name, dateLabel, chapters: [], songIds: [] }]
  })
  return [...relays, ...standard]
}
