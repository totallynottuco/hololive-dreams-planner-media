// Unsigned, chart-only generation. The workflow checks out the public master
// tables separately, verifies the prior envelope and signs in a different job.
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';

const compact=error=>String(error?.message??error).replace(/https?:\/\/[^\s'"]+/g,'[URL]').replace(/\s+/g,' ').slice(-420);
const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const run=(tool,args,timeout=30000)=>execFileSync(tool,args,{timeout,windowsHide:true,stdio:'pipe',encoding:'utf8'}).trim();
const catalogRepo='HoloDreamverse/dreamverse-master-catalog-en';
const chartName=/^chart_m\d{4}_(?:easy|normal|hard|expert)\.sus$/;

// Resolve both metadata reads at one immutable revision. The chart file host
// never supplies the digest we use to approve its own content.
async function catalogSource(){
  const sha=run('git',['ls-remote','--exit-code','https://github.com/'+catalogRepo+'.git','refs/heads/main']).split('\t')[0];
  if(!/^[a-f0-9]{40}$/.test(sha))throw Error('Missing catalog commit.');
  const read=async path=>{
    for(let attempt=0;;attempt++){
      try{
        const response=await fetch('https://raw.githubusercontent.com/'+catalogRepo+'/'+sha+'/'+path,
          {signal:AbortSignal.timeout(45000),redirect:'error'});
        if(!response.ok)throw Error('Catalog HTTP '+response.status);
        return await response.json();
      }catch(error){
        if(attempt>=2)throw error;
        await delay(2000*(attempt+1));
      }
    }
  };
  const {region,catalogRevision:revisionId}=await read('versions/current.json');
  if(region!=='en'||!Number.isSafeInteger(revisionId)||revisionId<136)throw Error('Missing or stale English catalog.');
  console.log('English game catalog '+revisionId+' at '+sha);
  return {revisionId,async resources(){
    const catalog=await read('catalog/catalog_en_rev'+revisionId+'.redacted.json');
    if(catalog.format!=='octo-protobuf-json'||catalog.region!==region||catalog.revision!==revisionId||!Array.isArray(catalog.resources))
      throw Error('Invalid catalog identity.');
    const entries=new Map();
    for(const {name,md5,size} of catalog.resources){
      if(!chartName.test(name))continue;
      if(entries.has(name)||!/^[a-f0-9]{32}$/.test(md5)||!Number.isSafeInteger(size)||size<10||size>1_000_009)
        throw Error('Invalid or duplicate chart digest.');
      entries.set(name,{name,md5,size});
    }
    if(entries.size<1056)throw Error('Incomplete game chart catalog.');
    return [...entries.values()];
  }};
}

async function fetchCharts(names,entries,raw,workers,officialChartBytes){
  await fs.mkdir(raw,{recursive:true});
  let next=0,received=0;
  await Promise.all(Array.from({length:workers},async()=>{
    while(next<names.length){
      const name=names[next++];
      try{
        const response=await fetch('https://cdn.holodori.dev/assets/resources/'+name+'/'+name,
          {signal:AbortSignal.timeout(15000),redirect:'error'});
        if(!response.ok)throw Error('HTTP '+response.status);
        const entry=entries.get(name);
        const size=response.headers.get('content-length');
        if(size&&!response.headers.has('content-encoding')&&Number(size)!==entry.size-9)throw Error('Unexpected chart size');
        const bytes=Buffer.from(await response.arrayBuffer());
        if(bytes.length!==entry.size-9||createHash('md5').update(officialChartBytes(bytes,name)).digest('hex')!==entry.md5)
          throw Error('Game digest mismatch');
        await fs.writeFile(join(raw,name),bytes);
        received++;
      }catch(error){
        if(next<=workers)console.warn('Mirror unavailable for '+name+'. '+compact(error));
        if(next>=32&&!received)throw Error('No valid chart responses. Keeping the last signed snapshot.');
      }
    }
  }));
  console.log('Verified '+received+' of '+names.length+' mirrored charts against game checksums.');
}

async function generate(){
  const [database,charts,prior,out,flag,...extra]=process.argv.slice(2);
  if(!database||!charts||!prior||!out||(flag&&flag!=='--cached')||extra.length)
    throw Error('Usage: node build-hosted.mjs <database> <charts> <previous-signed.json|-> <candidate.json> [--cached]');
  const previous=prior==='-'?null:JSON.parse((await json(prior)).payload);
  if(prior!=='-'&&(!Number.isSafeInteger(previous?.revision)||previous.revision<1))
    throw Error('Invalid prior release revision.');
  const commit=run('git',['-C',database,'rev-parse','--verify','HEAD']);
  if(!/^[a-f0-9]{40}$/.test(commit))throw Error('Invalid master data revision.');
  const raw=join(charts,'resources');
  const catalog=join(charts,flag?'official-asset-catalog.json':'catalog-'+randomUUID()+'.json');
  const source=flag?await json(catalog):await catalogSource();
  const {revisionId}=source;
  if(!Number.isSafeInteger(revisionId)||revisionId<1)throw Error('Invalid official asset catalog.');
  const oldAssets=previous?.index.metadata.sources.officialAssetCatalog;
  if(oldAssets?.revision>revisionId)throw Error('Official asset catalog regressed.');
  const keys=(await json(join(database,'MusicDifficulty.json'))).map(({data})=>
    data.musicId+'_'+String(data.difficultyType).split('_').at(-1).toLowerCase());
  if(!keys.length)throw Error('No master chart requirements.');
  const sameSource=previous?.scoring.metadata.sourceCommit===commit&&oldAssets.revision===revisionId&&
    previous.gameEventProjection===2&&previous.previewGeometry&&previous.previewSongStarts&&previous.optimizerSongRules&&
    Array.isArray(previous.challengeStages)&&Object.values(previous.denominators.charts).every(row=>Number.isSafeInteger(row.chartScoreCoefficientPermyriad));
  if(sameSource&&process.env.VERIFY_ALL!=='true'&&keys.every(key=>Object.hasOwn(previous.denominators.charts,key)))return false;

  const bundled=await build({entryPoints:[join(import.meta.dirname,'build-release.ts')],bundle:true,
    platform:'node',format:'esm',write:false,logLevel:'silent'});
  const {buildRelease,officialChartBytes}=await import('data:text/javascript;base64,'+
    Buffer.from(bundled.outputFiles[0].contents).toString('base64'));
  if(!flag){
    const resources=await source.resources();
    const entries=new Map(resources.map(entry=>[entry.name,entry]));
    for(const [key,row] of Object.entries(previous?.denominators.charts??{})){
      const entry=entries.get('chart_'+key+'.sus');
      if(!entry||oldAssets.revision===revisionId&&entry.md5!==row.officialChartHash)
        throw Error('Previous chart missing or changed without a new catalog revision: '+key);
    }
    await fs.mkdir(charts,{recursive:true});
    await fs.writeFile(catalog,JSON.stringify({revisionId,resources}),{flag:'wx'});
    const names=keys.map(key=>'chart_'+key+'.sus').filter(name=>chartName.test(name)&&entries.has(name));
    for(const workers of [8,3]){
      const missing=[];
      for(const name of names){
        const data=await fs.readFile(join(raw,name)).catch(error=>{
          if(error.code!=='ENOENT')throw error;
          return null;
        });
        if(!data||createHash('md5').update(officialChartBytes(data,name)).digest('hex')!==entries.get(name).md5)missing.push(name);
      }
      if(!missing.length)break;
      console.log('Fetching '+missing.length+' chart resources.');
      await fetchCharts(missing,entries,raw,workers,officialChartBytes);
    }
  }
  const {release,failures}=await buildRelease(database,raw,catalog,commit,previous?previous.revision+1:28);
  for(const {key,reason} of failures)console.warn('Deferred '+compact(key)+' for retry. '+compact(reason));
  if(previous&&(Object.keys(previous.scoring.cards).some(id=>!Object.hasOwn(release.scoring.cards,id))||
      Object.keys(previous.denominators.charts).some(key=>!Object.hasOwn(release.denominators.charts,key))))
    throw Error('The candidate loses previously verified coverage.');
  if(sameSource&&oldAssets.acquisitionReceiptSha256===release.index.metadata.sources.officialAssetCatalog.acquisitionReceiptSha256)
    return false;
  await fs.writeFile(out,JSON.stringify(release),{flag:'wx'});
  console.log('Prepared unsigned revision '+release.revision+' with '+release.index.charts.length+' verified charts.');
  return true;
}

try{
  const changed=await generate();
  if(!changed)console.log('No new verified data.');
  if(process.env.GITHUB_OUTPUT)await fs.appendFile(process.env.GITHUB_OUTPUT,'changed='+changed+'\n');
}catch(error){
  console.error('Scoring generation failed. '+compact(error.stderr||error));
  process.exitCode=1;
}
