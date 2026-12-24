import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import vm from 'node:vm'
import { once } from 'node:events'

const read = file => readFileSync('timbre/' + file, 'utf8')
const manifest = JSON.parse(read('ghost.json'))
const worker = spawn(process.execPath, ['timbre/' + manifest.node.entry], {
  stdio: ['pipe', 'pipe', 'inherit'], env: {...process.env, NODE_OPTIONS: '--no-warnings'}
})
const lines = createInterface({input: worker.stdout})
after(() => { worker.stdin.end(); worker.kill() })
let serial = 0
async function rpc({method, params, callId, cancelWithCall}) {
  assert.ok(callId && cancelWithCall)
  const id = ++serial
  const next = once(lines, 'line')
  worker.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n')
  const msg = JSON.parse((await next)[0])
  assert.equal(msg.id, id)
  assert.ok(!msg.error)
  return {ok:true, result:msg.result}
}

function memory() {
  let value = '{}'
  return {
    read:()=>JSON.parse(value),
    fetch:async (path,options) => {
      assert.equal(path,'/kv')
      if (options) {
        assert.equal(options.method,'PUT')
        assert.ok(Buffer.byteLength(options.body) <= 65536)
        value = options.body
      }
      return {ok:true,json:async()=>JSON.parse(value)}
    }
  }
}
function chat(id, env={}) {
  let listener, response, denied = false
  const runtime = {ok:true, session_id:id, active:true, turn_generation:1, generation:3,
    effective:{model:'model-a', provider_id:'secret-provider', provider_device_id:'share:secret-device', harness:'codex', effort:'high'},
    route_source:{kind:'share', model_group:{name:'Smart', id:'secret-group'}, account_id:'secret-slot'},
    baseline:{model:'unused'}, pending:{profile:{model:'future'}}}
  const cindy = {
    host:{call:async (server,tool,args) => {
      if (server==='cindy_scheduler') return env.scheduler(tool,args)
      assert.deepEqual([server,tool,args.session_id],['cindy_helper','get_session_runtime',id])
      return {isError:denied, content:[{type:'text', text:JSON.stringify(runtime)}]}
    }},
    tasks:env.tasks, node:{request:rpc}, onHostMessage:fn=>{listener=fn},
    request:async()=>({context:{locale:'zh-CN'}}),
    send:msg=>{
      if (msg.type==='notify') { env.notifications?.push(msg); return {ok:true} }
      response=msg
    }
  }
  vm.runInNewContext(read(manifest.entry), {cindy,TextEncoder,fetch:env.fetch ?? memory().fetch})
  async function call(tool, args={}) {
    response = null
    await listener({type:'tool-call', tool, callId:'call', args:{session_context:{session_id:id},...args}})
    assert.doesNotMatch(JSON.stringify(response), /secret-|unused|future/)
    return JSON.parse(JSON.stringify(response.ok ? response.result : response))
  }
  return {runtime, call, deny:()=>{denied=true}, start:()=>call('timbre_start'),
    submit:(q,answer)=>call('timbre_submit',{challenge_id:q.challenge_id,answer})}
}

// Deterministic fixtures exercise the scoring pipeline only. They identify no live model.
const fixture = (q,n) => Array.from({length:q.expected_count},(_,i)=>
  1 + (i*47+i*i*11+n*67)%120 + (i%2?200:0)).join(',')

