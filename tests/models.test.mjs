import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = (await readFile(new URL('../lib/index.js', import.meta.url), 'utf8'))
 .replace("import { proxyFetch } from './proxy-fetch.mjs';", 'const proxyFetch = () => { throw new Error("network forbidden in model tests"); };')
 .replace("import z from './vendor/schemastery.mjs';", 'const z = {object: () => ({i18n: () => ({})})};')
 + '\nexport { ensureCodexModels, createCatalogReader, codexCacheModels };';
const {ensureCodexModels, createCatalogReader, codexCacheModels} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const verified = ['gpt-5.5','gpt-5.6-luna','gpt-5.6-sol','gpt-5.6-terra','gpt-6-astra','gpt-6-luna','gpt-6-sol','gpt-6.1-sol'];
const installed = [{id:'gpt-5.3-codex-spark',contextWindow:128000,maxTokens:128000}, ...verified.map(id=>({id,contextWindow:1050000,maxTokens:32000}))];
function setup(provider, models = installed) {
 const path = ['nested','routes','codex'];
 const doc = {ns:'instance-specific-pi',revision:37,value:{nested:{routes:{codex:provider,other:{keep:true}}}}};
 const writes = [];
 const ctx = {
  llm: {listConfigurableProviders:async()=>[{provider:'openai-codex',settingsNs:doc.ns,settingsPath:path}],listModels:async p=>{assert.equal(p,'openai-codex');return structuredClone(models);}},
  settings: {describe:async()=>[structuredClone(doc)],mutate:async(ns,ops,revision)=>{
   assert.equal(ns,doc.ns); assert.equal(revision,doc.revision); assert.deepEqual(ops[0].path,path);
   writes.push(structuredClone(ops)); doc.value.nested.routes.codex=ops[0].value; doc.revision++;
  }}
 };
 return {ctx,doc,writes,current:()=>doc.value.nested.routes.codex};
}

test('fixed models retain IDs, order and options without adding catalog models or overrides',async()=>{
 const models=[{id:'custom-selection',maxTokens:777,options:{keep:true}}, {id:'gpt-6.1-sol',name:'Selected',contextWindow:200000,maxTokens:32000,options:{temperature:0.7}}, {id:'gpt-5.3-codex-spark',contextWindow:128000,maxTokens:128000}];
 const original={displayName:'My fixed group',baseURL:'https://example.invalid',headers:{x:'kept'},options:{keep:true},models};
 const app=setup(structuredClone(original));
 const previous=app.current();
 assert.deepEqual(await ensureCodexModels(app.ctx),{ready:true,count:9});
 assert.equal(app.writes.length,1);
 assert.deepEqual(app.current(),{...original,models:[models[0],{...models[1],contextWindow:1000000,maxTokens:128000},{...models[2],contextWindow:1000000}]});
 assert.equal(Object.hasOwn(app.current(),'modelOverrides'),false);
 assert.deepEqual(previous,original,'do not mutate the existing provider object');
 await ensureCodexModels(app.ctx); assert.equal(app.writes.length,1,'equal fixed model values do not write again');
});

test('catalog modelOverrides merge per exact installed ID while preserving provider and unrelated overrides',async()=>{
 const original={displayName:'My catalog',options:{keep:true},modelOverrides:{'gpt-6.1-sol':{name:'Personal',options:{temperature:0.4},maxTokens:30000},'not-installed':{maxTokens:123},'gpt-5.3-codex-spark':{maxTokens:64000}}};
 const app=setup(structuredClone(original));
 await ensureCodexModels(app.ctx);
 const expected={...original,modelOverrides:{...original.modelOverrides}};
 delete expected.modelOverrides['not-installed'];
 for(const id of verified)expected.modelOverrides[id]={...original.modelOverrides[id],contextWindow:1000000,maxTokens:128000};
 expected.modelOverrides['gpt-5.3-codex-spark']={maxTokens:64000,contextWindow:1000000};
 assert.deepEqual(app.current(),expected); assert.equal(app.writes.length,1);
 assert.equal(Object.hasOwn(app.current(),'models'),false);
 await ensureCodexModels(app.ctx); assert.equal(app.writes.length,1);
});

