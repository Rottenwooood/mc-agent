import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync, openSync, closeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { withArena, set, until } from '../../tests/live/arena.mjs'
import { verify } from './verify.mjs'
import { prompt, scenes } from './prompts.mjs'

const model = 'deepseek/deepseek-flash#high'
const [scene] = process.argv.slice(2)
if (!scenes.includes(scene) || !process.argv.includes('--isolated-live-fixture')) {
  throw Error('Choose glass, buttons, bats or bucket and --isolated-live-fixture')
}
if (['MC_PORT','MC_HOST','MCAGENT_OBSERVER','MCAGENT_CONTROL_HOST','MCAGENT_CONTROL_PORT'].some(k=>process.env[k])) {
  throw Error('Only the default isolated loopback fixture is supported')
}
const display = process.env.MCAGENT_DISPLAY ?? ':97'
const out = resolve('diffs/tas-rehearsal', scene + '-' + Date.now())
mkdirSync(out, {recursive:true})
console.log(out)
const save = (file, data) => writeFileSync(join(out,file), data)
const jsonl = rows => rows.map(r=>JSON.stringify(r)+'\n').join('')
const holes = [[-1,179,3],[1,179,3],[-1,179,1],[1,179,1]]
async function prepare(a) {
  if (a.username !== 'LiveClient') throw Error('Dedicated fixture player required')
  await a.reset()
  await a.commands('gamerule announceAdvancements false',
    'advancement grant LiveClient only minecraft:story/lava_bucket', 'fill -5 178 0 5 178 5 minecraft:air','fill -5 179 0 5 179 5 minecraft:stone',
    'kill @e[type=minecraft:bat]', 'gamemode creative LiveClient')
  if (scene === 'glass') {
    const cells = []
    for(let y=-2;y<=2;y++) for(let x=-2;x<=2;x++)
      cells.push(set([x,181+y,3], (x+y)%2 ? 'white_stained_glass_pane' : 'black_stained_glass_pane'))
    await a.commands('fill -3 179 1 3 179 2 air','fill -3 178 3 3 184 3 oak_planks', ...cells)
  } else if (scene === 'buttons') {
    await a.commands('fill -4 180 5 5 182 5 yellow_concrete',
      'fill -4 180 4 5 182 4 polished_blackstone_button[face=wall,facing=north]')
  } else if (scene === 'bucket') {
    await a.commands('recipe give LiveClient *', 'fill -2 178 0 2 179 4 dirt', ...holes.map((p,i)=>set(p,['air','air','water','lava'][i])),
      'setblock 0 180 0 stone','tp LiveClient 0.5 181 0.5 0 53', 'gamemode survival LiveClient', a.equip('hotbar.0','minecraft:bucket'))
  } else {
    await a.commands('fill -6 180 -6 6 185 6 glass hollow','fill -5 180 -5 5 184 5 air',
      a.equip('hotbar.0','minecraft:bat_spawn_egg'))
  }
  await a.call('body__hand','select',{slot:0})
  await a.call('body__motion','aim',{target:{yaw:0,pitch:scene==='bucket'?53:0}})
  await until(()=>a.store.self.value.gameMode === (scene==='bucket'?'survival':'creative'),'game mode')
  await wait(700)
}

async function agent(a) {
  const configDir = join(a.dir,'config')
  mkdirSync(join(configDir,'opencode'),{recursive:true})
  const permissions = ['shell','bash','read','write','edit','glob','grep','webfetch','websearch','task'].map(action=>({action,effect:'deny',resource:'*'}))
  permissions.push({action:'*',effect:'allow',resource:'*'})
  const config = {default_agent:'mc-agent',agents:{'mc-agent':{mode:'primary',description:'Minecraft rehearsal',permissions,
    system:'You are a Minecraft player. Use only mc-agent MCP via tools["mc-agent"]. Follow the one challenge. No other tools or commands.'}},
    mcp:{'mc-agent':{type:'local',enabled:true,command:[process.execPath,resolve('apps/agent/dist/main-bridge.js')]}}}
  writeFileSync(join(configDir,'opencode','opencode.json'),JSON.stringify(config))
  const message=prompt(scene)
  save('prompt.txt',message)
  const env={...process.env,XDG_CONFIG_HOME:configDir,MCAGENT_SOCK:join(a.dir,'mcp.sock'),MCAGENT_SPAWN:'0'}
  const child=spawn('opencode',['run','--standalone','--print-logs','--auto','--agent','mc-agent','--model',model,'--format','json',message],
    {cwd:a.dir,env,stdio:['ignore','pipe','pipe']})
  let log='',err=''
  child.stdout.setEncoding('utf8').on('data',b=>{log+=b;save('opencode.jsonl',log)})
  child.stderr.setEncoding('utf8').on('data',b=>{err+=b;save('opencode.log',err)})
  const timer=setTimeout(()=>child.kill('SIGTERM'),180000)
  try {
    const [code]=await once(child,'close')
    save('opencode.jsonl',log)
    save('opencode.log',err)
    return code
  } finally {clearTimeout(timer)}
}

