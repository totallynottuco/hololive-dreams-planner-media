
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'


type JsonRecord = Record<string, unknown>
type WrappedRow = { id?: string; group_id?: string; main_story_chapter_id?: string; number?: number; data: JsonRecord }

const resourceKeys = {
  'item-skill_tree_leader-1': 'redCube',
  'item-skill_tree_leader-2': 'redHexa',
  'item-skill_tree_leader-3': 'redStarCube',
  'item-skill_tree_card-1': 'blueCube',
  'item-skill_tree_card-2': 'blueHexa',
  'item-skill_tree_content-1': 'yellowCube',
  'item-skill_tree_content-2': 'yellowHexa',
  'item-skill_tree_allmember-1': 'greenCube',
  'item-skill_tree_allmember-2': 'greenHexa'
} as const

const nodeTypes = {
  SkillTreeNodeType_SKILL_TREE_NODE_TYPE_LEADER: 'leader',
  SkillTreeNodeType_SKILL_TREE_NODE_TYPE_CARD: 'card',
  SkillTreeNodeType_SKILL_TREE_NODE_TYPE_CONTENT: 'content',
  SkillTreeNodeType_SKILL_TREE_NODE_TYPE_ALL_MEMBER: 'support',
  SkillTreeNodeType_SKILL_TREE_NODE_TYPE_CONNECTION: 'connect'
} as const

async function rows(root: string, file: string): Promise<WrappedRow[]> {
  const input = JSON.parse(await readFile(resolve(root, file), 'utf8')) as unknown
  if (!Array.isArray(input)) throw new Error(`${file} must contain an array`)
  return input as WrappedRow[]
}

function idOf(row: WrappedRow): string {
  return String(row.id ?? row.data.id ?? '')
}

function groupOf(row: WrappedRow): string {
  return String(row.group_id ?? row.data.groupId ?? '')
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)]
}

function plainText(value: unknown): string {
  return String(value ?? '').replaceAll('[highlight]', '').replaceAll('[/highlight]', '')
}

function cardAttribute(value: unknown): 'cute' | 'pure' | 'happy' | null {
  const match = String(value ?? '').match(/_(1|2|3)$/)
  return match ? ({ '1': 'cute', '2': 'pure', '3': 'happy' } as const)[match[1] as '1' | '2' | '3'] : null
}

function conditionLevel(groupId: unknown, conditions: Map<string, JsonRecord[]>): number | null {
  if (!groupId) return null
  const entries = conditions.get(String(groupId)) ?? []
  const [entry] = entries
  const level = Number(entry?.min)
  if (entries.length !== 1 || entry.type !== 'ConditionType_CONDITION_TYPE_PLAYER_LEVEL' ||
    entry.minMaxType !== 'ConditionMinMaxType_CONDITION_MIN_MAX_TYPE_MIN' || !Number.isSafeInteger(level) || level < 0) {
    throw new Error(`Unsupported Board unlock condition ${groupId}`)
  }
  return level
}

