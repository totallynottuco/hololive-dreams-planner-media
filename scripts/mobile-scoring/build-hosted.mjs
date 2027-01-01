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
const downloaderCommit='13f150fe9dfbd367be53e5ea1c0a4ceb258b74f2';

// Retain only the small manifest of game digests, never a cache of chart files.
// The asset service also publishes the game hashes separately from the files.
// Check these against the pinned game catalog before using a newer hash.
async function mirrorManifest(previous){
  const seed=await json(new URL('chart-checksums.json',import.meta.url));
  const entries=new Map(Object.entries(seed.digests).map(([name,[md5,size]])=>[name,{name,md5,size}]));
  for(const [key,record] of Object.entries(previous?.denominators.charts??{})){
    const name='chart_'+key+'.sus';
    if(entries.get(name)?.md5!==record.officialChartHash)
      entries.set(name,{name,md5:record.officialChartHash});
  }
  let revisionId=previous?.index.metadata.sources.officialAssetCatalog.revision??seed.revisionId;
  try{
    const response=await fetch('https://api.holodori.best/api/asset_hashes',{signal:AbortSignal.timeout(25000),redirect:'error'});
    if(!response.ok)throw Error('HTTP '+response.status);
    const {hashes,version}=await response.json();
    const revision=Number(version);
    if(!Number.isSafeInteger(revision)||revision<revisionId)throw Error('Unknown or stale asset revision');
    const rows=Object.entries(hashes).filter(([key,hash])=>
      /^resources\/chart_m\d{4}_(?:easy|normal|hard|expert)\.sus$/.test(key)&&/^[a-f0-9]{32}$/.test(hash));
    const matched=rows.filter(([key,hash])=>entries.get(key.slice(10))?.md5===hash).length;
    if(matched<Math.floor(entries.size*0.95))throw Error('Unrecognized digest scheme');
    for(const [key,md5] of rows){
      const name=key.slice(10);
      if(entries.get(name)?.md5!==md5)entries.set(name,{name,md5});
    }
    revisionId=revision;
    console.log('Verified public chart hash catalog at revision '+revisionId);
  }catch(error){console.warn('Using last verified game checksums. '+compact(error));}
  return {revisionId,resources:[...entries.values()]};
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
        const entry=entries.get(name),bytes=Buffer.from(await response.arrayBuffer());
        if(bytes.length>1_000_000||createHash('md5').update(officialChartBytes(bytes,name)).digest('hex')!==entry.md5)
          throw Error('Game digest mismatch');
        entry.size??=bytes.length+9;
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
  let mirror=false;
  const catalog=join(charts,flag?'official-asset-catalog.json':'catalog-'+randomUUID()+'.json');
  const download=(filter,workers)=>run('python',['-I','-m','holodori_asset_tools','download',charts,
    '--catalog',catalog,'--filter',filter,'--workers',String(workers)],240000);
  if(!flag){
    const installed=run('python',['-I','-c',[
      'import importlib.metadata as m,json',
      "d=m.distribution('holodori-asset-tools')",
      "print(json.loads(d.read_text('direct_url.json'))['vcs_info']['commit_id'])",
    ].join(';')]);
    if(installed!==downloaderCommit)throw Error('Install the reviewed chart downloader revision.');
    await fs.mkdir(charts,{recursive:true});
    for(let attempt=0;;attempt++){
      try{download('(?!)',1);break;} // Request only the game catalog.
      catch(error){
        if(attempt===2||/403 Forbidden/.test(error.stderr)){
          console.warn('Direct catalog unavailable, checking the public chart mirror.');
          mirror=true;
          await fs.writeFile(catalog,JSON.stringify(await mirrorManifest(previous)));
          break;
        }
        console.warn('Retrying catalog check. '+compact(error.stderr||error));
        await fs.rm(catalog,{force:true});
        await delay(3000*(attempt+1));
      }
    }
  }
  const {revisionId,resources}=await json(catalog);
  if(!Number.isSafeInteger(revisionId)||revisionId<1||!Array.isArray(resources))throw Error('Invalid official asset catalog.');
  const oldAssets=previous?.index.metadata.sources.officialAssetCatalog;
  if(oldAssets?.revision>revisionId)throw Error('Official asset catalog regressed.');
  const keys=(await json(join(database,'MusicDifficulty.json'))).map(({data})=>
    data.musicId+'_'+String(data.difficultyType).split('_').at(-1).toLowerCase());
  if(!keys.length)throw Error('No master chart requirements.');
  const sameSource=previous?.scoring.metadata.sourceCommit===commit&&oldAssets.revision===revisionId&&
    previous.gameEventProjection===2&&previous.previewGeometry&&previous.previewSongStarts&&previous.optimizerSongRules&&
    Array.isArray(previous.challengeStages)&&Object.values(previous.denominators.charts).every(row=>Number.isSafeInteger(row.chartScoreCoefficientPermyriad));
  if(sameSource&&keys.every(key=>Object.hasOwn(previous.denominators.charts,key)))return false;

  const bundled=await build({entryPoints:[join(import.meta.dirname,'build-release.ts')],bundle:true,
    platform:'node',format:'esm',write:false,logLevel:'silent'});
  const {buildRelease,officialChartBytes}=await import('data:text/javascript;base64,'+
    Buffer.from(bundled.outputFiles[0].contents).toString('base64'));
  if(!flag){
    const entries=new Map(resources.map(entry=>[entry.name,entry]));
    const names=keys.filter(key=>/^m\d{4}_(easy|normal|hard|expert)$/.test(key)).map(key=>'chart_'+key+'.sus')
      .filter(name=>entries.has(name));
    // The downloader can exit successfully after individual failures. Check
    // every file, then retry just the missing or stale difficulties.
    for(const workers of [8,3]){
      const missing=[];
      for(const name of names){
        const data=await fs.readFile(join(raw,name)).catch(error=>{
          if(error.code!=='ENOENT')throw error;
          return null;
        });
        if(!data||createHash('md5').update(officialChartBytes(data,name)).digest('hex')!==entries.get(name).md5)
          missing.push(name);
      }
      if(!missing.length)break;
      console.log('Fetching '+missing.length+' chart resources.');
      if(mirror){await fetchCharts(missing,entries,raw,workers,officialChartBytes);continue;}
      const filter='^(?:'+missing.map(name=>name.replace('.sus','\\.sus')).join('|')+')$';
      try{download(filter,workers);}
      catch(error){console.warn('Incomplete chart download. Checking individual files. '+compact(error.stderr||error));}
    }
  }
  if(mirror)await fs.writeFile(catalog,JSON.stringify({revisionId,resources}));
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
