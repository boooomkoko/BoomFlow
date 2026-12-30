import {bf} from "./sdk.js";
import {viewer,boardMap} from "./map.js";
import {makeBaseline,planChanges,planKey,selectedChanges} from "./mapping.js";

const $=id=>document.getElementById(id);
const prefix="zanford_capture_quick_drc_";
const element=(tag,text,cls)=>{
 const n=document.createElement(tag);
 if(text!=null)n.textContent=text;
 if(cls)n.className=cls;
 return n;
};
const button=(label,fn)=>{
 const n=element("button",label);
 n.type="button";
 n.onclick=fn;
 return n;
};
const norm=v=>String(v||"").replace(/\\/g,"/").toLowerCase();
const tell=(v,error=false)=>{$("info").textContent=v;$("info").className=error?"error":""};
const report=e=>tell(e.message||String(e),true);
let tab="drc",snapshot,pcb,rows=[],chosen=new Set(),focus,locked=false,saved,log="",choices={},page=0,epoch=0;
let blocked=false;
const map=viewer($("map"),key=>{
 const p=snapshot?.all.find(v=>v.key===key);
 if(p){draw(p);void highlight(p)}
});

function refreshControls(){
 const n=chosen.size;
 $("apply").textContent="复核所选 ("+n+")";
 $("apply").disabled=locked||!n||blocked;
 for(const name of ["online","bp","op","flags","native"]){
   const value=name==="online"?snapshot?.online:name==="bp"?snapshot?.batchPins:name==="op"?snapshot?.onlinePins:1;
   $(name).disabled=locked||!snapshot||value===-1||blocked;
 }
}
async function task(fn){
 if(locked)return;
 locked=true;refreshControls();
 for(const el of document.querySelectorAll("nav,section,main,.tools,header"))el.inert=true;
 try{await fn()}catch(e){report(e)}
 finally{
  locked=false;
  for(const el of document.querySelectorAll("nav,section,main,.tools,header"))el.inert=false;
  refreshControls();
 }
}
function ask(title,changes,notice){
 $("title").textContent=title;
 $("changes").textContent=changes.join("\n");
 $("notice").textContent=notice;
 const d=$("confirm");
 return new Promise(resolve=>{
   d.returnValue="";
   d.onclose=()=>resolve(d.returnValue==="ok");
   $("accept").onclick=()=>d.close("ok");
   $("cancel").onclick=()=>d.close("no");
   d.showModal();
 });
}
async function invoke(id,args={}){
 const result=await bf.command.invoke(prefix+id,args,{timeoutMs:65000});
 if(result.sessionBlocked || /unknown|partial|running/i.test(result.status)){
   blocked=true;
   throw Error("状态未确认，请在宿主核对操作记录，禁止重复提交。"+(result.operationId||""));
 }
 if(!/committed|success|^ok$/i.test(result.status))throw Error(result.status||"命令未完成");
 const r=result.response;
 if(r?.ok===false)throw Error(r.error?.message||r.code);
 return r?.ok===true&&Object.hasOwn(r,"data")?r.data:r;
}
async function capture(){
 const s=await bf.ir.getSchematic(["projectMeta","pages","parts"]);
 const ir=s.ir||s;
 if(!ir.designIdentity||ir.complete===false||!Array.isArray(ir.parts))throw Error("需要完整的 Capture 工程。");
 const raw=await invoke("scan");
 if(!raw?.path || !Array.isArray(raw.parts)||!Array.isArray(raw.sheets)||
   norm(raw.path)!==norm(ir.projectMeta?.dsnPath||ir.designIdentity))throw Error("工程已切换或连接不完整，请重新读取。");
 const keys=new Map(ir.parts.map(p=>[JSON.stringify([String(p.objectId),String(p.occId||""),p.pageName]),p]));
 if(keys.size!==raw.parts.length)throw Error("工程对象数量已变化，请重新读取。");
 const sheets=raw.sheets.map(s=>({...s,parts:[],incomplete:0}));
 const all=raw.parts.map(row=>{
   const p=keys.get(JSON.stringify([String(row.objectId),String(row.occId||""),row.pageName]));
   if(!p || p.refdes!==row.refdes || (p.value||"")!==row.value || (p.footprint||"")!==row.footprint)throw Error("器件信息发生变化，请重新读取。");
   const i=sheets.findIndex(s=>s.schematicName===row.schematicName&&s.rawPageName===row.rawPageName);
   if(i<0)throw Error("原理图页与实例不一致。");
   const part={...row,ref:row.refdes,key:p.objectKey,page:i};
   sheets[i].parts.push(part);
   sheets[i].incomplete+=row.incomplete;
   return part;
 });
 return {...raw,all,sheets,identity:ir.designIdentity,session:ir.sessionId,epoch:ir.documentEpoch};
}
function identity(s){
 return JSON.stringify([s.identity,s.session,s.epoch,s.all.map(p=>[p.key,p.ref,p.value,p.footprint,p.pins])]);
}
function replace(s){
 epoch++;
 snapshot=s;
 page=0;rows=[];chosen.clear();focus=null;choices={};pcb=null;
 $("count").textContent=s.sheets.length+" 页 · "+s.all.length+" 个器件";
 $("online").checked=s.online===1;
 $("sheet").replaceChildren();
 const groups=new Map();
 for(const [i,p] of s.sheets.entries()){
  if(!groups.has(p.schematicName)){
    const g=element("optgroup");g.label=p.schematicName;groups.set(p.schematicName,g);$("sheet").append(g)
  }
  groups.get(p.schematicName).append(new Option(p.rawPageName,String(i)));
 }
 draw();render();
}
async function highlight(p,boardRef){
 const id=++epoch;
 try{
   const live=await bf.ir.getSchematic(["projectMeta"]);
   const ir=live.ir||live;
   if(!snapshot||ir.sessionId!==snapshot.session||ir.documentEpoch!==snapshot.epoch||ir.designIdentity!==snapshot.identity)
     throw Error("请回到预览工程并重新读取。");
   if(id!==epoch)return;
   await bf.view.highlight([p.key],{host:"capture",zoom:true});
   if(boardRef && id===epoch){
     const b=await bf.ir.getBoard(["components"]);
     const parts=(b.ir||b).components||[];
     const hit=parts.filter(c=>c.refdes.toUpperCase()===boardRef);
     const name=(b.ir||b).designMeta?.name;
     if(name&&norm(name).split("/").pop().replace(/\.brd$/,"")!==norm(pcb?.board).split("/").pop().replace(/\.brd$/,""))
       throw Error("板文件已切换");
     if(id===epoch&&hit.length===1)await bf.view.highlight([hit[0].objectKey],{host:"allegro",zoom:true});
   }
 }catch(e){if(id===epoch)report(e)}
}
function draw(p,pin,c){
 if(!snapshot)return;
 if(p)page=p.page;
 $("sheet").value=String(page);
 const sheet=snapshot.sheets[page];
 const detail=$("detail");
 detail.replaceChildren(element("strong",p?p.ref+" · "+p.value:sheet?.rawPageName||"未选择页面"));
 if(p){
   detail.append(element("small",[p.hierPath,p.origin?.join(", ")].filter(Boolean).join(" · ")),
    button(c?"双端定位":"定位",()=>highlight(p,c?.ref.toUpperCase())));
 }
 map.show(sheet,p,pin);
 boardMap($("pcb"),pcb,c);
 $("fields").replaceChildren();
 if(p&&c){
   const values=new Map(c.pins);
   const props=[["字段","Capture","Allegro"],["位号",p.ref,c.ref],["PCB Footprint",p.footprint,c.footprint],
    ["Value",p.value,c.value],["PART_NAME",p.partName,c.partName],["ID",p.occId,c.uid]];
   for(const n of p.pins){props.push(["引脚 "+n.number,n.net,values.get(n.number)??"缺失"]);values.delete(n.number)}
   for(const [n,v] of values)props.push(["引脚 "+n,"缺失",v]);
   for(const [name,a,b] of props){
     const row=element("div",null,"grid");
     for(const v of [name,a,b])row.append(element("span",v||"—"));
     if(a!==b&&name!=="字段"&&name!=="ID") row.classList.add(name==="位号"?"change":"error");
     $("fields").append(row)
   }
 }
}
function choose(r,locate=true){
 focus=r;
 const p=r.part;
 if(r.sheet!==undefined)page=r.sheet;
 const c=tab==="back"&&r.newRefdes?pcb.parts.find(v=>v.ref.toUpperCase()===r.newRefdes):null;
 draw(p,r.pin,c);
 if(tab==="back"&&r.candidates?.length){
   const select=element("select");select.setAttribute("aria-label","板端候选");
   select.append(new Option("选择板端候选",""));
   for(const ref of r.candidates){
     const b=pcb.parts.find(i=>i.ref.toUpperCase()===ref);
     select.append(new Option([ref,b.footprint,b.value].join(" · "),ref));
   }
   select.value=r.newRefdes||"";
   select.onchange=()=>{
     choices[r.objectKey]=select.value;
     chosen.delete(r.objectKey);
     updateDiff();
     choose(rows.find(t=>t.objectKey===r.objectKey));
     render();
   };
   $("detail").append(select)
 }
 if(r.conflict==="封装不一致")void bf.ui.toast("warning","封装不一致，已阻止反标",r.footprint+" → "+r.boardFootprint).catch(report);
 if(p&&locate)void highlight(p,c?.ref.toUpperCase());
}
function render(){
 const list=$("list");list.replaceChildren();
 const q=$("filter").value.trim().toLowerCase();
 const editing=tab!=="drc";
 $("apply").hidden=$("none").hidden=$("onlyBox").hidden=!editing;
 for(const row of rows){
   if(editing&&$("only").checked&&!row.conflict&&!row.review&&row.refdes===row.newRefdes)continue;
   if(q&&![row.label,row.detail,row.page,row.refdes,row.newRefdes,row.footprint,row.value,row.conflict,row.review].join(" ").toLowerCase().includes(q))continue;
   const item=element("div",null,"row"+(focus===row?" picked":""));
   const key=row.objectKey;
   const check=element("input");check.type="checkbox";check.checked=chosen.has(key);
   check.disabled=!!row.conflict||!row.newRefdes||row.refdes===row.newRefdes;
   check.setAttribute("aria-label","选择 "+row.refdes);
   check.onchange=()=>{if(check.checked)chosen.add(key);else chosen.delete(key);refreshControls()};
   if(editing)item.append(check);
   const pick=button("",()=>{choose(row);for(const el of list.children)el.classList.toggle("picked",el===item)});
   const label=editing?row.refdes+" → "+(row.newRefdes||"?"):row.label;
   const state=row.conflict||row.review||row.detail||(row.refdes===row.newRefdes?"一致":"可写回");
   const cls=row.severity==="error"||row.conflict==="封装不一致"?"error":row.conflict||row.severity==="warning"?"warn":row.review?"review":row.refdes!==row.newRefdes?"change":"good";
   pick.append(element("b",label),element("span",state,cls),element("small",row.page||row.part?.pageName||""));
   item.append(pick);
   if(tab==="refs"||tab==="pages"){
    const edit=element("input");edit.type="text";edit.value=row.newRefdes;
    edit.setAttribute("aria-label","目标 "+row.refdes);
    edit.oninput=()=>{
      row.newRefdes=edit.value.trim();check.disabled=!row.newRefdes||row.newRefdes===row.refdes;
      check.checked=!check.disabled;
      if(check.checked)chosen.add(key);else chosen.delete(key);
      pick.firstChild.textContent=row.refdes+" → "+row.newRefdes;
      pick.children[1].textContent=check.disabled?"未变更":"手动输入";
      refreshControls()
    };
    item.append(edit);
   }
   list.append(item);
 }
 if(!list.childElementCount)list.append(element("div",q?"没有匹配项":snapshot?"没有待显示的项目":"请先读取工程","empty"));
 refreshControls();
}
async function drc(realtime){
 const s=await capture();
 const plan=await bf.command.plan(prefix+"run",{highlightErrors:false,maxRows:2000});
 if(!plan.report?.rows)throw Error("检查报告不可用");
 replace(s);
 const byKey=new Map(s.all.map(p=>[p.key,p]));
 const check=s.electrical!==0&&(realtime?s.online===1&&s.onlinePins===1:$("bp").checked);
 const missing=s.sheets.reduce((n,p)=>n+p.incomplete,0);
 if(check)for(const p of s.all){
   const open=p.pins.filter(pin=>pin.state==="open");
   for(const pin of open)rows.push({part:p,pin,refdes:p.ref,label:p.ref+"."+pin.number+" · 引脚未连接",severity:"error",
     detail:(open.length>1&&open.length===p.pins.length?"整颗器件悬空 · ":"")+"未标 NC · "+pin.pos.join(", ")});
 }
 const n=rows.length;
 for(const r of plan.report.rows)rows.push({...r,part:byKey.get(r.objectKey),label:r.refdes+" · "+r.ruleLabel});
 if(rows.length)choose(rows[0],false);
 tell((realtime?"实时":"批量")+" · 未连接引脚 "+(check?n:"未检查")+" · 属性问题 "+plan.report.summary.totalIssues+
    (missing?" · "+missing+" 件引脚读取不完整":"")+" · 完整报告请在 Capture 中运行",!!missing);
 render();
}
function integer(id,max=999999){
 const n=$(id).valueAsNumber;
 if(!Number.isInteger(n)||n<Number($(id).min)||n>max)throw Error("编号参数超出范围");
 return n;
}
function numberPlan(){
 const s=snapshot,start=integer("start"),step=integer("step"),used=new Map(),group=new Map();
 const mode=$("order").value,onlyQ=$("onlyQ").checked;
 const taken=onlyQ?new Set(s.all.filter(p=>!p.ref.includes("?")).map(p=>p.ref.toUpperCase())):new Set();
 rows=s.all.map(p=>{
   const match=/^([a-z_]+)[0-9?]+$/i.exec(p.ref);
   const g=mode==="all"?"all":mode==="sheet"?p.pageName:p.hierPath||p.schematicName;
   if(!group.has(g))group.set(g,group.size);
   const key=g+"|"+match?.[1].toUpperCase();
   let next=p.ref;
   if(match&&(!onlyQ||p.ref.includes("?"))){
     let n=used.get(key)??0,cand;
     do{cand=match[1].toUpperCase()+(start+step*group.get(g)+n);n++}while(taken.has(cand));
     used.set(key,n);taken.add(cand);
     next=cand;
   }
   return {part:p,objectKey:p.key,refdes:p.ref,newRefdes:next,conflict:match?"":"位号前缀缺失或多单元，需在 Capture 处理"};
 });
}
function pagePlan(){
 const count=new Map(),start=integer("first"),digits=integer("digits",5);
 rows=snapshot.sheets.map((s,i)=>{
   const key=$("pageMode").value==="all"?"all":s.schematicName;
   const n=count.get(key)??start;count.set(key,n+1);
   return {objectKey:String(i),sheet:i,refdes:s.rawPageName,page:s.schematicName,newRefdes:String(n).padStart(digits,"0")+"_"+s.rawPageName.replace(/^\d+[_ -]+/,"")};
 });
}
function preselect(){
 chosen=new Set(rows.filter(r=>!r.conflict&&!r.review&&r.newRefdes&&r.newRefdes!==r.refdes).map(r=>r.objectKey));
 render();
}
function calc(s,b){
 return planChanges(s,b,$("mode").value,saved,log,choices);
}
function updateDiff(){
 const lookup=new Map(snapshot.all.map(p=>["occ:"+p.occId,p]));
 rows=calc(snapshot,pcb).map(r=>({...r,part:lookup.get(r.objectKey)}));
 const rank=r=>r.conflict==="封装不一致"?0:r.review?1:r.newRefdes!==r.refdes&&!r.conflict?2:r.conflict?3:4;
 rows.sort((a,b)=>rank(a)-rank(b));
}
async function diff(){
 const mode=$("mode").value;
 if(mode==="log"&&!log)throw Error("先选择改号记录");
 replace(await capture());pcb=await invoke("board");
 const rawSaved=await bf.storage.get("before");
 saved=rawSaved&&typeof rawSaved==="object"&&"found"in rawSaved&&"value"in rawSaved?(rawSaved.found?rawSaved.value:null):rawSaved;
 updateDiff();preselect();
 if(rows.length)choose(rows[0],false);
 const count=rows.filter(r=>r.conflict==="封装不一致").length;
 if(count)await bf.ui.toast("warning","已拦截 "+count+" 项封装不一致");
 tell(pcb.board+" · "+rows.length+" 个器件 · "+rows.filter(r=>r.conflict||r.review).length+" 项待核对 · 仅更新位号");
 render();
}
async function apply(){
 if(!chosen.size||blocked)return;
 const selected=tab==="back"?selectedChanges(rows,chosen):rows.filter(r=>chosen.has(r.objectKey));
 if(!selected.length||selected.some(r=>r.conflict))throw Error("请核对选中项");
 const lines=selected.map(r=>[r.page||r.part?.pageName,r.refdes,"→",r.newRefdes,r.review].filter(Boolean).join(" "));
 if(!await ask("复核 "+lines.length+" 项变更",lines,"请先备份并核对设计。不会保存工程。确认后页面改名直接执行，位号变更还需宿主确认。"))return;
 const live=await capture();
 if(identity(live)!==identity(snapshot))throw Error("工程已变更，请重新生成预览");
 if(tab==="back"){
   const fresh=await invoke("board");
   if(fresh.board!==pcb.board||planKey(calc(live,fresh))!==planKey(calc(snapshot,pcb)))throw Error("板端发生变化，请重新预览");
 }
 if(tab==="pages"){
   const changes=selected.map(r=>({folder:r.page,old:r.refdes,next:r.newRefdes}));
   blocked=true;
   await invoke("rename",{path:snapshot.path,changes:JSON.stringify(changes)});
 }else{
   const changes=selected.map(r=>({key:r.part.key,old:r.part.ref,next:r.newRefdes,footprint:r.part.footprint,value:r.part.value}));
   const plan=await bf.command.plan(prefix+"refs",{design:snapshot.identity,changes});
   if(!plan.planId||plan.operations?.length!==changes.length)throw Error("写回计划不完整");
   blocked=true;
   const res=await bf.command.requestApply(plan.planId,{timeoutMs:180000});
   if(!res.approved){blocked=false;tell("已取消");return}
   if(!/^(committed|success|applied)$/i.test(res.status)){blocked=true;throw Error("请核对宿主执行状态 "+res.status)}
 }
 blocked=true;
 const fresh=await capture();
 for(const r of selected){
   const ok=tab==="pages"?fresh.sheets.some(p=>p.schematicName===r.page&&p.rawPageName===r.newRefdes):
     fresh.all.some(p=>p.key===r.part.key&&p.ref.toUpperCase()===r.newRefdes.toUpperCase());
   if(!ok)throw Error("回读不一致，请在 Capture 核查，不要重复提交");
 }
 blocked=false;replace(fresh);tell("已确认 "+lines.length+" 项变更，请在 Capture 核对后保存");
}
function command(id,fn){$(id).onclick=()=>task(fn)}
function switchTo(name){
 tab=name;epoch++;rows=[];chosen.clear();focus=null;
 for(const n of document.querySelectorAll("[data-tab]")){
  n.setAttribute("aria-pressed",String(n.dataset.tab===tab));$(n.dataset.tab).hidden=n.dataset.tab!==tab;
 }
 $("filter").value="";$("only").checked=false;
 draw();render();tell(name==="back"?"选择反标来源，生成逐项差异。":"读取当前设计，或生成本页预览。")
}
for(const n of document.querySelectorAll("[data-tab]"))n.onclick=()=>switchTo(n.dataset.tab);
command("read",async()=>{replace(await capture());tell("已读取当前工程。修改编号前请先保存基准。")});
command("batch",()=>drc(false));
command("number",async()=>{replace(await capture());numberPlan();preselect();tell("按当前页序生成位号。占用、重号或前缀变化会阻止提交。")});
command("pagePlan",async()=>{replace(await capture());pagePlan();preselect();tell("只重命名勾选的物理页，复用页面影响全部通道。")});
command("diff",diff);
command("apply",apply);
command("baseline",async()=>{
 const s=await capture(),b=await invoke("board"),base=makeBaseline(s,b);
 if(await ask("覆盖当前插件的基准快照？",[b.board,base.links.length+" 个对应项"],"仅在两端位号仍同步时保存。改号后请读取原有基准。")){
  await bf.storage.set("before",base);$("mode").value="baseline";switchTo("back");tell("已保存 "+base.links.length+" 项")
 }
});
command("log",async()=>{
 const r=await bf.dialog.openFile({readContent:true,encoding:"utf8",filters:[{name:"位号变更",extensions:["log","txt","csv","swp"]}]});
 if(!r.canceled&&r.files.length){log=r.files[0].content||"";$("mode").value="log";switchTo("back");tell(r.files[0].name)}
});
$("mode").onchange=()=>switchTo("back");
$("online").onchange=()=>task(async()=>{
 const flag=Number($("online").checked);$("online").checked=snapshot.online===1;
 if(await ask("设置实时 DRC",[flag?"开启":"关闭"],"同步到当前 Capture 的 Online DRC 设置。")){
   await invoke("config",{path:snapshot.path,action:"flags",online:String(flag)});
   await drc(true)
 }
});
command("flags",async()=>{
 if(await ask("同步未连接引脚规则",["批量 "+$("bp").checked,"实时 "+$("op").checked],"仅修改当前 Capture 的这两项设置。")){
   await invoke("config",{path:snapshot.path,action:"flags",batchPins:Number($("bp").checked).toString(),onlinePins:Number($("op").checked).toString()});
   await drc(false)
 }
});
command("native",async()=>{await invoke("config",{path:snapshot.path,action:"dialog"});tell("请在 Capture 中确认规则并点击 Run。")});
$("sheet").onchange=()=>{page=Number($("sheet").value);draw()};
$("plus").onclick=()=>map.zoom(.75);$("minus").onclick=()=>map.zoom(1.333);$("fit").onclick=map.fit;
$("filter").oninput=render;$("only").onchange=render;$("none").onclick=()=>{chosen.clear();render()};
document.addEventListener("keydown",e=>{
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="f"){e.preventDefault();$("filter").focus()}
 if(!locked&&snapshot&&["PageDown","PageUp"].includes(e.key)){
   e.preventDefault();page=Math.max(0,Math.min(snapshot.sheets.length-1,page+(e.key==="PageDown"?1:-1)));draw();
 }
});
render();
bf.ready().then(()=>{
 let timer;
 bf.eda.onEvent(e=>{
   if(!/capture.*(modified|changed|updated)/i.test(e.event)||/selection|hover/i.test(e.event))return;
   clearTimeout(timer);
   timer=setTimeout(()=>{if(!locked&&!blocked&&tab==="drc"&&snapshot?.online===1)void task(()=>drc(true))},650)
 })
}).catch(report);
