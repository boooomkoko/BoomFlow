// Write plans only. The host owns confirmation, backup, apply and reconciliation.
module.exports = { plan: function (ctx) {
  const args = ctx.args || {}, ir=ctx.ir || {}, parts=ir.parts || [];
  if (!args.design || args.design !== ir.designIdentity || ir.complete===false || !parts.length)
    throw Error("Wrong or incomplete Capture design");
  if (!Array.isArray(args.changes) || !args.changes.length) throw Error("No selected changes");
  const byKey=new Map(parts.map(p=>[p.objectKey,p])), chosen=new Map(), ops=[];
  for(const c of args.changes) {
    const p=byKey.get(c.key);
    if (!p || !c.key || chosen.has(c.key) || p.refdes!==c.old ||
       (p.footprint||"")!==c.footprint || (p.value||"")!==c.value) throw Error("Stale or duplicate reference");
    const a=/^([a-z_]+)[0-9?]+$/i.exec(c.old), b=/^([a-z_]+)\d+$/i.exec(c.next);
    if(!a||!b||a[1].toUpperCase()!==b[1].toUpperCase()) throw Error("Invalid reference or prefix");
    const prop="Part Reference", override=p.occOverrides||{};
    const useOcc=!!(p.isReusedSchematic||p.occCount>1||Object.prototype.hasOwnProperty.call(override,prop)||p.propSources?.[prop]==="occurrence");
    if(useOcc&&!p.occId) throw Error("Missing occurrence");
    const old=(useOcc?override:p.instanceProps||{})[prop];
    if(old!=null&&old!==c.old) throw Error("Reference changed");
    if((p.readOnlyProps||[]).includes(prop))throw Error("Reference is read only");
    chosen.set(c.key,c.next);
    ops.push({op:"setPartProp.v1",objectKey:c.key,targetScope:useOcc?"occurrence":"instance",
      propName:prop,expectExists:old!=null,expectValue:old==null?null:old,newValue:c.next});
  }
  const targets=new Set();
  for(const p of parts) {
    const ref=(chosen.get(p.objectKey)||p.refdes||"").toUpperCase();
    if(!ref||ref.includes("?")) continue;
    if(targets.has(ref))throw Error("Reference occupied: "+ref);
    targets.add(ref);
  }
  return {summary:"Update "+ops.length+" Capture references",operations:ops,report:{count:ops.length}};
}};
