// Only Node built-ins run in the signing job. The candidate is data, never code.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {readFileSync,writeFileSync,statSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';

const raw='ZBy09wnGPa4jVXKENI0sIIgfPugklydIfvtiUIbNvP8=';
const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(raw,'base64').toString('base64url')}});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const limit=18_000_000;
const git=(...args)=>execFileSync('git',args,{windowsHide:true,maxBuffer:limit+1});
const branch='refs/heads/mobile-scoring';
const output=(name,value)=>writeFileSync(process.env.GITHUB_OUTPUT,name+'='+value+'\n',{flag:'a'});
const unpack=(bytes,meta)=>{
  assert.equal(meta.schema,1);
  assert.equal(bytes.length,meta.compressedBytes);
  const plain=gunzipSync(bytes,{maxOutputLength:limit});
  assert.equal(plain.length,meta.bytes);
  assert.equal(sha(plain),meta.sha256);
  const {payload,signature}=JSON.parse(plain);
  assert.ok(verify(null,Buffer.from(payload),key,Buffer.from(signature,'base64')),'Invalid scoring signature');
  const data=JSON.parse(payload);
  assert.equal(data.revision,meta.revision);
  return {plain,data};
};

function current(){
  const id=git('ls-remote','--heads','origin',branch).toString().split('\t')[0];
  if(!id)return null;
  assert.match(id,/^[a-f0-9]{40}$/);
  git('fetch','--quiet','--depth=1','origin',branch);
  assert.equal(git('rev-parse','FETCH_HEAD').toString().trim(),id);
  const meta=JSON.parse(git('show',id+':latest.json'));
  assert.match(meta.sha256,/^[a-f0-9]{64}$/);
  return {id,...unpack(git('show',id+':'+meta.sha256+'.json.gz'),meta)};
}

function check(data,previous){
  assert.equal(data.schema,1);
  assert.equal(data.revision,(previous?.revision??27)+1);
  const {index,scoring,account,denominators}=data;
  const master=scoring.metadata.sourceCommit;
  assert.match(master,/^[0-9a-f]{40}$/);
  for(const value of [account.metadata.sourceCommit,index.metadata.sources.holodoriDb.commit,denominators.identity.sourceCommit])
    assert.equal(value,master);
  const blob=Buffer.from(data.events,'base64');
  const indexId=sha(JSON.stringify([index.noteTypes,index.musicIds,index.charts]));
  assert.equal(blob.subarray(0,8).toString(),'HDOCHRT3');
  assert.equal(blob.readUInt32LE(12),index.charts.length);
  assert.equal(blob.length,16+blob.readUInt32LE(8)*5);
  assert.equal(sha(blob),index.metadata.integrity.eventBlobSha256);
  assert.equal(indexId,index.metadata.integrity.indexSha256);
  for(const meta of [scoring.metadata,denominators.identity]){
    assert.equal(meta.chartBlobSha256,index.metadata.integrity.eventBlobSha256);
    assert.equal(meta.chartIndexSha256,indexId);
  }
  assert.equal(Object.keys(denominators.charts).length,index.charts.length);
  assert.ok(index.charts.length>=1056&&Object.keys(scoring.cards).length>=222,'Missing initial coverage');
  for(const d of ['easy','normal','hard','expert'])assert.ok(denominators.charts['m0738_'+d]);
  if(previous){
    assert.deepEqual(data.client,previous.client);
    assert.deepEqual(index.noteTypes,previous.index.noteTypes);
    assert.ok(index.metadata.sources.officialAssetCatalog.revision>=previous.index.metadata.sources.officialAssetCatalog.revision);
    for(const id of Object.keys(previous.scoring.cards))assert.ok(Object.hasOwn(scoring.cards,id));
    for(const id of Object.keys(previous.denominators.charts))assert.ok(Object.hasOwn(denominators.charts,id));
  }
}

function main(){
  const [mode,file,expected]=process.argv.slice(2);
  const prior=current();
  if(mode==='restore'){
    if(!prior&&expected!=='true')throw Error('Missing initial feed. Run the manual bootstrap once.');
    if(prior)writeFileSync(file,prior.plain,{flag:'wx'});
    output('head',prior?.id??'empty');
    output('prior',prior?file:'-');
    return;
  }
  if(mode!=='sign')throw Error('Expected restore or sign');
  assert.equal(expected,prior?.id??'empty','Feed changed during generation');
  assert.ok(statSync(file).size<=limit);
  const payload=readFileSync(file,'utf8');
  const data=JSON.parse(payload);
  check(data,prior?.data);
  const signer=createPrivateKey(process.env.MOBILE_SCORING_SIGNING_KEY);
  delete process.env.MOBILE_SCORING_SIGNING_KEY;
  assert.equal(signer.asymmetricKeyType,'ed25519');
  const signature=sign(null,Buffer.from(payload),signer).toString('base64');
  const envelope=Buffer.from(JSON.stringify({payload,signature}));
  assert.ok(envelope.length<=limit);
  const bytes=gzipSync(envelope,{level:9});
  const meta={schema:1,revision:data.revision,sha256:sha(envelope),bytes:envelope.length,compressedBytes:bytes.length};
  unpack(bytes,meta);
  const fileName=meta.sha256+'.json.gz';
  writeFileSync(fileName,bytes,{flag:'wx'});
  writeFileSync('latest.json',JSON.stringify(meta)+'\n',{flag:'wx'});
  output('file',fileName);
  output('revision',data.revision);
  console.log('Verified revision '+data.revision+' with '+data.index.charts.length+' charts, '+Object.keys(data.scoring.cards).length+' cards, '+bytes.length+' compressed bytes.');
}
try{main()}catch(error){console.error('Feed validation failed. '+String(error.message).replace(/\s+/g,' ').slice(0,240));process.exitCode=1;}
