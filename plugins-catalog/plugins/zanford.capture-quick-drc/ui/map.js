function node(tag,attrs,txt){
 const n=document.createElementNS("http://www.w3.org/2000/svg",tag);
 for(const [name,value] of Object.entries(attrs)) n.setAttribute(name,value);
 if(txt!=null)n.textContent=txt;
 return n;
}
function box(points,pad){
 let x=Infinity,y=Infinity,r=-Infinity,b=-Infinity;
 for(const p of points)if(p){x=Math.min(x,p[0]);y=Math.min(y,p[1]);r=Math.max(r,p[0]);b=Math.max(b,p[1]);}
 return isFinite(x)?[x-pad,y-pad,r-x+2*pad,b-y+2*pad]:[0,0,500,350]
}
export function viewer(el,locate){
 const svg=node("svg",{"aria-label":"原理图器件与导线"});
 let camera,whole,drag;
 el.replaceChildren(svg);
 function set(c){camera=c;svg.setAttribute("viewBox",c.join(" "))}
 function point(e){
  const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());return [p.x,p.y];
 }
 function zoom(factor,at){
  if(!camera)return;
  const [x,y,w,h]=camera,[a,b]=at||[x+w/2,y+h/2];
  if(w*factor<8||w*factor>100000)return;
  set([a+(x-a)*factor,b+(y-b)*factor,w*factor,h*factor])
 }
 function fit(){if(whole)set(whole)}
 el.addEventListener("wheel",e=>{if(!camera)return;e.preventDefault();zoom(Math.exp(Math.max(-.45,Math.min(.45,e.deltaY*.003))),point(e))},{passive:false});
 svg.onpointerdown=e=>{el.focus();svg.setPointerCapture(e.pointerId);drag={key:e.target.closest("[data-id]")?.dataset.id,x:e.clientX,y:e.clientY,c:camera}}
 svg.onpointermove=e=>{
   if(!drag?.c)return;
   const dx=e.clientX-drag.x,dy=e.clientY-drag.y,scale=svg.getScreenCTM().a;
   if(Math.hypot(dx,dy)>3)drag.moved=true;
   if(drag.moved)set([drag.c[0]-dx/scale,drag.c[1]-dy/scale,...drag.c.slice(2)])
 }
 svg.onpointerup=()=>{const d=drag;drag=null;if(d?.key&&!d.moved)locate(d.key)}
 svg.onpointercancel=()=>drag=null;
 el.onkeydown=e=>{
   if((e.ctrlKey||e.metaKey)&&e.key==="0")fit();
   else if(["+","-","="].includes(e.key)) zoom(e.key==="-"?1.25:.8);
   else return;
   e.preventDefault()
 }
 function show(sheet,selected,pin){
   svg.replaceChildren();
   const all=[];
   for(const line of sheet?.wires||[]){
    all.push(...line);
    svg.append(node("polyline",{points:line.map(p=>p.join(",")).join(" "),stroke:"#4687eb",fill:"none","vector-effect":"non-scaling-stroke"}))
   }
   for(const p of sheet?.parts||[]){
     if(!p.origin)continue;
     const points=p.pins.map(k=>k.pos);
     if(!points.length)points.push(p.origin);
     all.push(...points);
     const [x,y,w,h]=box(points,5),active=selected===p;
     const g=node("g",{"data-id":p.key});
     g.append(node("title",{},p.ref+" "+p.value),node("rect",{x,y,width:w,height:h,rx:2,stroke:active?"#d97706":"#9699a3",fill:active?"#ffb72844":"transparent"}));
     g.append(node("text",{x,y:y-2,"font-size":7,fill:"currentColor"},p.ref));
     if(active)g.append(node("text",{x,y:y+h+8,"font-size":6,fill:"currentColor"},p.value));
     for(const k of p.pins){
       const dot=node("circle",{cx:k.pos[0],cy:k.pos[1],r:pin===k?5:2,fill:k.state==="open"?"#ed394f":k.state==="nc"?"#9a9a9a":"#4388ec"});
       dot.append(node("title",{},k.number+" "+(k.net||k.state)));g.append(dot)
     }
     svg.append(g)
   }
   whole=box(all,32);
   set(selected?.origin?box([selected.origin,...selected.pins.map(k=>k.pos)],42):whole);
   if(!all.length)svg.append(node("text",{x:16,y:40,fill:"currentColor"},"当前页无可用图形"))
 }
 return {show,zoom,fit}
}
export function boardMap(el,board,p){
 el.hidden=!p;el.replaceChildren();if(!p)return;
 const label=document.createElement("small"),pos=p.place;
 if(!pos){label.textContent=p.ref+" · 无放置坐标";el.append(label);return}
 const pad=String(board.units).toLowerCase().includes("mil")?45:1.2;
 const frame=box([[pos.x,-pos.y],...(p.pads||[]).flatMap(([,x,y,w,h])=>[[x-w/2,-y-h/2],[x+w/2,-y+h/2]])],pad);
 const svg=node("svg",{viewBox:frame.join(" "),"aria-label":"PCB 焊盘位置"});
 for(const c of [...board.parts.filter(c=>c!==p&&c.place?.side===pos.side),p]){
   for(const [num,x,y,w,h] of c.pads||[]){
     svg.append(node("rect",{x:x-w/2,y:-y-h/2,width:w,height:h,fill:c===p?"#fbd14a":"#405069"}));
     if(c===p)svg.append(node("text",{x,y:-y,"font-size":Math.min(w,h)*.5,"text-anchor":"middle","dominant-baseline":"middle"},num))
   }
 }
 label.textContent=[p.ref,pos.side,pos.angle+"°",pos.x+" / "+pos.y+" "+board.units].join(" · ");
 el.append(svg,label)
}
