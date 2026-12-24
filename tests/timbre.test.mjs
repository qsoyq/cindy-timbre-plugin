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

function chat(id) {
  let listener, response, denied = false
  const runtime = {ok:true, session_id:id, active:true, turn_generation:1, generation:3,
    effective:{model:'model-a', provider_id:'secret-provider', provider_device_id:'share:secret-device', harness:'codex', effort:'high'},
    route_source:{kind:'share', model_group:{name:'Smart', id:'secret-group'}, account_id:'secret-slot'},
    baseline:{model:'unused'}, pending:{profile:{model:'future'}}}
  const cindy = {
    host:{call:async (server,tool,args) => {
      assert.deepEqual([server,tool,args.session_id],['cindy_helper','get_session_runtime',id])
      return {isError:denied, content:[{type:'text', text:JSON.stringify(runtime)}]}
    }},
    node:{request:rpc}, onHostMessage:fn=>{listener=fn}, send:msg=>{response=msg}
  }
  vm.runInNewContext(read(manifest.entry), {cindy})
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
  assert.deepEqual(manifest.agent.hostTools,['control'])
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