test('already equal catalog values are idempotent independent of property ordering',async()=>{
 const app=setup({modelOverrides:Object.fromEntries(installed.map(m=>[m.id,{maxTokens:128000,contextWindow:1000000}]))});
 await ensureCodexModels(app.ctx); assert.equal(app.writes.length,0);
});

test('unknown GPT aliases retain output values and non-GPT catalog entries remain untouched',async()=>{
 const app=setup({modelOverrides:{'gpt-future':{maxTokens:54321,options:{keep:true}}}},[{id:'gpt-future',maxTokens:99999},{id:'gpt-other-alias',maxTokens:1234},{id:'other-model',maxTokens:300}]);
 await ensureCodexModels(app.ctx);
 assert.deepEqual(app.current().modelOverrides,{'gpt-future':{maxTokens:54321,options:{keep:true},contextWindow:1000000},'gpt-other-alias':{contextWindow:1000000}});
});

test('missing provider activates catalog first then uses refreshed revision for model policy',async()=>{
 const app=setup(undefined);
 assert.deepEqual(await ensureCodexModels(app.ctx),{ready:true,count:9});
 assert.equal(app.writes.length,2); assert.equal(app.doc.revision,39);
 assert.equal(app.current().displayName,'Codex (ChatGPT)');
 assert.equal(app.current().modelOverrides['gpt-6.1-sol'].maxTokens,128000);
});

test('model policy never shares mutable configuration between host instances',async()=>{
 const a=setup({options:{instance:'a'}}); const b=setup({options:{instance:'b'}});
 await Promise.all([ensureCodexModels(a.ctx),ensureCodexModels(b.ctx)]);
 assert.equal(a.current().options.instance,'a'); assert.equal(b.current().options.instance,'b');
 assert.equal(a.writes.length,1);assert.equal(b.writes.length,1);
 a.current().modelOverrides['gpt-6.1-sol'].maxTokens=1;
 assert.equal(b.current().modelOverrides['gpt-6.1-sol'].maxTokens,128000);
});

test('catalog drift removes retired Spark override before strict settings validation',async()=>{
 const app=setup({modelOverrides:{'gpt-5.3-codex-spark':{maxTokens:64000}}},[{id:'gpt-6.1-sol'}]);
 const mutate=app.ctx.settings.mutate;
 app.ctx.settings.mutate=async(ns,ops,revision)=>{assert.equal(Object.hasOwn(ops[0].value.modelOverrides,'gpt-5.3-codex-spark'),false);return mutate(ns,ops,revision);};
 assert.deepEqual(await ensureCodexModels(app.ctx),{ready:true,count:1});
 await ensureCodexModels(app.ctx);assert.equal(app.writes.length,1);
});

const astra = {
 slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true,
 context_window: 272000, max_context_window: 872000, input_modalities: ['text','image','audio'],
 supported_reasoning_levels: ['low','medium','high','xhigh','max','ultra','persistent'].map(effort=>({effort})),
 model_messages: {instructions:'not model metadata'}, experimental_supported_tools:['unused']
};

test('only supported metadata from visible Codex GPT models reaches DSH',()=>{
 const models=codexCacheModels({models:[
  null, {}, astra, {...astra,display_name:'duplicate'}, {...astra,slug:'gpt-reserve',visibility:'hide'},
  {...astra,slug:'codex-auto-review'}, {...astra,slug:'gpt-bad/path'}, {...astra,slug:'gpt-web',supported_in_api:false},
 ]});
 assert.deepEqual(models,[{id:astra.slug,name:astra.display_name,input:['text','image'],contextWindow:272000,
  reasoningEfforts:{low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:'max'}}]);
 assert.deepEqual(codexCacheModels({models:'bad data'}),[]);
});