export async function projectAccount(root:string, progression:{cards:{id:string;memberName:string}[];metadata:{catalogVersion:string;sourceCommit:string}}) {
  const [
    characterRows,
    characterGroupingRows,
    characterProductionRows,
    levelRows,
    playerLevelRows,
    mainStoryChapterRows,
    mainStoryRows,
    posterRows,
    posterCollectEffectRows,
    settingRows,
    positionRows,
    nodeRows,
    effectRows,
    effectValueLimitRows,
    targetRows,
    passiveTriggerRows,
    connectRows,
    connectExtentRows,
    conditionRows,
    costumeRows,
    costumeLanguageRows,
    groupingLanguageRows,
    productionLanguageRows,
    generatedEffectLanguageRows,
    effectLanguageRows
  ] = await Promise.all([
    rows(root, 'Character.json'),
    rows(root, 'CharacterGrouping.json'),
    rows(root, 'CharacterProduction.json'),
    rows(root, 'CharacterLevel.json'),
    rows(root, 'PlayerLevel.json'),
    rows(root, 'MainStoryChapter.json'),
    rows(root, 'MainStory.json'),
    rows(root, 'Poster.json'),
    rows(root, 'PosterCollectEffect.json'),
    rows(root, 'Setting.json'),
    rows(root, 'SkillTreeNodePosition.json'),
    rows(root, 'SkillTreeNode.json'),
    rows(root, 'SkillTreeEffect.json'),
    rows(root, 'SkillTreeEffectValueLimit.json'),
    rows(root, 'SkillTreeEffectTarget.json'),
    rows(root, 'SkillTreeEffectPassiveTrigger.json'),
    rows(root, 'SkillTreeConnectEffect.json'),
    rows(root, 'SkillTreeConnectEffectExtent.json'),
    rows(root, 'Condition.json'),
    rows(root, 'Costume.json'),
    rows(root, 'LangCostume_Eng.json'),
    rows(root, 'LangCharacterGrouping_Eng.json'),
    rows(root, 'LangCharacterProduction_Eng.json'),
    rows(root, 'LangGeneratedSkillTreeEffect_Eng.json'),
    rows(root, 'LangSkillTreeEffect_Eng.json')
  ])
  const [cardRows, cardLevelRows, cardPotentialRows, generatedConnectEffectLanguageRows] = await Promise.all([
    rows(root, 'Card.json'),
    rows(root, 'CardLevel.json'),
    rows(root, 'CardPotential.json'),
    rows(root, 'LangGeneratedSkillTreeConnectEffect_Eng.json')
  ])

  const supportedNames = new Set(progression.cards.map((card) => card.memberName))
  const characterSource = characterRows
    .map((row) => row.data)
    .filter((data) => data.isPlayable === true && supportedNames.has(String(data.nameEng)))
  if (characterSource.length !== supportedNames.size) {
    throw new Error(`Expected ${supportedNames.size} supported account members, found ${characterSource.length}`)
  }

  const memberLevelGroups = Object.fromEntries(unique(levelRows.map(groupOf)).sort().map((groupId) => {
    let cumulativeBoardPoints = 0
    const levels = levelRows
      .filter((row) => groupOf(row) === groupId)
      .map((row) => ({
        level: Number(row.data.level),
        experience: Number(row.data.exp ?? 0),
        boardPointsEarned: Number(row.data.skillTreePointQuantity ?? 0)
      }))
      .sort((left, right) => left.level - right.level)
      .map((level) => {
        cumulativeBoardPoints += level.boardPointsEarned
        return { ...level, cumulativeBoardPoints }
      })
    if (levels.some((level, index) => level.level !== index + 1)) {
      throw new Error(`Member level group ${groupId} is not contiguous from Level 1`)
    }
    return [groupId, levels]
  }))
  const playerLevels = playerLevelRows
    .map((row) => ({ level: Number(row.data.level), experience: Number(row.data.exp ?? 0) }))
    .sort((left, right) => left.level - right.level)
  if (playerLevels.some((level, index) => level.level !== index + 1)) {
    throw new Error('Player levels are not contiguous from Level 1')
  }
  const storyChapters = mainStoryChapterRows
    .map((row) => ({ id: idOf(row), chapter: Number(row.data.order) }))
    .sort((left, right) => left.chapter - right.chapter)
    .map((chapter) => {
      const episodes = mainStoryRows
        .filter((row) => String(row.data.mainStoryChapterId ?? row.main_story_chapter_id) === chapter.id)
        .map((row) => Number(row.data.number ?? row.number))
        .sort((left, right) => left - right)
      if (episodes.some((episode, index) => episode !== index + 1)) {
        throw new Error(`Main Story Chapter ${chapter.chapter} episodes are not contiguous from Episode 1`)
      }
      return { ...chapter, maximumEpisode: episodes.at(-1) ?? 0 }
    })
  const memoriesAvailable = posterRows.length
  const memoryCollectEffects = posterCollectEffectRows
    .map((row) => ({
      memories: Number(row.data.threshold ?? row.number),
      allParameterUpPermil: Number(row.data.liveDeckAllParameterUpPermilUp ?? 0)
    }))
    .sort((left, right) => left.memories - right.memories)
  if (memoryCollectEffects.length < memoriesAvailable || memoryCollectEffects.some((effect, index) => effect.memories !== index + 1)) {
    throw new Error('Memory collection effects must be contiguous from one Memory')
  }
  if (settingRows.length !== 1) throw new Error(`Expected one Setting row, found ${settingRows.length}`)
  const hologoldCostPerRemovedNode = Number(settingRows[0].data.skillTreeResetConsumptionGoldQuantity)
  if (hologoldCostPerRemovedNode !== 1_000) {
    throw new Error('Skill Tree reset Hologold cost changed; review reset/refund semantics before importing')
  }
  const liveDeckEvaluationCoefficientPermilMultiply = Number(settingRows[0].data.liveDeckEvaluationCoefficientPermilMultiply)
  if (liveDeckEvaluationCoefficientPermilMultiply !== 2_300) {
    throw new Error('Live deck-evaluation coefficient changed; review static Unit Score semantics before importing')
  }
  const boardReset = {
    hologoldCostPerRemovedNode,
    removedNodeScope: 'selected-and-disconnected-dependents' as const,
    boardPointRefund: 'full-node-cost' as const,
    materialRefund: 'full-node-cost' as const
  }
  const conditions = new Map<string, JsonRecord[]>()
  for (const row of conditionRows) {
    const groupId = groupOf(row)
    conditions.set(groupId, [...conditions.get(groupId) ?? [], row.data])
  }
  const language = new Map(
    [...generatedEffectLanguageRows, ...effectLanguageRows, ...generatedConnectEffectLanguageRows, ...costumeLanguageRows, ...groupingLanguageRows, ...productionLanguageRows]
      .map((row) => [idOf(row), String(row.data.text ?? '')] as const)
  )
  const effects = new Map(effectRows.map((row) => [idOf(row), row.data]))
  const effectValueLimits = Object.fromEntries(effectValueLimitRows.map((row) => {
    const type = String(row.data.skillTreeEffectType ?? '')
    const limit = Number(row.data.limit)
    if (!type || !Number.isInteger(limit) || limit <= 0) throw new Error(`Invalid Skill Tree effect value limit ${idOf(row)}`)
    return [type, limit]
  }))
  if (Object.keys(effectValueLimits).length !== effectValueLimitRows.length) throw new Error('Duplicate Skill Tree effect value limits')
  const targets = new Map(targetRows.map((row) => [idOf(row), row.data]))
  const passiveTriggers = new Map(passiveTriggerRows.map((row) => [groupOf(row), row.data]))
  if (passiveTriggers.size !== passiveTriggerRows.length) throw new Error('A Board passive trigger group contains multiple conditions')
  const supportedCharacterIds = new Set(characterSource.map((data) => String(data.id)))
  const productions = characterProductionRows
    .map((row) => row.data)
    .map((data) => ({
      id: String(data.id),
      name: language.get(String(data.nameLangId)) || String(data.id),
      order: Number(data.order ?? 0)
    }))
    .sort((left, right) => left.order - right.order)
  const groups = characterGroupingRows
    .map((row) => row.data)
    .filter((data) => data.isRegular === true && Array.isArray(data.characterIds) && data.characterIds.some((id) => supportedCharacterIds.has(String(id))))
    .map((data) => ({
      id: String(data.id),
      name: language.get(String(data.nameLangId)) || String(data.id),
      order: Number(data.order ?? 0),
      characterIds: (data.characterIds as unknown[]).map(String).filter((id) => supportedCharacterIds.has(id))
    }))
    .sort((left, right) => left.order - right.order)

  const nodeGroups = Object.fromEntries(unique(nodeRows.map(groupOf)).sort().map((groupId) => {
    const variants = nodeRows
      .filter((row) => groupOf(row) === groupId)
      .sort((left, right) => Number(left.number ?? left.data.number) - Number(right.number ?? right.data.number))
      .map((row) => {
        const data = row.data
        const type = nodeTypes[String(data.type) as keyof typeof nodeTypes]
        if (!type) throw new Error(`Unknown Board node type ${String(data.type)}`)
        const effectId = data.skillTreeEffectId ? String(data.skillTreeEffectId) : null
        const effect = effectId ? effects.get(effectId) : undefined
        if (effectId && !effect) throw new Error(`Board node ${groupId} references missing effect ${effectId}`)
        const targetId = effect?.skillTreeEffectTargetId ? String(effect.skillTreeEffectTargetId) : null
        const target = targetId ? targets.get(targetId) : undefined
        if (targetId && !target) throw new Error(`Effect ${effectId} references missing target ${targetId}`)
        const passiveTriggerGroupId = effect?.skillTreeEffectPassiveTriggerGroupId
          ? String(effect.skillTreeEffectPassiveTriggerGroupId)
          : null
        const passiveTrigger = passiveTriggerGroupId ? passiveTriggers.get(passiveTriggerGroupId) : undefined
        if (passiveTriggerGroupId && !passiveTrigger) throw new Error(`Effect ${effectId} references missing passive trigger ${passiveTriggerGroupId}`)
        const value = effect ? Number(effect.value ?? 0) : 0
        const descriptionTemplate = effect ? language.get(String(effect.descriptionLangId)) ?? '' : ''
        const costs = Array.isArray(data.consumptions)
          ? (data.consumptions as JsonRecord[]).map((cost) => {
              if (!String(cost.resourceType ?? '').endsWith('_ITEM')) {
                throw new Error(`Board node ${groupId} has a non-item material cost`)
              }
              const sourceId = String(cost.resourceId)
              const resource = resourceKeys[sourceId as keyof typeof resourceKeys]
              if (!resource) throw new Error(`Unmapped Board material ${sourceId}`)
              const quantity = Number(cost.quantity)
              if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error(`Invalid Board material quantity on ${groupId}`)
              return { resource, quantity }
            })
          : []
        const boardPointCost = Number(data.consumptionSkillTreePointQuantity ?? 0)
        if (!Number.isSafeInteger(boardPointCost) || boardPointCost < 0) throw new Error(`Invalid Board Pt cost on ${groupId}`)
        return {
          id: `${groupId}:${String(row.number ?? data.number)}`,
          number: Number(row.number ?? data.number),
          characterIds: Array.isArray(data.characterIds) ? data.characterIds.map(String) : [],
          type,
          grade: Number(data.grade ?? 0),
          effectId,
          effect: effect ? {
            type: String(effect.effectType),
            value,
            miniGameTypes: Array.isArray(effect.miniGameTypes) ? effect.miniGameTypes.map(String) : [],
            target: !target ? null : {
              kind: String(target.type).endsWith('_ALL')
                ? 'all'
                : String(target.type).endsWith('_SKILL_TREE_CHARACTER')
                  ? 'self'
                  : String(target.type).endsWith('_CHARACTER_GROUPING')
                    ? 'group'
                    : String(target.type).endsWith('_ATTRIBUTE')
                      ? 'attribute'
                    : String(target.type).endsWith('_CHARACTER')
                      ? 'character'
                      : 'unknown',
              characterId: target.characterId ? String(target.characterId) : null,
              groupId: target.characterGroupingId ? String(target.characterGroupingId) : null,
              attribute: cardAttribute(target.cardAttributeType)
            },
            characterTriggerType: String(effect.characterTriggerType ?? ''),
            passiveCondition: !passiveTrigger ? null : {
              kind: String(passiveTrigger.type).endsWith('_MUSIC_CHARACTER_GROUPING')
                ? 'song-group'
                : String(passiveTrigger.type).endsWith('_MUSIC_SKILL_TREE_CHARACTER_AND_MUSIC_SINGER_TYPE')
                  ? 'owner-singer-type'
                  : String(passiveTrigger.type).endsWith('_MUSIC_SKILL_TREE_CHARACTER')
                    ? 'owner-song'
                    : String(passiveTrigger.type).endsWith('_MUSIC_CHARACTER')
                      ? 'song-character'
                      : 'unknown',
              characterIds: Array.isArray(passiveTrigger.characterIds) ? passiveTrigger.characterIds.map(String) : [],
              groupId: passiveTrigger.characterGroupingId ? String(passiveTrigger.characterGroupingId) : null,
              singerType: passiveTrigger.musicSingerType
                ? String(passiveTrigger.musicSingerType).replace('MusicSingerType_MUSIC_SINGER_TYPE_', '').toLowerCase()
                : null
            },
            liveActiveSkillId: effect.liveActiveSkillId ? String(effect.liveActiveSkillId) : null
          } : null,
          description: descriptionTemplate
            .replaceAll('[value/10]', String(value / 10))
            .replaceAll('[value]', String(value))
            .replaceAll('[character]', 'this holomem'),
          viewPlayerLevel: conditionLevel(data.viewConditionGroupId, conditions),
          unlockPlayerLevel: conditionLevel(data.unlockConditionGroupId, conditions),
          boardPointCost,
          costs
        }
      })
    return [groupId, { id: groupId, variants }]
  }))
  const allNodeVariants = Object.values(nodeGroups).flatMap((group) => group.variants)
  for (const variant of allNodeVariants) {
    if (new Set(variant.costs.map((cost) => cost.resource)).size !== variant.costs.length) {
      throw new Error(`Board node ${variant.id} repeats a material resource`)
    }
    if (variant.type === 'connect') {
      if (variant.costs.length !== 0) throw new Error(`Connect node ${variant.id} unexpectedly consumes materials`)
    }
    // Grade selects presentation, not the number of ingredients. The verified
    // grade-3 R-064 consumes Star Cubes and Hexa (two entries). Each cost above
    // is independently mapped and range-checked from the game's master data.
  }

  const templates = unique(positionRows.map(groupOf)).sort().map((templateId) => ({
    id: templateId,
    nodes: positionRows
      .filter((row) => groupOf(row) === templateId)
      .map((row) => ({
        nodeGroupId: String(row.data.skillTreeNodeGroupId),
        x: Number(row.data.positionX ?? 0),
        y: Number(row.data.positionY ?? 0)
      }))
      .sort((left, right) => left.y - right.y || left.x - right.x)
  }))
  if (templates.some(template => !template.nodes.length)) throw new Error('Board templates must contain physical nodes')

  const generationOrder = new Map(groups.map((group) => [group.id, group.order]))

  const characters = characterSource.map((data) => ({
    id: String(data.id),
    name: String(data.nameEng),
    shortName: String(data.shortNameEng ?? data.nameEng),
    assetId: String(data.assetId),
    productionId: String(data.characterProductionId),
    rosterOrder: Number(data.order ?? 0),
    levelGroupId: String(data.characterLevelGroupId),
    maximumLevel: memberLevelGroups[String(data.characterLevelGroupId)]?.at(-1)?.level ?? 0,
    boardTemplateId: String(data.skillTreeNodePositionGroupId),
    boardPointId: String(data.skillTreePointId),
    groupIds: Array.isArray(data.regularCharacterGroupingIds)
      ? data.regularCharacterGroupingIds
        .map(String)
        .sort((left, right) => (generationOrder.get(left) ?? Number.MAX_SAFE_INTEGER) - (generationOrder.get(right) ?? Number.MAX_SAFE_INTEGER))
      : [],
    defaultCostumeId: String(data.defaultCostumeId)
  })).sort((left, right) => left.name.localeCompare(right.name))

  for (const character of characters) {
    const template = templates.find((entry) => entry.id === character.boardTemplateId)
    if (!template) throw new Error(`${character.name} references missing Board template ${character.boardTemplateId}`)
    for (const node of template.nodes) {
      const group = nodeGroups[node.nodeGroupId as keyof typeof nodeGroups]
      if (!group) throw new Error(`Template ${template.id} references missing node group ${node.nodeGroupId}`)
      const specific = group.variants.filter((variant: { characterIds: string[] }) => variant.characterIds.includes(character.id))
      const generic = group.variants.filter((variant: { characterIds: string[] }) => variant.characterIds.length === 0)
      if (specific.length > 1 || (specific.length === 0 && generic.length !== 1)) {
        throw new Error(`Node ${node.nodeGroupId} does not resolve uniquely for ${character.name}`)
      }
    }
  }

  const catalogCharacterIds = new Set(characters.map((character) => character.id))
  // An equipped Connect can belong to a card whose art is absent from the offline collection.
  const catalogCardRows = cardRows.filter(row => catalogCharacterIds.has(String(row.data.characterId)))
  const catalogCardIds = new Set(catalogCardRows.map(idOf))
  for (const card of progression.cards) if (!catalogCardIds.has(card.id)) throw new Error(`Missing catalog card ${card.id} in Card.json`)
  const sourceCardIdByCostumeId = new Map<string, string>()
  for (const row of catalogCardRows) {
    if (row.data.rewardCostumeId) sourceCardIdByCostumeId.set(String(row.data.rewardCostumeId), idOf(row))
    if (String(row.data.rarity).endsWith('_3')) {
      const character = characters.find((entry) => entry.id === String(row.data.characterId))
      if (character) sourceCardIdByCostumeId.set(character.defaultCostumeId, idOf(row))
    }
  }
  const costumes = costumeRows
    .map((row) => row.data)
    .filter((data) => catalogCharacterIds.has(String(data.characterId)))
    .map((data) => ({
      id: String(data.id),
      characterId: String(data.characterId),
      name: language.get(String(data.nameLangId)) || String(data.id),
      assetId: String(data.assetId),
      leaderSkillId: data.liveLeaderSkillId ? String(data.liveLeaderSkillId) : null,
      rarity: Number(String(data.rarityType).match(/_(\d)$/)?.[1] ?? 0),
      isDefault: characters.some((character) => character.defaultCostumeId === data.id),
      sourceCardId: sourceCardIdByCostumeId.get(String(data.id)) ?? null
    }))
    .sort((left, right) => left.characterId.localeCompare(right.characterId) || left.name.localeCompare(right.name))

  const cardParameterProfiles = Object.fromEntries(catalogCardRows.map((row) => [idOf(row), {
    cardId: idOf(row),
    characterId: String(row.data.characterId),
    attribute: cardAttribute(row.data.attributeType),
    levelGroupId: String(row.data.cardLevelGroupId),
    potentialGroupId: String(row.data.cardPotentialGroupId),
    parameterPermil: {
      performance: Number(row.data.performancePermilMultiply),
      technique: Number(row.data.techniquePermilMultiply),
      sense: Number(row.data.sensePermilMultiply)
    }
  }]))
  const referencedCardLevelGroups = unique(Object.values(cardParameterProfiles).map((profile) => profile.levelGroupId)).sort()
  const cardLevelBases = Object.fromEntries(referencedCardLevelGroups.map((groupId) => {
    const levels = cardLevelRows
      .filter((row) => groupOf(row) === groupId)
      .map((row) => ({ level: Number(row.data.level), parameterBaseValue: Number(row.data.parameterBaseValue) }))
      .sort((left, right) => left.level - right.level)
    if (!levels.length || levels.some((level, index) => level.level !== index + 1 || !Number.isInteger(level.parameterBaseValue) || level.parameterBaseValue <= 0)) {
      throw new Error(`Card parameter Level group ${groupId} is not a complete positive sequence`)
    }
    return [groupId, levels]
  }))
  const referencedPotentialGroups = unique(Object.values(cardParameterProfiles).map((profile) => profile.potentialGroupId)).sort()
  const connectLevel2BloomByGroup = Object.fromEntries(referencedPotentialGroups.map(groupId => {
    const upgrades = cardPotentialRows.filter(row => groupOf(row) === groupId && String(row.data.effectType).endsWith('SKILL_TREE_CONNECT_EFFECT_LEVEL_UP'))
    if (upgrades.length > 1 || upgrades.some(row => Number(row.data.value) !== 2)) throw new Error(`Unsupported Connect upgrades in ${groupId}`)
    return [groupId, upgrades.length ? Number(upgrades[0].data.upgradeCount) : null]
  }))
  const cardPotentialParameterBonuses = Object.fromEntries(referencedPotentialGroups.map((groupId) => [
    groupId,
    cardPotentialRows
      .filter((row) => groupOf(row) === groupId && String(row.data.effectType).endsWith('ALL_PARAMETER_UP_PERMIL_UP'))
      .map((row) => ({ bloomStage: Number(row.data.upgradeCount), permil: Number(row.data.value) }))
      .sort((left, right) => left.bloomStage - right.bloomStage)
  ]))
  for (const profile of Object.values(cardParameterProfiles)) {
    if (!catalogCharacterIds.has(profile.characterId) || !profile.attribute) {
      throw new Error(`Card ${profile.cardId} has invalid character or attribute data`)
    }
    if (Object.values(profile.parameterPermil).some((value) => !Number.isInteger(value) || value < 0) || Object.values(profile.parameterPermil).reduce((sum, value) => sum + value, 0) !== 1000) {
      throw new Error(`Card ${profile.cardId} has invalid parameter ratios`)
    }
    if (!cardLevelBases[profile.levelGroupId]) throw new Error(`Card ${profile.cardId} references a missing parameter Level group`)
    if (!cardPotentialParameterBonuses[profile.potentialGroupId]) throw new Error(`Card ${profile.cardId} references a missing potential group`)
  }
  const cardConnectEffectIds = Object.fromEntries(catalogCardRows.flatMap((row) => {
    const effectId = row.data.skillTreeConnectEffectId
    return effectId ? [[idOf(row), String(effectId)]] : []
  }))
  const connectEffects = Object.fromEntries(unique(connectRows.map(idOf)).sort().map((effectId) => {
    const matching = connectRows.filter((row) => idOf(row) === effectId)
    for (const { data } of matching) {
      if (data.connectEffectType !== 'SkillTreeConnectEffectType_SKILL_TREE_CONNECT_EFFECT_TYPE_SKILL_TREE_EFFECT_UP') {
        throw new Error(`Unsupported Board Connect effect type ${data.connectEffectType} in ${effectId}`)
      }
    }
    const levels = matching
      .map((row) => ({
        level: Number(row.data.level),
        effectPermilUp: Number(row.data.effectPermilUp ?? 0),
        description: plainText(language.get(String(row.data.descriptionLangId)))
      }))
      .sort((left, right) => left.level - right.level)
    if (levels.length !== 2 || levels.some((level, index) => level.level !== index + 1 || level.effectPermilUp <= 0 || !level.description)) {
      throw new Error(`Connect effect ${effectId} must have reviewed Levels 1 and 2`)
    }
    const extentIds = unique(connectRows.filter((row) => idOf(row) === effectId).map((row) => String(row.data.skillTreeConnectEffectExtentGroupId)))
    if (extentIds.length !== 1) throw new Error(`Connect effect ${effectId} has inconsistent extent groups`)
    return [effectId, { id: effectId, extentGroupId: extentIds[0], levels }]
  }))
  for (const [cardId, effectId] of Object.entries(cardConnectEffectIds)) {
    if (!connectEffects[effectId]) throw new Error(`Card ${cardId} references missing Connect effect ${effectId}`)
  }
  const connectExtents = Object.fromEntries(unique(connectExtentRows.map(groupOf)).sort().map((groupId) => [
    groupId,
    connectExtentRows
      .filter((row) => groupOf(row) === groupId)
      .map((row) => ({ x: Number(row.data.positionX ?? 0), y: Number(row.data.positionY ?? 0) }))
      .sort((left, right) => left.y - right.y || left.x - right.x)
  ]))
  for (const effect of Object.values(connectEffects)) {
    if (!connectExtents[effect.extentGroupId]?.length) throw new Error(`Connect effect ${effect.id} references an empty extent`)
  }

  const output = {
    schemaVersion: 10,
    metadata: {
      generatedAt: new Date().toISOString(),
      catalogVersion: progression.metadata.catalogVersion,
      sourceRepository: 'https://github.com/HolodoriDB/holodori-db-eng-diff',
      sourceCommit: progression.metadata.sourceCommit,
      masterDataVersion: (await readFile(resolve(root, 'version.txt'), 'utf8')).trim(),
      coverage: {
        characters: characters.length,
        productions: productions.length,
        groups: groups.length,
        memberLevelGroups: Object.keys(memberLevelGroups).length,
        memberLevels: Object.values(memberLevelGroups).reduce((sum, levels) => sum + levels.length, 0),
        playerLevels: playerLevels.length,
        storyChapters: storyChapters.length,
        memoriesAvailable,
        memoryCollectEffects: memoryCollectEffects.length,
        templates: templates.length,
        physicalNodesPerTemplate: Math.max(...templates.map(template => template.nodes.length)),
        nodeGroups: Object.keys(nodeGroups).length,
        nodeVariants: Object.values(nodeGroups).reduce((sum, group) => sum + group.variants.length, 0),
        nodeVariantsWithMaterialCosts: allNodeVariants.filter((variant) => variant.costs.length > 0).length,
        nodeCostEntries: allNodeVariants.reduce((sum, variant) => sum + variant.costs.length, 0),
        effects: effects.size,
        effectValueLimits: Object.keys(effectValueLimits).length,
        targets: targets.size,
        passiveTriggers: passiveTriggerRows.length,
        connectEffects: Object.keys(connectEffects).length,
        connectEffectLevels: connectRows.length,
        connectExtentEntries: connectExtentRows.length,
        connectableCards: Object.keys(cardConnectEffectIds).length,
        cardParameterProfiles: Object.keys(cardParameterProfiles).length,
        cardLevelGroups: Object.keys(cardLevelBases).length,
        costumes: costumes.length,
        settings: settingRows.length
      }
    },
    characters,
    productions,
    groups,
    memberLevelGroups,
    playerLevels,
    storyChapters,
    memoriesAvailable,
    memoryCollectEffects,
    liveDeckEvaluationCoefficientPermilMultiply,
    boardReset,
    templates,
    nodeGroups,
    effects: Object.fromEntries(effectRows.map((row) => [idOf(row), row.data])),
    effectValueLimits,
    targets: Object.fromEntries(targetRows.map((row) => [idOf(row), row.data])),
    passiveTriggers: passiveTriggerRows.map((row) => ({ groupId: groupOf(row), number: Number(row.number ?? row.data.number), ...row.data })),
    cardParameterProfiles,
    cardLevelBases,
    cardPotentialParameterBonuses,
    connectLevel2BloomByGroup,
    cardConnectEffectIds,
    connectEffects,
    connectExtents,
    costumes
  }

  return output
}
