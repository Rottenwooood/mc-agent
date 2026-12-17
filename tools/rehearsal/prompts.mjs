const common = `你只控制 Minecraft 玩家 LiveClient，场地、物品已准备好。只调用 mc-agent 的 obs__look、flow__run。禁止命令、移动和修改场地。先 obs__look({detail:"brief"})，然后一次 flow__run({program:{steps:[...]}}) 实时完成任务。只在程序被拒绝且尚未动作时修正重试。结束后简短汇报，controlOnly 返回 no_op 也不要重复执行。
Flow AST 语法示例（仅示范看一个位置）：{"program":{"steps":[{"op":"let","name":"point","value":[1,180,2]},{"op":"call","action":"body.motion.aim","args":{"target":{"pos":{"var":"point"}}}}]}}
表达式 {"var":"x.pos"}，{"op":"vec_add","args":[向量,向量]}，{"op":"map","source":列表表达式,"as":"x","expr":表达式}，{"op":"shuffle","args":[列表表达式,整数种子]}，种子可取 {"query":{"kind":"self","field":"tick"}}。普通数组与对象可嵌入表达式。{"query":{"kind":"exposed_blocks","match":{"id":"minecraft:oak_log"},"radius":10}} 返回带 pos 整数格坐标的对象列表。
高速执行用 call 的 action="body.motion.stream"，args 含 streamId 字符串及 chunks 数组表达式。每个 chunk 示例 {"ticks":1,"keys":{},"aim":{"pos":[1.5,180.5,2.5]}}，pos 为绝对世界浮点。可选 hand:"attack" 或 "use"，press:true 每段单击一次。每批最多 80 tick。无需逐次调用 MCP。`

const goals = {
  glass: '创造模式，唯一目标：竖墙先白色全部打完，停顿整整0.5秒，再打完黑色。两种颜色都严格逐行从上到下，每行从屏幕左到右。你正朝南，屏幕左边是较大的 X，所以先按 Y 降序，同 Y 按 X 降序。可用 {"op":"sort_by","source":列表,"as":"b","expr":排序键表达式,"order":"desc"}，键为 y*100+x，点路径 b.pos.1 是 y，b.pos.0 是 x。保留木框和其他方块。分别查询 black_stained_glass_pane 13 块和 white_stained_glass_pane 12 块，瞄准格中心。可在同一程序用三次 stream，同 streamId，前两批 holdTail:true，第三批收尾。中间一批只有 ticks:10,keys:{} 空等，不攻击。其他两批每 tick 一块。',
  buttons: '创造模式。正前方黄色混凝土墙上有30个深色磨制黑石按钮 polished_blackstone_button。随机排列30个按钮，每个准星停留2 tick，恰好60 tick即3秒，全部看一遍，不点、不打。使用 shuffle，按钮朝北，瞄准其格坐标加 [0.5,0.5,0.9375]。',
  bats: '创造模式。手里是蝙蝠刷怪蛋。先用 body.hand.use_block（参数为 pos 和 face）在地面 共十个格子（x 从 -2 到 2，y=179，z 分别为 2 和 3） 的 up 面各放一只蝙蝠。全部生成后先调用 watch.await（args 仅 maxTicks:20）让它们飞散，随后用 {"query":{"kind":"entities","filter":{"type":"minecraft:bat","radius":24}}} 获取蝙蝠，shuffle 后用 {"op":"for_each","source":列表表达式,"as":"b","body":[...]} 逐只调用 body.motion.track (args: entityId 取 b.id，ticks:10，aimMode:"center")。随机顺序追踪十只各0.5秒，必须十只不同的蝙蝠，不攻击。',
  bucket: '生存模式，玩家固定站在四坑北侧外的一格高台上 [0.5,181,0.5]，手中只有一个空桶。四个洞 1=(-1,179,3) 2=(1,179,3) 3=(-1,179,1) 4=(1,179,1)。水在3，熔岩在4。按水→2，熔岩→1，水→3，熔岩→4 的顺序连续循环三轮。每次搬运分别先取后倒，不能走动。每 tick 使用一次桶，取和倒都瞄准坑内略低于坑口的浮点坐标（x+0.5，y=179.92，z+0.5，向下射线命中流体或坑内壁），切勿瞄准坑底或半高，用单个 stream、hand use、press true。'
}
export const scenes = Object.keys(goals)
export function prompt(scene) {
  if (!Object.hasOwn(goals, scene)) throw Error('Unknown scene')
  return common + '\n' + goals[scene]
}