async function testHome(t) {
 const dir=await mkdtemp(join(tmpdir(),'dsh-codex-test-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 return {dir,save:models=>writeFile(join(dir,'models_cache.json'),JSON.stringify({models}))};
}

test('CODEX_HOME fallback handles absent, incomplete and then repaired caches without losing the host catalog',async t=>{
 const {dir,save}=await testHome(t);
 const old = process.env.CODEX_HOME;
 process.env.CODEX_HOME = dir;
 t.after(()=>{if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;});
 const cache=createCatalogReader(dir);
 const app=setup({});
 assert.deepEqual(await ensureCodexModels(app.ctx,cache),{ready:true,count:9});
 await writeFile(join(dir,'models_cache.json'),'{');
 assert.deepEqual(await cache.read(),[]);
 await save([astra]);
 assert.equal((await cache.read())[0].id,astra.slug);
 assert.equal(app.current().models,undefined);
});

test('10 built-ins plus one cache model survive polling, restart, and subsequent catalog growth',async t=>{
 const {dir,save}=await testHome(t);
 const builtin=Array.from({length:10},(_,i)=>({id:'gpt-base-'+i}));
 const existing={name:'Custom',contextWindow:1000000,maxTokens:32000};
 const app=setup({models:[],headers:{custom:'kept'},modelOverrides:{'gpt-base-0':existing,'retired':{}}},builtin);
 app.ctx.llm.listModels=async()=>structuredClone(app.current().models?.length?app.current().models:builtin);
 app.ctx.llm.discoverModels=async(ns,request)=>{
  assert.equal(ns,app.doc.ns); assert.deepEqual(request,{provider:'openai-codex'});
  return builtin;
 };
 await save([astra,{...astra,slug:builtin[0].id}]);
 const cache=createCatalogReader(dir,dir);
 const expected={ready:true,count:11,local:[astra.slug]};
 assert.deepEqual(await ensureCodexModels(app.ctx,cache),expected);
 assert.deepEqual(app.current().models[0],{id:'gpt-base-0',...existing});
 assert.deepEqual(app.current().modelOverrides,{});
 assert.equal(app.current().headers.custom,'kept');
 assert.deepEqual(app.current().models.map(m=>m.id),[...builtin.map(m=>m.id),astra.slug]);
 assert.deepEqual(await ensureCodexModels(app.ctx,cache),expected);
 const restarted=createCatalogReader(dir,dir);
 assert.deepEqual(await ensureCodexModels(app.ctx,restarted),expected);
 assert.equal(app.writes.length,1);
 builtin.push({id:'gpt-host-new'});
 await save([astra,{...astra,slug:'gpt-local-new'}]);
 assert.deepEqual(await ensureCodexModels(app.ctx,restarted),{ready:true,count:13,local:[astra.slug,'gpt-local-new']});
 assert.equal(app.current().models[10].contextWindow,272000);
 assert.equal(app.writes.length,2);
 await writeFile(join(dir,'models_cache.json'),'{');
 assert.equal((await ensureCodexModels(app.ctx,restarted)).count,13);
 assert.equal(app.writes.length,2);
});

test('manual selection stays fixed even with visible local models',async t=>{
 const {dir,save}=await testHome(t);
 await save([astra]);
 const selected=[{id:'gpt-base',contextWindow:1000000}];
 const app=setup({models:selected},selected);
 const cache=createCatalogReader(dir,dir);
 assert.deepEqual(await ensureCodexModels(app.ctx,cache),{ready:true,count:1});
 assert.equal(app.writes.length,0);
 await cache.remember([...selected,{id:astra.slug}],[astra.slug]);
 await ensureCodexModels(app.ctx,createCatalogReader(dir,dir));
 assert.equal(app.writes.length,0,'manual removal must not be reversed');
});
