import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseHolodoriSus,chartTickToMicroseconds} from './chart-source';
import {previewChartGeometry,previewHitProfile,previewLanes} from './preview-hit-profile';
import {projectAccount} from './project-account';
import {buildScoringData,sourceTables} from './project-scoring';
import {eventTables,projectEvents} from './project-events';
import {projectChallengeStages} from './project-challenge-stages.mjs';
import {validateChallengeStages} from '../../source/captured-holodori/challenge-stages';
import {validateGameOptimizerEvents} from '../../source/captured-holodori/game-optimizer-event-types';
import {LIVE_SCORE_CLIENT} from '../../source/hololive/vendor/shared/live-score';
import {REVIEWED_CHART_PACK,loadVerifiedOptimizerChartPack,optimizerChartPackIndexDigestSource} from '../../source/hololive/vendor/shared/optimizer-chart-pack';
import {chartDenominatorSchema,loadVerifiedChartDenominators} from '../../source/hololive/vendor/shared/chart-denominators';
import baseline from '../../source/hololive/scoring-reviewed/optimizer-charts.json';

const repo='https://github.com/HolodoriDB/holodori-db-eng-diff';
const digest=(data:string|Uint8Array,algorithm='sha256')=>createHash(algorithm).update(data).digest('hex');
const rules={
  liveDeckEvaluationCoefficientPermilMultiply:2300,liveDeckPowerCoefficientPermilMultiply:1000,
  liveMaxLife:1000,liveLongNoteCountForContinuation:8,liveLongNoteEndAcceptableWindowMilliseconds:100,
  liveLongRelayAcceptableWindowMilliseconds:43,liveDamageNoteInvincibilityTimeMilliseconds:100,
  musicHighestScoreRatingAggregationMusicCount:3,
};

// Ambiguous entries are unusable. Let the other difficulties keep their
// independent evidence rather than choosing whichever duplicate came last.
function uniqueRows<T>(rows:T[],keyOf:(row:T)=>string) {
  const result=new Map<string,T|null>();
  for(const row of rows){
    const key=keyOf(row);
    result.set(key,result.has(key)?null:row);
  }
  return result;
}

export function officialChartBytes(plain:Buffer,name:string) {
  const filename=Buffer.from(name);
  const mask=Buffer.alloc(filename.length*2);
  for(const [i,byte] of filename.entries()){
    mask[i*2]=byte;
    mask[mask.length-1-i*2]=~byte;
  }
  let rolling=0x7c;
  for(const byte of mask)rolling=(((rolling&1)<<7)|(rolling>>1))^byte;
  const magic=Buffer.from('QUAVMAGIC');
  const result=Buffer.concat([magic,plain]);
  for(let i=0;i<Math.min(256,plain.length);i++)result[magic.length+i]^=mask[i%mask.length]^rolling;
  return result;
}

