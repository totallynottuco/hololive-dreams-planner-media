import { validateScoringData, type ScoringData } from '../../source/hololive/vendor/shared/scoring-data';
import type { AccountManifestShape } from '../../source/hololive/vendor/shared/account-data';

export const sourceTables = ['Character', 'Card', 'CardLevel', 'CardPotential', 'CharacterGrouping', 'LiveLeaderSkill', 'LivePassiveSkill', 'LivePassiveSkillLevel', 'LivePassiveSkillEffect', 'LiveActiveSkill', 'LiveActiveSkillLevel', 'LiveActiveSkillEffect', 'LiveSpecialSkill', 'LiveSpecialSkillLevel', 'LiveSkillEffectTarget', 'LiveSkillTrigger', 'Music', 'LiveCombo', 'LangCharacterGrouping_Eng', 'LangMusic_Eng', ...['LiveLeaderSkill', 'LivePassiveSkillLevel', 'LivePassiveSkillEffect', 'LiveActiveSkillLevel', 'LiveActiveSkillEffect', 'LiveSpecialSkillLevel', 'LiveSkillEffectTarget', 'LiveSkillTrigger'].map(name => `LangGenerated${name}_Eng`)] as const
type Row = Record<string, unknown>
export type SourceTables = Record<string, Row[]>
export function buildScoringData(tables: SourceTables, musicIds: readonly string[], account: AccountManifestShape, metadata: ScoringData['metadata']): ScoringData {
  const str = (value: unknown): string => { if (typeof value !== 'string' || !value) throw new Error('Missing source identifier'); return value }
  const integer = (value: unknown, defaultValue?: number): number => {
    if (value === undefined && defaultValue !== undefined) return defaultValue
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) throw new Error(`Invalid source integer ${value}`)
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 0) throw new Error(`Unsafe source integer ${value}`)
    return number
  }
  const enumSuffix = (value: unknown, prefix: string): string => {
    const text = str(value)
    if (!text.startsWith(prefix)) throw new Error(`Unknown source enum ${text}`)
    return text.slice(prefix.length)
  }
  const attr = (value: unknown): string | null => value === undefined ? null : ({ ATTRIBUTE_1: 'cute', ATTRIBUTE_2: 'pure', ATTRIBUTE_3: 'happy' }[enumSuffix(value, 'CardAttributeType_CARD_ATTRIBUTE_TYPE_')] ?? (() => { throw new Error(`Unknown attribute ${value}`) })())
  const strings = (value: unknown): string[] => { if (value === undefined) return []; if (!Array.isArray(value)) throw new Error('Expected identifier array'); return value.map(str) }
  const language = new Map(Object.entries(tables).filter(([name]) => name.startsWith('Lang')).flatMap(([, rows]) => rows.filter(row => typeof row.text === 'string' && row.text.length).map(row => [str(row.id), str(row.text)] as const)))
  const description = (row: Row): { descriptionId: string; description: string } => {
    const descriptionId = str(row.descriptionLangId)
    const text = language.get(descriptionId)
    if (!text) throw new Error(`Missing English description ${descriptionId}`)
    return { descriptionId, description: text }
  }
  const dictionary = (rows: Row[], transform: (row: Row) => unknown): Record<string, unknown> => {
    const ids = rows.map(row => str(row.id))
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate source identifiers')
    return Object.fromEntries(rows.map(row => [str(row.id), transform(row)]))
  }
  const grouped = (rows: Row[], order: string, transform: (row: Row) => unknown): Record<string, unknown[]> => {
    const result: Record<string, Row[]> = {}
    for (const row of rows) (result[str(row.groupId)] ??= []).push(row)
    return Object.fromEntries(Object.entries(result).map(([key, entries]) => [key, entries.sort((a, b) => integer(a[order], 0) - integer(b[order], 0)).map(transform)]))
  }
  const skills = (kind: 'Leader' | 'Passive' | 'Active' | 'Special'): Record<string, unknown> => dictionary(tables[`Live${kind}Skill`], row => {
    const levels = kind === 'Leader' ? [{ ...row, level: 1 }] : tables[`Live${kind}SkillLevel`].filter(level => level[`live${kind}SkillId`] === row.id).sort((a, b) => integer(a.level) - integer(b.level))
    return { id: row.id, levels: levels.map(level => {
      const effect = kind === 'Leader' || kind === 'Passive' ? 'Passive' : 'Active'
      const additionalId = level[`additionalLive${effect}SkillEffectGroupId`]
      return { level: level.level, ...description(level),
        branches: [{ kind: 'primary', effectGroupId: str(level[`live${effect}SkillEffectGroupId`]), triggerGroupId: level.liveSkillTriggerGroupId ?? null }, ...(additionalId ? [{ kind: 'additional', effectGroupId: str(additionalId), triggerGroupId: level.additionalLiveSkillTriggerGroupId ?? null }] : [])],
        cooldownMilliseconds: kind === 'Active' ? integer(level.coolTimeMillisecond) : null,
        durationMilliseconds: kind === 'Active' || kind === 'Special' ? integer(level.effectDurationMillisecond, 0) : null,
        activationProbabilityPermil: kind === 'Active' ? integer(level.activationProbabilityPermilMultiply) : null }
    }) }
  })
  const output = {
    schemaVersion: 1,
    metadata,
    characterIds: tables.Character.map(row => str(row.id)).sort(),
    cards: dictionary(tables.Card, row => ({ id: row.id, characterId: row.characterId, levelGroupId: row.cardLevelGroupId, potentialGroupId: row.cardPotentialGroupId, passiveSkillId: row.livePassiveSkillId, activeSkillId: row.liveActiveSkillId, specialSkillId: row.liveSpecialSkillId })),
    groups: dictionary(tables.CharacterGrouping, row => ({ id: row.id, name: language.get(str(row.nameLangId)), characterIds: strings(row.characterIds) })),
    songs: dictionary(tables.Music.filter(row => musicIds.includes(String(row.id))), row => ({ id: row.id, title: language.get(str(row.titleLangId)), titleId: row.titleLangId, characterIds: strings(row.characterIds), singerType: enumSuffix(row.musicSingerType, 'MusicSingerType_MUSIC_SINGER_TYPE_').toLowerCase(), scoreCoefficientPermil: integer(row.liveScoreCoefficientPermil), comboGroupId: row.liveComboGroupId })),
    levelBonuses: grouped(tables.CardLevel.filter(row => account.cardLevelBases[str(row.groupId)]), 'level', row => ({ level: integer(row.level), liveDeckPowerPermyriadUp: integer(row.liveDeckPowerPermyriadUp, 0) })),
    bloomEffects: grouped(tables.CardPotential, 'upgradeCount', row => ({ bloomStage: integer(row.upgradeCount), type: enumSuffix(row.effectType, 'CardPotentialEffectType_CARD_POTENTIAL_EFFECT_TYPE_'), value: integer(row.value) })),
    leaderSkills: skills('Leader'), passiveSkills: skills('Passive'), activeSkills: skills('Active'), specialSkills: skills('Special'),
    passiveEffects: grouped(tables.LivePassiveSkillEffect, 'number', row => ({ number: integer(row.number), type: enumSuffix(row.type, 'LivePassiveSkillEffectType_LIVE_PASSIVE_SKILL_EFFECT_TYPE_'), value: integer(row.value), targetId: row.liveSkillEffectTargetId, ...description(row) })),
    activeEffects: grouped(tables.LiveActiveSkillEffect, 'number', row => ({ number: integer(row.number), type: enumSuffix(row.type, 'LiveActiveSkillEffectType_LIVE_ACTIVE_SKILL_EFFECT_TYPE_'), value: integer(row.value, 0), ...description(row) })),
    targets: dictionary(tables.LiveSkillEffectTarget, row => ({ id: row.id, type: enumSuffix(row.type, 'LiveSkillEffectTargetType_LIVE_SKILL_EFFECT_TARGET_TYPE_'), targetCount: row.targetCount === undefined ? null : integer(row.targetCount), attribute: attr(row.cardAttributeType), groupId: row.characterGroupingId ?? null, ...description(row) })),
    triggers: grouped(tables.LiveSkillTrigger, 'number', row => ({ number: integer(row.number), type: enumSuffix(row.type, 'LiveSkillTriggerType_LIVE_SKILL_TRIGGER_TYPE_'), threshold: integer(row.threshold, 0), attribute: attr(row.cardAttributeType), groupId: row.characterGroupingId ?? null, characterIds: strings(row.characterIds), judgementType: row.liveNoteJudgementType === undefined ? null : enumSuffix(row.liveNoteJudgementType, 'LiveNoteJudgementType_LIVE_NOTE_JUDGEMENT_TYPE_'), ...description(row) })),
    comboGroups: grouped(tables.LiveCombo, 'comboCountFrom', row => ({ comboCountFrom: integer(row.comboCountFrom, 0), scoreUpPermil: integer(row.scoreUpPermil, 0) }))
  }
  return validateScoringData(output, {metadata,cards:tables.Card.map(row=>({id:str(row.id)}))}, musicIds,account)
}
