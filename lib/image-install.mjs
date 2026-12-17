import { readFile, writeFile, mkdir, stat, unlink, rename } from "node:fs/promises";
import { basename, join, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { hostCLI } from "./codex.mjs";
import { isImage } from "./image-tools.mjs";

const service="zapi-images";
export const entry=fileURLToPath(new URL("./image-mcp.mjs",import.meta.url));
export async function readConfig(path,fallback){
  try { return JSON.parse(await readFile(path,"utf8")); }
  catch(e){ if(e.code==="ENOENT"&&fallback!==undefined)return fallback; throw e; }
}
function owned(item,receipt) {
  return item?.name===service && item.transport==="stdio" && item.local===true &&
    item.agents?.length===1&&item.agents[0]==="codex"&&
    item.command===receipt?.command && JSON.stringify(item.args)===JSON.stringify(receipt.args) &&
    Object.keys(item).every(k=>["name","transport","command","args","agents","local","hub"].includes(k)) &&
    (!item.hub || item.hub==="direct");
}
async function optionalText(file){
  try{return await readFile(file,"utf8");}
  catch(e){if(e.code==="ENOENT")return "";throw e;}
}
export async function setupImages(input,models,enabled,signal){
  if(input?.project?.id!=="magpie"||!isAbsolute(input.directory||"")||signal?.aborted||
      models[Symbol.for("magpie.fellBack")]||models[Symbol.for("zapi.inventoryStale")])return "skipped";
  if(enabled&&!Object.keys(models).some(k=>isImage(k)&&models[k]?.capabilities?.output?.image))return "skipped";
  const dir=resolve(input.directory),local=join(dir,"zapi-connector");
  const file=join(local,"image-mcp-v1.json"),pending=file+".pending";
  const command=process.execPath;
  if(!globalThis.Bun||!isAbsolute(command)||! /^(?:magpie-)?bun(?:\.exe)?$/i.test(basename(command)))return "unsupported";
  const args=[entry,dir];
  let lock=false;
  try {
    const lib=join(dir,"library.json");
    const existing=async()=>((await readConfig(lib,{})).mcp??[]).find(m=>m.name===service);
    let saved=await readConfig(file,{});
    const current=await existing();
    // A launcher can outlive the hook. Adopt only the exact registration
    // described by our interrupted transaction, never an unrelated server.
    const interrupted=await readConfig(pending,{});
    if(interrupted.created && Date.now()-Date.parse(interrupted.created)>60000){
      if(current&&owned(current,interrupted)&&owned(current,{command,args})){
        await rename(pending,file);
        saved=interrupted;
      }else if(!current){
        await unlink(pending);
      }
    }
    if(current&&!owned(current,saved))return "custom";
    if(enabled&&current&&owned(current,{command,args})){
      if(current.hub==="direct" || !saved.needsDirect)return "installed";
      const cli=await hostCLI(dir,signal);
      if(!cli||signal?.aborted)return "unavailable";
      if(!owned(await existing(),saved))return "custom";
      await cli(["library","mcp","router",service,"direct"]);
      return (await existing())?.hub==="direct"?"installed":"unavailable";
    }
    if(enabled&&saved.command&&!current)return "disabled";
    if(!enabled&&!current)return "skipped";
    if(current&&enabled)return "moved";
    const config=join(process.env.CODEX_HOME||join(homedir(),".codex"),"config.toml");
    const content=await optionalText(config);
    if(enabled&&/zapi-images/i.test(content))return "custom";
    if(!enabled&&content.includes("zapi-images")&&!content.includes("image-mcp.mjs")&&!saved.needsDirect)return "custom";
    const cli=await hostCLI(dir,signal);
    if(!cli||!(await stat(entry)).isFile())return "unsupported";
    await mkdir(local,{recursive:true,mode:0o700});
    const rec={command,args,created:new Date().toISOString(),needsDirect:true};
    await writeFile(pending,JSON.stringify(rec),{mode:0o600,flag:"wx"});
    lock=true;
    const verify=await existing();
    if((enabled?!!verify:!owned(verify,saved))||content!==await optionalText(config)||signal?.aborted)return "custom";
    const opts=["library","mcp"];
    if(enabled){
      await cli([...opts,"add",service,command,...args,"agents=codex","--local"]).catch(()=>{});
      if(!owned(await existing(),rec)){
        lock=false; // Preserve the receipt for a late CLI completion.
        return "unavailable";
      }
      // The running gateway can still have a stale /mcp/run registry. Direct
      // starts only this service from Codex, without restarting the gateway.
      await cli([...opts,"router",service,"direct"]).catch(()=>{});
      const written=await existing();
      if(!owned(written,rec))return "custom";
      await rename(pending,file);
      lock=false;
      if(written.hub!=="direct")return "unavailable";
      // Do not reapply the router setting after a later user change.
      delete rec.needsDirect;
      await writeFile(pending,JSON.stringify(rec),{mode:0o600,flag:"wx"});
      lock=true;
      await rename(pending,file);
      lock=false;
      return "installed";
    }
    await cli([...opts,"rm",service]).catch(()=>{});
    if(await existing())return "unavailable";
    await unlink(file);
    return "removed";
  } catch(e){return e.code==="EEXIST"?"busy":"unavailable";}
  finally {if(lock)await unlink(pending).catch(()=>{});}
}