test('manifest and both languages agree on tools and scope',()=>{
  assert.deepEqual(manifest.agent.hostTools,['control','scheduler'])
  assert.equal(manifest.version,'1.1.0')
  assert.equal(manifest.agent.tasks,true)
  assert.equal(manifest.notify,true)
  assert.equal(manifest.sessionContext,true)
  assert.equal(manifest.network,undefined)
  assert.ok(readFileSync('timbre/'+manifest.icon).length < 180 * 1024)
  for(const locale of ['zh-CN','en']){
    const listing = JSON.parse(read(manifest.locales[locale]))
    assert.deepEqual(Object.keys(listing.tools),manifest.tools.map(t=>t.name))
    assert.match(read(manifest.readme[locale]),/\$timbre/)
  }
})
test('route only uses effective metadata and skips worker',async()=>{
  const c=chat('info'), before=serial
  const {route}=await c.call('timbre_route',{session_id:'other'})
  assert.equal(route.group,'Smart')
  assert.equal(route.model,'model-a')
  assert.equal(route.pending_change,true)
  assert.equal(serial,before)
})
test('missing context, denied access and absent effective route fail closed',async()=>{
  const c=chat('denied')
  assert.equal((await c.call('timbre_start',{session_context:null})).errorCode,'NO_SESSION_CONTEXT')
  c.runtime.effective=null
  assert.equal((await c.start()).errorCode,'NO_EFFECTIVE_ROUTE')
  c.deny()
  assert.equal((await c.start()).errorCode,'RUNTIME_ACCESS_FAILED')
})
test('three current-chat submissions score via bundled SDK',async()=>{
  const c=chat('normal')
  let q=await c.start()
  for(let i=0;i<3;i++){
    assert.equal(q.sample,i+1)
    assert.ok(q.prompt.includes(String(q.expected_count)))
    q=await c.submit(q,fixture(q,i))
  }
  assert.equal(q.status,'scored')
  assert.equal(q.used,3)
  assert.equal(q.candidates.length,5)
  assert.ok(q.candidates[0].model && q.candidates[0].family)
  assert.equal(q.bank.identities,89)
  assert.ok(typeof q.probability==='number')
  assert.equal(q.checked_snapshots,4)
})
for (const [label,change] of Object.entries({
  model:r=>r.effective.model='model-b', provider:r=>r.effective.provider_id='other',
  device:r=>r.effective.provider_device_id='share:other', account:r=>r.route_source.account_id='other',
  group:r=>r.route_source.model_group.id='other', turn:r=>r.turn_generation++,
  settings:r=>r.generation++, fallback:r=>r.last_route_change={at:'changed'}
})) test('discard after change in '+label,async()=>{
  const c=chat(label), first=await c.start(), q=await c.submit(first,fixture(first,0))
  change(c.runtime)
  const res=await c.submit(q,fixture(q,1))
  assert.equal(res.status,'route_or_turn_changed')
  assert.equal(res.candidates,undefined)
  assert.equal((await c.submit(q,'1')).status,'stale_challenge')
})
test('isolate chats, reject replay, invalid input and duplicate answers',async()=>{
  const a=chat('a'),b=chat('b')
  const q=await a.start()
  await b.start()
  assert.equal((await b.submit(q,'1')).status,'stale_challenge')
  assert.equal((await a.submit(q,'356')).status,'invalid_range')
  assert.equal((await a.submit(q,'oops')).status,'invalid_format')
  const next=await a.submit(q,'22, 1, 3')
  assert.equal((await a.submit(q,'1')).status,'stale_challenge')
  assert.equal((await a.submit(next,'22 1 3')).status,'duplicate_sample')
})
test('insufficient data never earns calibrated confidence',async()=>{
  for(const valid of [0,2]){
    const c=chat('short'+valid)
    let q=await c.start()
    for(let i=0;i<3;i++) q=await c.submit(q,i<valid?fixture(q,i):String(i+1))
    assert.equal(q.status,valid?'partial':'unscorable')
    assert.equal(q.probability,null)
    assert.ok(q.candidates.every(x=>x.probability===null))
  }
})

async function complete(c) {
  let q=await c.start()
  for (let i=0;i<3;i++) q=await c.submit(q,fixture(q,i))
  return q
}

test('individual and paired rankings, clocks, and calibrated joint ranking',async()=>{
  const r=await complete(chat('clock'))
  assert.deepEqual(r.rankings.map(x=>x.samples),[[1],[2],[3],[1,2],[1,3],[2,3]])
  for(const x of r.rankings){
    assert.equal(x.status,'partial')
    assert.equal(x.used,x.samples.length)
    assert.equal(x.top.length,5)
    assert.equal(x.joint_candidate_ranks.length,5)
    assert.ok(x.joint_candidate_ranks.every(n=>n>=1 && n<=89))
    assert.equal(x.probability,undefined)
  }
  assert.equal(Date.parse(r.finished_at)-Date.parse(r.started_at),r.elapsed_ms)
  assert.ok(r.samples.every(s=>s.elapsed_ms>=0 && s.elapsed_ms<=r.elapsed_ms))
  assert.equal(r.matches_declared,null)
  assert.equal(r.history.saved,true)
})

test('local history survives reload, separates providers and omits raw samples and private IDs',async()=>{
  const store=memory(), c=chat('history',store)
  const first=await complete(c)
  c.runtime.effective.provider_id='secret-other'
  await complete(c)
  const reloaded=chat('other-session',store)
  await complete(reloaded)
  const h=await reloaded.call('timbre_history')
  assert.equal(h.retained,3)
  assert.equal(h.groups.length,2)
  assert.equal(h.groups[0].runs,2)
  assert.equal(h.groups[0].match_rate,null)
  assert.equal(h.groups[0].provider,first.history.provider)
  assert.equal(Object.values(h.groups[0].top5).reduce((a,b)=>a+b),10)
  assert.equal((await c.call('timbre_history',{limit:1})).trend.length,1)
  assert.doesNotMatch(JSON.stringify(store.read()),/secret-|challenge_id|prompt|answer|other-session|history|1,259,|session_id/)
  assert.equal((await c.call('timbre_history',{action:'clear'})).status,'cleared')
  assert.deepEqual(store.read(),{records:[]})
})
test('storage errors do not lose scores, mismatch and discarded routes trigger warnings',async()=>{
  const notifications=[]
  const c=chat('alerts',{fetch:async()=>({ok:false}),notifications})
  c.runtime.effective.model='gpt-4o'
  const r=await complete(c)
  assert.equal(r.status,'scored')
  assert.equal(r.history.saved,false)
  assert.equal(r.matches_declared,r.candidates[0].id==='gpt-4o')
  if (!r.matches_declared) assert.equal(r.notified,true)
  const q=await c.start()
  c.runtime.generation++
  const stop=await c.submit(q,'1')
  assert.equal(stop.notified,true)
  assert.equal(notifications.at(-1).tone,'warning')
  assert.match(notifications.at(-1).text,/丢弃/)
  assert.equal((await c.call('timbre_history')).errorCode,'HISTORY_UNAVAILABLE')
})

