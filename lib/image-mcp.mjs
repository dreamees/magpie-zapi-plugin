// Local stdio only. The server never reads API credentials from the calling
// agent and never accepts paths, arbitrary URLs, commands or API endpoints.
import { createInterface } from "node:readline";
import { readFile, realpath } from "node:fs/promises";
import { join, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ImageTools, ImageError, isImage, sizes } from "./image-tools.mjs";
import { readConfig, entry } from "./image-install.mjs";
import { Vault } from "./vault.mjs";
import { Connector } from "./connector.mjs";
import { buildModels, parseModelKey, keyUsable } from "./models.mjs";
import { ZapiClient, PROVIDER, VERSION } from "./client.mjs";

const read = (dir,file,empty) => readConfig(join(dir,file),empty);
export async function activeRoutes(dir) {
  const [plugins,providers,settings,auths,local,library,receipt]=await Promise.all([
    read(dir,"plugins.json"),read(dir,"plugin-providers.json"),read(dir,"settings.json",{}),
    read(dir,"plugin-auth.json"),read(dir,"providers.json",{}),read(dir,"library.json"),
    read(dir,"zapi-connector/image-mcp-v1.json"),
  ]);
  const registration=library.mcp?.find(m=>m.name==="zapi-images");
  if(!registration?.local||registration.off||registration.disabled||!registration.agents?.includes("codex")||
    registration.command!==receipt.command||JSON.stringify(registration.args)!==JSON.stringify(receipt.args)||
    receipt.args[0]!==entry||receipt.args[1]!==dir)return [];
  const provider=providers.find(p=>p.id===PROVIDER&&p.signedIn&&!p.disabled);
  const spec=provider&&plugins.plugins?.find(x=>x.spec===provider.spec&&!x.disabled&&x.enabled!==false);
  if(!spec)return [];
  if(isAbsolute(spec.spec)&&await realpath(join(spec.spec,"lib/image-mcp.mjs"))!==await realpath(entry))return [];
  const config=local.providers?.find(x=>x.id===PROVIDER);
  const options={...spec.options,...settings.pluginOptions?.[PROVIDER]};
  if(config?.disabled||options.autoImageTools===false||options.hide_images||provider.off)return [];
  const vault=new Vault(dir), connector=new Connector({vault,options});
  const routes=[];
  for(const account of provider.accounts??[]){
    if(account.disabled||account.off||!account.models?.some(isImage))continue;
    const auth=auths[account.key],ref=auth?.zapiVault??auth?.metadata?.zapiVault;
    if(!ref||auth.disabled||auth.off)continue;
    const data=await vault.get(ref);
    const visible=buildModels(connector.catalogFor(ref,data),options);
    for(const route of account.models){
      if(!isImage(route)||!visible[route]?.capabilities?.output?.image)continue;
      const disabled=settings.disabledModels??[];
      if(Array.isArray(disabled)?disabled.includes(PROVIDER+"/"+route):disabled[PROVIDER+"/"+route])continue;
      const {model,groupId:group}=parseModelKey(route);
      const source=data.catalog.find(e=>e.group.id===group)?.models?.find(m=>(m.id??m)===model);
      for(const k of data.keys??[]){
        if(k.group_id!==group||!keyUsable(k)||connector.keyDisabled(ref,data,k))continue;
        if(source?.keyIds&&!source.keyIds.some(id=>String(id)===String(k.id)))continue;
        const snap=data.keyCatalogs?.find(s=>s.groupId===group&&String(s.keyId)===String(k.id));
        if(!snap?.models?.some(m=>(m.id??m)===model))continue;
        routes.push({route,model,group,key:k.key,keyId:k.id,access:data.access,owner:ref+"."+k.id});
      }
    }
  }
  return routes;
}
const route={type:"string",description:"Use an exact route from zapi_image_quote. Prefers gpt-image-2.6--g4."};
const job={type:"string",pattern:"^[a-f0-9]{32}$"};
const schema=(properties,required=[])=>({type:"object",properties,required,additionalProperties:false});
const readOnly={readOnlyHint:true,destructiveHint:false,openWorldHint:true};
export const definitions=[
  {name:"zapi_image_quote",description:"List the enabled Z-API GPT Image models and fetch live USD prices by size for one route. No generation.",
    inputSchema:schema({route}),annotations:readOnly},
  {name:"zapi_generate_image",description:"Submit ONE paid Z-API image or edit a prior image when requested. Checks the live quote. Poll with zapi_image_result. Identical requests resume the same job. Never resubmit on network failure.",
    inputSchema:schema({prompt:{type:"string",minLength:1,maxLength:12000},route,
      size:{type:"string",enum:Object.keys(sizes),default:"1024x1024"},
      quality:{type:"string",enum:["low","medium","high","auto"],default:"medium"},
      max_usd:{type:"number",minimum:0,default:0.03,description:"Maximum acceptable quote for one image. Raise only with user approval."},
      reference:{...job,description:"Completed job on this route. Its saved image will be uploaded for editing."},
      variation:{type:"string",maxLength:96,description:"Only for an intentionally new, separately paid variation requested by the user."},
    },["prompt"]),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
  {name:"zapi_image_result",description:"Resume a Z-API job using its local job ID. Save the finished image locally, return its path and a preview when small. Call again while pending, without generating again.",
    inputSchema:schema({job,wait_seconds:{type:"integer",minimum:0,maximum:20,default:12}},["job"]),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}},
  {name:"zapi_image_jobs",description:"Recover the latest 25 local job IDs for still-enabled Z-API routes. No prompts, credentials or remote history.",
    inputSchema:schema({}),annotations:{...readOnly,openWorldHint:false}},
  {name:"zapi_image_usage",description:"Read today's actual Z-API image spend and last five charges for this route and Key, UTC+8. Up to 100 records. No generation.",
    inputSchema:schema({route}),annotations:readOnly},
];
export async function callTool(tools,{name,arguments:args={}},signal) {
  try {
    const index=definitions.findIndex(x=>x.name===name);
    if(index<0||!args||typeof args!=="object"||Array.isArray(args)||
        Object.keys(args).some(k=>!Object.hasOwn(definitions[index].inputSchema.properties,k)))
      throw new ImageError("不支持的工具或参数");
    const answer=await tools[["quote","start","result","jobs","usage"][index]](
      index===2?{wait_seconds:12,...args}:args,signal);
    const content=[{type:"text",text:JSON.stringify(answer)}];
    if(index===2&&answer.file){
      const bytes=await readFile(answer.file);
      if(bytes.length<=3*1024*1024)content.push({type:"image",mimeType:"image/"+answer.file.split(".").pop(),data:bytes.toString("base64")});
    }
    return {content};
  }catch(e){
    return {isError:true,content:[{type:"text",text:e instanceof ImageError?e.message:
      "请核对本机 Z-API 插件、账号授权及网络。若已提交，请先查 zapi_image_jobs 和工作台，勿重复生成。"}]};
  }
}
export async function serve(tools){
  const running=new Map();
  const write=p=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...p})+"\n");
  const reply=async msg=>{
    const {id,method,params}=msg;
    if(method==="notifications/cancelled")running.get(params?.requestId)?.abort();
    if(id===undefined)return;
    if(method==="initialize"){
      const v=params?.protocolVersion;
      const protocolVersion=["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(v)?v:"2025-06-18";
      return write({id,result:{protocolVersion,capabilities:{tools:{}},serverInfo:{name:"zapi-images",version:VERSION}}});
    }
    if(method==="ping")return write({id,result:{}});
    if(method==="tools/list")return write({id,result:{tools:definitions}});
    if(method!=="tools/call")return write({id,error:{code:-32601,message:"Unsupported method"}});
    if(!params||running.size>=4)return write({id,error:{code:-32602,message:"Invalid request or busy"}});
    const controller=new AbortController();
    running.set(id,controller);
    try{write({id,result:await callTool(tools,params,controller.signal)});}
    finally{running.delete(id);}
  };
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of lines){
    try {
      if(line.length>100000)throw Error();
      const msg=JSON.parse(line);
      if(!msg||typeof msg!=="object")throw Error();
      void reply(msg).catch(()=>write({id:msg.id,error:{code:-32603,message:"Request failed"}}));
    }catch{write({id:null,error:{code:-32700,message:"Invalid JSON"}});}
  }
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(!isAbsolute(process.argv[2]||""))throw Error("Expected the local Magpie directory");
  const dir=resolve(process.argv[2]);
  const client=new ZapiClient();
  await serve(new ImageTools({directory:join(dir,"zapi-connector","images"),routes:()=>activeRoutes(dir),fetch:client.fetch,client}));
}