export async function buildRelease(database:string,assets:string,assetCatalog:string,commit:string,revision:number) {
  const files=[...sourceTables,'Setting','LiveNote','MusicDifficulty','MusicDifficultyChart','LiveTower','LiveTowerStage',...eventTables];
  const source=Object.fromEntries(await Promise.all(files.map(async name=>{
    const raw=(await readFile(join(database,name+'.json'),'utf8')).replaceAll('\r\n','\n');
    const rows=JSON.parse(raw);
    if(!Array.isArray(rows)||rows.some(row=>!row?.data))throw Error('Invalid public table '+name);
    return [name,{sha:digest(raw),rows:rows.map(row=>row.data)}];
  })));
  const setting=source.Setting.rows[0];
  for(const [name,value] of Object.entries(rules)){
    if(Number(setting?.[name])!==value)throw Error('Scoring rule changed: '+name);
  }
  const noteText=(await readFile(join(database,'LiveNote.json'),'utf8')).replaceAll('\r\n','\n');
  if(![digest(noteText),digest(noteText.replaceAll('\n','\r\n'))].includes(LIVE_SCORE_CLIENT.liveNoteSha256))
    throw Error('The note rules changed and require review.');
  if(JSON.stringify(source.LiveCombo.rows.map(row=>[row.comboCountFrom??0,row.scoreUpPermil??0]).sort((a,b)=>a[0]-b[0]))!==
    JSON.stringify(Array.from({length:11},(_,index)=>[100*index,10*index])))
    throw Error('The combo rules changed and require review.');
  const tables=Object.fromEntries(sourceTables.map(name=>[name,source[name].rows]));
  const metadata={sourceRepository:repo,sourceCommit:commit,catalogVersion:commit.slice(0,12),
    sourceTableSha256:Object.fromEntries(files.map(name=>[name,source[name].sha])),chartIndexSha256:'',chartBlobSha256:''};
  const characterNames=new Map(tables.Character.map(row=>[row.id,String(row.nameEng)]));
  const account=await projectAccount(database,{metadata,cards:tables.Card.map(row=>({
    id:String(row.id),memberName:characterNames.get(row.characterId)??'',
  }))});
  const catalog=JSON.parse(await readFile(assetCatalog,'utf8'));
  const catalogEntries=uniqueRows(catalog.resources,(row:{name:string,md5:string,size:number})=>row.name);
  const songs=new Map(tables.Music.map(row=>[row.id,row]));
  const difficultyName=(row:Record<string,unknown>)=>String(row.difficultyType).split('_').at(-1)!.toLowerCase();
  const byChart=(row:Record<string,unknown>)=>String(row.musicId)+'_'+difficultyName(row);
  const chartKeys=uniqueRows(source.MusicDifficultyChart.rows,byChart);
  const difficulties=uniqueRows(source.MusicDifficulty.rows,byChart);
  const index=structuredClone(baseline);
  const perfect=source.LiveNote.rows.filter(row=>
    row.judgementType==='LiveNoteJudgementType_LIVE_NOTE_JUDGEMENT_TYPE_PERFECT');
  for(const [,kind,mobile,pc] of index.noteTypes){
    const type='LiveNoteType_LIVE_NOTE_TYPE_'+kind.replace(/([A-Z])/g,'_$1').toUpperCase();
    const rows=perfect.filter(row=>row.noteType===type);
    if(rows.length!==1||rows[0].scoreCoefficientPermilMultiply!==mobile||rows[0].pcScoreCoefficientPermilMultiply!==pc)
      throw Error('PERFECT note coefficients changed: '+kind);
  }
  index.charts=[];
  index.musicIds=[];
  const chunks:Buffer[]=[];
  const denominators={};
  const previewHits={};
  const previewGeometry={};
  const receipts=[];
  const failures:{key:string,reason:string}[]=[];
  let offset=0;
  const kinds=['easy','normal','hard','expert'];

  // Nothing in the shared index, event offsets or sidecars may change until
  // the whole chart, including preview data and scoring evidence, is valid.
  async function projectChart(row:Record<string,unknown>,key:string){
    const id=String(row.musicId),kind=difficultyName(row);
    const name='chart_'+key+'.sus';
    const official=chartKeys.get(key);
    const asset=catalogEntries.get(name);
    const song=songs.get(id);
    if(!/^m\d{4}$/.test(id)||row.chartAssetId!=='chart_'+key||!kinds.includes(kind)||!official||
      official.difficultyType!==row.difficultyType||!song||!asset)
      throw Error('Chart catalogs disagree');
    const raw=await readFile(join(assets,name));
    const encrypted=officialChartBytes(raw,name);
    if(digest(encrypted,'md5')!==asset.md5||encrypted.length!==asset.size||
      (official.chartHash&&official.chartHash!==asset.md5))throw Error('Official chart digest mismatch');
    const chart=parseHolodoriSus(raw.toString('utf8'));
    const counts=chart.headerCounts;
    const difficulty=Number(row.difficultyLevel);
    if(chart.musicId!==id||!Number.isInteger(difficulty)||difficulty<1||difficulty>30||!chart.events.length||!Number.isSafeInteger(counts.ghost)||
      counts.fullCombo!==Number(official.fullComboNoteCount)||
      (official.normalNoteCount!=null&&counts.normal!==Number(official.normalNoteCount)))
      throw Error('Master chart data disagrees');
    if(chart.clientNormalization.issues.length)throw Error(chart.clientNormalization.issues.join(', '));
    const time=tick=>chartTickToMicroseconds(tick,chart.bpmChanges,chart.waveOffsetSeconds);
    const special=chart.specialSkillTicks.map(tick=>tick===null?null:time(tick));
    const eventBlob=Buffer.alloc(chart.events.length*5);
    let previous=0, perfect=0;
    chart.events.forEach((event,i)=>{
      const next=time(event.tick);
      if(!Number.isSafeInteger(next)||next<previous)throw Error('Invalid event timing');
      eventBlob.writeUInt32LE(next-previous,i*5);
      eventBlob[i*5+4]=event.noteType;
      previous=next;
      perfect+=index.noteTypes[event.noteType-1][2];
    });
    const duration=Math.max(Math.round(Number(song.playingSeconds)*1e6),previous);
    if(!Number.isSafeInteger(duration)||duration<1||duration>0xffffffff||
      special.some(t=>t!==null&&(!Number.isSafeInteger(t)||t<0||t>duration)))throw Error('Invalid chart duration or Special timing');
    const packed=[kinds.indexOf(kind),difficulty,asset.md5,duration,counts.fullCombo,
      counts.normal,counts.flick,counts.longStart,counts.longRelay,counts.longContinuation,counts.longEnd,
      counts.longFlickEnd,counts.ghost,special,offset,chart.events.length];
    const hits=[...previewHitProfile(chart,asset.md5),previewLanes(chart)];
    const geometry=previewChartGeometry(chart);
    const rawSha256=digest(raw);
    const receipt=[name,asset.md5,encrypted.length,rawSha256];
    const chartScoreCoefficientPermyriad=official.scoreCoefficientPermyriadMultiply;
    if(typeof chartScoreCoefficientPermyriad!=='number'||!Number.isSafeInteger(chartScoreCoefficientPermyriad)||chartScoreCoefficientPermyriad<0)
      throw Error('Missing or invalid chart score coefficient');
    const evidence=chartDenominatorSchema.parse({officialChartHash:asset.md5,rawSourceSha256:rawSha256,difficultyLevel:difficulty,
      chartScoreCoefficientPermyriad,
      scoringEvents:chart.events.length,scoringEventPerfectSumPermil:perfect,
      inactiveHoldRelayCount:chart.clientNormalization.inactiveHoldRelayCount,inactiveHoldRelayWeightPermil:100,
      mergedControlMarkerCount:chart.clientNormalization.mergedControlMarkerCount,
      completePerfectSumPermil:perfect+chart.clientNormalization.inactiveHoldRelayCount*100});
    return {id,packed,eventBlob,hits,geometry,receipt,evidence};
  }
  for(const [key,row] of difficulties){
    let projected;
    try{
      if(!row)throw Error('Duplicate chart difficulty');
      projected=await projectChart(row,key);
    }catch(error){
      // Retry chart-specific gaps. Keep system failures and the whole-pack
      // provenance and coverage checks fatal to the release.
      const code=(error as NodeJS.ErrnoException).code;
      if(code&&code!=='ENOENT'&&code!=='ERR_OUT_OF_RANGE')throw error;
      const reason=code==='ENOENT'?'Missing chart file':String((error as Error).message).replace(/\s+/g,' ').slice(0,180);
      failures.push({key,reason});
      continue;
    }
    const {id,packed,eventBlob,hits,geometry,receipt,evidence}=projected;
    let musicIndex=index.musicIds.indexOf(id);
    if(musicIndex<0)musicIndex=index.musicIds.push(id)-1;
    index.charts.push([musicIndex,...packed]);
    chunks.push(eventBlob);
    previewHits[key]=hits;
    if(geometry)previewGeometry[key]=geometry;
    offset+=evidence.scoringEvents;
    receipts.push(receipt);
    denominators[key]=evidence;
  }
  if(!index.charts.length)throw Error('No verified charts available for publication');
  const header=Buffer.alloc(16);
  header.write('HDOCHRT3');header.writeUInt32LE(offset,8);header.writeUInt32LE(index.charts.length,12);
  const blob=Buffer.concat([header,...chunks]);
  metadata.chartIndexSha256=digest(optimizerChartPackIndexDigestSource(index));
  metadata.chartBlobSha256=digest(blob);
  const receipt=digest(JSON.stringify([catalog.revisionId,commit,receipts]));
  Object.assign(index.metadata,{generatedAt:new Date().toISOString(),catalogVersion:metadata.catalogVersion,
    coverage:{songs:index.musicIds.length,charts:index.charts.length,scoringEvents:offset,
      officialNormalEvents:index.charts.reduce((sum,row)=>sum+row[6],0),
      ghostEventsExcluded:index.charts.reduce((sum,row)=>sum+row[13],0),
      missingSpecialSlots:index.charts.reduce((sum,row)=>sum+row[14].filter(value=>value===null).length,0),
      minimumDifficultyLevel:Math.min(...index.charts.map(row=>row[2])),
      maximumDifficultyLevel:Math.max(...index.charts.map(row=>row[2]))},
    integrity:{algorithm:'SHA-256',indexSha256:metadata.chartIndexSha256,eventBlobSha256:metadata.chartBlobSha256,eventBlobBytes:blob.length}});
  index.metadata.sources.holodoriDb.commit=commit;
  Object.assign(index.metadata.sources.officialAssetCatalog,{revision:catalog.revisionId,acquisitionReceiptSha256:receipt,
    digestVerification:'official asset catalog MD5 and independent master chart counts'});
  const denominatorManifest={schemaVersion:1,modelVersion:'android-1.1.0-complete-note-set-v1',
    identity:{platform:'mobile',clientNativeSha256:LIVE_SCORE_CLIENT.nativeSha256,sourceCommit:commit,catalogVersion:metadata.catalogVersion,
      chartIndexSha256:metadata.chartIndexSha256,chartBlobSha256:metadata.chartBlobSha256,acquisitionReceiptSha256:receipt},charts:denominators};
  const pack=await loadVerifiedOptimizerChartPack(index,blob,metadata,{
    indexSha256:metadata.chartIndexSha256,eventBlobSha256:metadata.chartBlobSha256,receiptSha256:receipt,
    assetRevision:catalog.revisionId,downloaderCommit:REVIEWED_CHART_PACK.downloaderCommit,
  });
  await loadVerifiedChartDenominators(denominatorManifest,pack,true);
  const scoring=buildScoringData(tables,index.musicIds,account,metadata);
  const gameEvents=validateGameOptimizerEvents(projectEvents({...tables,
    ...Object.fromEntries(eventTables.map(name=>[name,source[name].rows])),
  }).filter(event=>event.songIds.every(id=>songs.has(id)&&index.musicIds.includes(id))),new Set(index.musicIds));
  const previewSongStarts=Object.fromEntries(index.musicIds.flatMap(id=>{
    const time=Number(songs.get(id)?.startTime);
    return Number.isSafeInteger(time)&&time>0&&time<=8.64e15?[[id,time]]:[];
  }));
  const optimizerSongRules=Object.fromEntries(index.musicIds.map(id=>{
    const song=songs.get(id)!;
    return [id,{rateTarget:song.isHighestScoreRatingTarget===true,
      autoGiven:song.releaseType==='MusicReleaseType_MUSIC_RELEASE_TYPE_PRESET'}];
  }));
  const challengeStages=validateChallengeStages(projectChallengeStages(source.LiveTower.rows,source.LiveTowerStage.rows));
  return {release:{schema:1,revision,client:LIVE_SCORE_CLIENT,account,scoring,index,
    events:blob.toString('base64'),denominators:denominatorManifest,previewHits,previewGeometry,previewSongStarts,optimizerSongRules,
    gameEventProjection:2,gameEvents,challengeStages},unsupported:failures.map(({key})=>key),failures};
}
