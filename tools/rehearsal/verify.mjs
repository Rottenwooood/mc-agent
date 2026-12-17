import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function direction(s, [x,y,z]) {
  const dx=x-s.pos[0], dy=y-s.pos[1]-1.62, dz=z-s.pos[2]
  return [Math.atan2(-dx,dz)*180/Math.PI, -Math.atan2(dy,Math.hypot(dx,dz))*180/Math.PI]
}
function error(s, point) {
  const [y,p]=direction(s,point)
  return Math.hypot(((s.yaw-y+540)%360)-180,s.pitch-p)
}

export function verify(dir) {
  const read=f=>readFileSync(join(dir,f),'utf8')
  const {scene,model,code,revision}=JSON.parse(read('run.json'))
  const events=read('events.jsonl').trim().split('\n').map(JSON.parse)
  const of=k=>events.filter(e=>e.kind===k)
  const ticks=of('tick'), changes=of('block').filter(e=>e.before!==e.after)
  const dispatch=of('dispatch'), receipts=of('receipt')
  const request=of('request').filter(e=>e.name==='flow__run').at(-1)
  const response=of('response').at(-1)
  assert.equal(code,0)
  assert.equal(response?.control,'completed')
  assert.ok(dispatch.length && dispatch.length===receipts.length && receipts.every(e=>e.result.accepted && e.result.code==='ok'))
  const elapsed=response.ms-request.ms
  const updated = revision === 2
  const frames=[]
  function frame(e,tool,detail,args={}) {
    const s=ticks.find(t=>t.tick>=e.tick)??ticks.at(-1)
    frames.push({type:'frame',ts:new Date(e.ms).toISOString(),tick:e.tick,tool,detail,args,
      hp:s.hp,food:s.food,pos:s.pos,held:s.held,status:'observed'})
  }
  if (scene==='glass') {
    assert.equal(changes.length,25)
    const seen=new Set()
    const order=[]
    for (const parity of [1,0]) for (let y=183;y>=179;y--) for (let x=2;x>=-2;x--)
      if (Math.abs(x+y-181)%2===parity) order.push([x,y,3])
    if (updated) {
      const gap=changes[12].tick-changes[11].tick
      assert.ok(gap>=10 && gap<=12, 'expected 10 idle ticks')
      assert.equal(dispatch.flatMap(d=>d.args[0].chunks).filter(c=>!c.hand||c.hand==='none').reduce((n,c)=>n+c.ticks,0),10)
    }
    for(const [i,e] of changes.entries()) {
      const [x,y,z]=e.pos
      assert.ok(Math.abs(x)<=2 && Math.abs(y-181)<=2 && z===3)
      if (updated) assert.deepEqual(e.pos,order[i])
      const color=updated ? (i<12?'white':'black') : (i<13?'black':'white')
      assert.equal(e.before,'minecraft:'+color+'_stained_glass_pane')
      assert.equal(e.after,'minecraft:air')
      assert.equal(e.actor,'LiveClient')
      seen.add(e.pos.join())
      frame(e,'hand.attack',color+'  '+e.pos.join(', '),{pos:e.pos})
    }
    assert.equal(seen.size,25)
    assert.ok(changes.at(-1).tick-changes[0].tick<(updated?39:30))
  } else if (scene==='bucket') {
    if (updated) assert.ok(ticks.every(t=>t.pos[2]<1 && t.pos[1]>=181))
    const holes=['-1,179,3','1,179,3','-1,179,1','1,179,1']
    assert.equal(changes.length,24)
    for(const [i,e] of changes.entries()) {
      const n=[3,2,4,1,2,3,1,4][i%8]
      const fluid=i%4<2?'water':'lava'
      assert.equal(e.pos.join(),holes[n-1])
      assert.equal(e.before,'minecraft:'+(i%2?'air':fluid))
      assert.equal(e.after,'minecraft:'+(i%2?fluid:'air'))
      frame(e,'hand.use',(i%2?'PLACE ':'SCOOP ')+fluid+'  #'+n,{pos:e.pos})
    }
    assert.ok(changes.at(-1).tick-changes[0].tick<30)
    assert.equal(ticks.at(-1).held,'minecraft:bucket')
  } else if (scene==='buttons') {
    assert.equal(changes.length,0)
    const chunks=dispatch.flatMap(e=>e.args[0].chunks)
    if (updated) {
      assert.equal(chunks.reduce((n,c)=>n+c.ticks,0),60)
      assert.ok(elapsed>2750 && elapsed<3350)
    }
    assert.equal(chunks.length,30)
    assert.ok(chunks.every(c=>!c.hand||c.hand==='none'))
    let last=dispatch[0].tick
    const seen=new Set()
    for(const c of chunks) {
      const [x,y,z]=c.aim.pos
      assert.ok(x>=-3.5 && x<=5.5 && y>=180.5 && y<=182.5 && x%1!==0 && Number.isInteger(x+.5) && Number.isInteger(y+.5) && z===4.9375)
      const t=ticks.find(t=>t.tick>last && error(t,c.aim.pos)<0.15)
      assert.ok(t,'missing orientation '+c.aim.pos)
      last=t.tick
      seen.add(c.aim.pos.join())
      frame(t,'motion.aim','BUTTON  '+c.aim.pos.join(', '),c)
    }
    assert.equal(seen.size,30)
    assert.ok(last-dispatch[0].tick<=(updated?66:36))
  } else if (scene==='bats') {
    assert.equal(changes.length,0)
    const count=updated?10:4
    assert.equal(dispatch.filter(d=>d.method==='useBlock').length,count)
    const tracks=dispatch.filter(d=>d.method==='track')
    assert.equal(new Set(tracks.map(d=>d.args[0])).size,count)
    assert.equal(tracks.length,count)
    for(const [i,d] of dispatch.entries()) {
      if (d.method==='useBlock') {frame(d,'hand.use_block','EGG  '+d.args[0].join(', '));continue}
      const [id,n]=d.args
      assert.equal(n,updated?10:40)
      if(updated) assert.ok(Math.abs(receipts[i].ms-d.ms-500)<125)
      assert.equal(receipts[i].result.detail,'tracked')
      const window=ticks.filter(t=>t.ms>=d.ms && t.ms<receipts[i].ms)
      let near=0
      for(const t of window) {
        const bat=t.bats.find(b=>b.id===id)
        if(bat && error(t,[bat.pos[0],bat.pos[1]+.45,bat.pos[2]])<25)near++
        frame(t,'motion.track','BAT #'+id+'  '+t.yaw.toFixed(1)+'° / '+t.pitch.toFixed(1)+'°',{entityId:id})
      }
      assert.ok(window.length>=(updated?7:35) && near>=window.length/2,'insufficient tracking samples '+id+' '+near+'/'+window.length)
    }
  } else throw Error('Unknown scene')
  const result={scene,model,flowMs:elapsed,frames:frames.length,flowAttempts:of('request').filter(r=>r.name==='flow__run').length,
    firstTick:frames[0].tick,lastTick:frames.at(-1).tick}
  writeFileSync(join(dir,'trajectory.jsonl'),frames.map(f=>JSON.stringify(f)+'\n').join(''))
  writeFileSync(join(dir,'program.json'),JSON.stringify(request.args,null,2))
  writeFileSync(join(dir,'verified.json'),JSON.stringify(result,null,2))
  return result
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) console.log(verify(process.argv[2]))