await withArena('client-mod',async a=>{
  await prepare(a)
  await a.bridge()
  const data=[]
  const add=(kind, fields)=>data.push({kind,ms:Date.now(),tick:a.store.serverTick,...fields})
  const orig=a.runtime.call.bind(a.runtime)
  a.runtime.call=async(name,args,client)=>{
    add('request',{name,args})
    console.log('MCP',name)
    if (!['obs__look','flow__run'].includes(name) || args.async || /body\.session\./.test(JSON.stringify(args))) {
      return {effectStatus:'fail',reasonDetail:'Only synchronous flow__run and obs__look'}
    }
    const cue = note => a.operator.session.command('playsound minecraft:block.note_block.'+note+' master LiveClient ~ ~ ~ 0.65 1 0.45')
    if (scene==='buttons' && name==='flow__run') await cue('pling')
    const result=await orig(name,args,client)
    if (scene==='buttons' && name==='flow__run') await cue('bell')
    add('response',{name,effect:result.effectStatus,control:result.controlStatus,detail:result.reasonDetail,trace:result.trace})
    console.log(result.effectStatus,result.reasonDetail?.slice(0,220))
    return result
  }
  for (const [port,method] of [['motion','stream'],['motion','track'],['hand','useBlock'],['hand','hold'],['motion','aim']]) {
    const original=a.body[port][method].bind(a.body[port])
    a.body[port][method]=async(...args)=>{
      add('dispatch',{method,args:args.slice(0,method==='stream'?1:2)})
      const result=await original(...args)
      add('receipt',{method,result})
      return result
    }
  }
  const detach=[
    a.runtime.eventBus.on('block_changed',e=>add('block',{tick:e.tick,pos:e.pos,before:e.before.id,after:e.after.id,actor:e.actor})),
    a.runtime.eventBus.on('self_tick',({self:s,tick})=>add('tick',{tick,pos:s.pos,yaw:s.yaw,pitch:s.pitch,hp:s.hp,food:s.food,
      held:s.mainHand?.item,bats:a.store.entityList().filter(e=>e.type==='minecraft:bat').map(e=>({id:e.id,pos:e.pos}))}))
  ]
  const fd=openSync(join(out,'ffmpeg.log'),'w')
  const rec=spawn('ffmpeg',['-hide_banner','-thread_queue_size','256','-f','x11grab','-draw_mouse','0','-framerate','60','-video_size','1920x1080','-i',display,
    '-thread_queue_size','512','-f','pulse','-ar','48000','-ac','2','-i','mc_rehearsal_'+display.slice(1)+'.monitor',
    '-c:a','aac','-b:a','192k','-af','aresample=async=1:first_pts=0',
    '-c:v','libx264','-preset','superfast','-crf','18','-pix_fmt','yuv420p','-r','60',join(out,'raw.mp4')],{stdio:['pipe','ignore',fd]})
  closeSync(fd)
  const done=once(rec,'close')
  try {
    await wait(800)
    if(rec.exitCode!==null) throw Error('Recording failed')
    const code=await agent(a)
    if (scene==='bucket') await a.body.motion.aim({yaw:0,pitch:53})
    await wait(1000)
    console.log({code,requests:data.filter(r=>r.kind==='request').map(r=>r.name),responses:data.filter(r=>r.kind==='response').map(r=>[r.effect,r.detail?.slice(0,180)]),changes:data.filter(r=>r.kind==='block').length})
    save('run.json',JSON.stringify({scene,model,code,revision:2}))
    if(code!==0 || !data.some(r=>r.kind==='dispatch'))process.exitCode=1
  } finally {
    detach.forEach(f=>f())
    save('events.jsonl',jsonl(data))
    if(rec.exitCode===null)rec.stdin.end('q')
    if((await done)[0]!==0)throw Error('ffmpeg failed')
  }
  console.log(verify(out))
})