function tasks(prefix) {
  const created=[], sent=[]
  return {created,sent,capabilities:async()=>({sourceCallContext:true,remoteRoutes:true}),
    create:async args=>{
      created.push(args)
      return {taskId:prefix+created.length,revision:7}
    },
    send:async args=>{sent.push(args); return {runId:'run-'+args.taskId}}}
}
test('independent tasks bind one challenge each and aggregate out of order exactly once',async()=>{
  const env={...memory(),tasks:tasks('child-')}
  const c=chat('parent',env)
  const batch=action=>c.call('timbre_batch',{action})
  assert.equal((await batch('start')).status,'started')
  assert.equal((await batch('start')).status,'running')
  assert.equal(env.tasks.created.length,3)
  assert.equal(env.tasks.sent.length,3)
  for(const t of env.tasks.created){
    assert.equal(t.route.agentDeviceId,'share:secret-device')
    assert.equal(t.route.modelGroup,'secret-group')
  }
  assert.equal((await c.call('timbre_sample')).status,'no_pending_sample')
  for (const i of [3,1,2]) {
    const child=chat('child-'+i,env)
    child.runtime.turn_generation=i
    const q=await child.call('timbre_sample')
    assert.equal(q.sample,i)
    assert.equal((await child.call('timbre_sample')).status,'no_pending_sample')
    const r=await child.submit(q,fixture(q,i-1))
    assert.equal(r.status,i===2?'scored':'sample_received')
    assert.equal((await child.submit(q,'1')).status,'stale_challenge')
  }
  const final=await batch('status')
  assert.equal(final.mode,'isolated')
  assert.equal(final.checked_snapshots,7)
  assert.equal(final.status,'scored')
  assert.equal((await batch('status')).status,'scored')
  assert.equal((await c.call('timbre_history')).retained,1)
})
test('a changed source in a new context blocks the whole batch',async()=>{
  const env={tasks:tasks('mismatch-')}
  const c=chat('mismatch',env)
  await c.call('timbre_batch',{action:'start'})
  const child=chat('mismatch-1',env)
  child.runtime.effective.provider_id='wrong'
  assert.equal((await child.call('timbre_sample')).status,'route_or_turn_changed')
  assert.equal((await chat('mismatch-2',env).call('timbre_sample')).status,'no_pending_sample')
  assert.equal((await c.call('timbre_batch',{action:'status'})).status,'route_or_turn_changed')
})
test('dispatch failure revokes outstanding challenges without resending',async()=>{
  const t=tasks('failure-')
  let attempts=0
  t.send=async()=>{attempts++;throw Error('unknown')}
  const c=chat('failure',{tasks:t})
  assert.equal((await c.call('timbre_batch',{action:'start'})).status,'dispatch_failed')
  assert.equal(attempts,1)
  assert.equal((await chat('failure-1').call('timbre_sample')).status,'no_pending_sample')
})
test('differential tokenizer check permits fixed overhead, rejects estimates and mismatches',async()=>{
  const c=chat('tokenizer')
  const {probes}=await c.call('timbre_tokenizer')
  assert.equal(probes.length,6)
  for(const name of ['o200k_base','cl100k_base','p50k_base']){
    const {encode}=await import('gpt-tokenizer/encoding/'+name)
    const counts=probes.map(text=>encode(text).length+13)
    assert.deepEqual((await c.call('timbre_tokenizer',{counts})).matches,[name])
  }
  assert.equal((await c.call('timbre_tokenizer',{counts:[2]})).status,'invalid_counts')
  assert.equal((await c.call('timbre_tokenizer',{counts:Array(6).fill(50)})).status,'no_match')
})
test('schedule requires explicit input and uses the actual host envelope, without retry on lost receipt',async()=>{
  const calls=[]
  const c=chat('scheduled',{scheduler:async(tool,args)=>{
    calls.push({tool,args})
    if(calls.length>1) throw Error('lost')
    return {content:[{type:'text',text:JSON.stringify({ok:true,data:{...args,id:'s1'}})}]}
  }})
  assert.equal((await c.call('timbre_schedule')).errorCode,'INVALID_REQUEST')
  const args={cron:'0 9 * * *',timezone:'Asia/Shanghai',targetSessionId:'other'}
  const r=await c.call('timbre_schedule',args)
  assert.equal(r.schedule_id,'s1')
  assert.equal(calls[0].tool,'schedule_create')
  assert.equal(calls[0].args.targetSessionId,'scheduled')
  assert.equal(calls[0].args.silentWhenIdle,true)
  assert.equal((await c.call('timbre_schedule',args)).status,'schedule_unconfirmed')
  assert.equal(calls.length,2)
})
