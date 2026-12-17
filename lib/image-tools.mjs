import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, rename, unlink, lstat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SITE, VERSION } from "./client.mjs";

const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0,32);
const owner = r => hash([r.owner,r.key,r.route]);
const taskID = x => typeof x === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(x);
const validJob = x => typeof x === "string" && /^[a-f0-9]{32}$/.test(x);
const MiB = 1024 * 1024;
export const sizes = { "1024x1024":"1K", "1536x1024":"2K", "1024x1536":"2K",
  "2048x1152":"2K","1152x2048":"2K","1536x1152":"2K","1152x1536":"2K","1792x768":"2K",
  "3840x2160":"4K","2160x3840":"4K","2880x2880":"4K","3456x2304":"4K","2304x3456":"4K",
  "3072x2304":"4K","2304x3072":"4K","3584x1536":"4K" };
export const isImage = id => /^gpt-image-2(?:\.[56](?:-flare|-sunburst)?)?--g\d+$/.test(id);
export class ImageError extends Error {}
function check(ok,message) { if(!ok) throw new ImageError(message); }
async function readBounded(response,max) {
  check(response.ok && response.body && !(Number(response.headers.get("content-length"))>max),"读取图片服务失败，保留任务继续查询");
  const chunks=[];
  let length=0;
  for await(const chunk of response.body) {
    length+=chunk.length;
    check(length<=max,"返回内容过大，请在站点工作台取图");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function format(data) {
  if(data.length>0 && data.length<=32*MiB) {
    if(data.subarray(0,8).toString("hex")==="89504e470d0a1a0a" && data.subarray(-8,-4).toString()==="IEND")return "png";
    if(data.subarray(0,3).toString("hex")==="ffd8ff" && data.subarray(-2).toString("hex")==="ffd9")return "jpeg";
    if(data.subarray(0,4).toString()==="RIFF" && data.subarray(8,12).toString()==="WEBP")return "webp";
  }
  throw new ImageError("图片格式或长度异常，请在工作台核对");
}
async function atomic(file,content) {
  const tmp=file+"."+randomUUID();
  try {
    await writeFile(tmp,content,{flag:"wx",mode:0o600});
    await rename(tmp,file);
  } finally { await unlink(tmp).catch(()=>{}); }
}
const publicJob = ({job,status,route,usd,created,tokens}) => ({job,status,route,quoted_usd:usd,created,...(tokens?{tokens}:{})});
const uncertain = "提交回执未确认，请用 zapi_image_result 查询并核对 Z-API 图片工作台，切勿自动重发";
const statusOf = job => ({...publicJob(job), ...(job.status==="unconfirmed"?{note:uncertain}:{}),
  ...(job.status==="pending"?{note:"使用 zapi_image_result 和 job 继续查询，勿重复提交"}:{})});

export async function imageUsage(client,r,signal) {
  check(r.access&&Number.isSafeInteger(r.keyId),"请在 Magpie 更新该账号登录状态");
  const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  const params=new URLSearchParams({page:"1",page_size:"100",model:r.model,api_key_id:String(r.keyId),
    start_date:day,end_date:day,timezone:"Asia/Hong_Kong"});
  const data=await client.request("/api/v1/usage?"+params,{method:"GET",token:r.access,signal});
  check(Array.isArray(data?.items),"暂时无法获取图片账单");
  const rows=data.items.filter(x=>x.api_key_id===r.keyId&&x.group_id===r.group&&x.model===r.model&&
    x.image_count>0&&Number.isFinite(x.actual_cost)&&Number.isFinite(Date.parse(x.created_at))&&
    new Date(Date.parse(x.created_at)+8*3600000).toISOString().slice(0,10)===day);
  return {route:r.route,day,timezone:"UTC+8",partial:data.pages>1||data.total>data.items.length,
    images:rows.reduce((n,x)=>n+x.image_count,0),
    actual_usd:Number(rows.reduce((n,x)=>n+x.actual_cost,0).toFixed(10)),
    latest:rows.slice(0,5).map(x=>({at:new Date(x.created_at).toISOString(),images:x.image_count,
      tier:["1K","2K","4K"].includes(x.image_size)?x.image_size:"other",actual_usd:x.actual_cost}))};
}

export function unitPrices(q) {
  const prices={};
  for(const tier of ["1K","2K","4K"]){
    const p=q?.tiers?.[tier]?.unit_price;
    if(Number.isFinite(p)&&p>=0&&(tier!=="4K"||q.openai4k_allowed===true))prices[tier]=p;
  }
  return prices;
}

export class ImageTools {
  constructor({directory, routes, fetch = globalThis.fetch, client}) {
    this.client=client;
    this.dir=directory;
    this.routes=routes;
    this.fetch=fetch;
  }
  async api(route,path,signal,body) {
    const headers={"authorization":"Bearer "+route.key,"user-agent":"magpie-zapi/"+VERSION};
    if(typeof body==="string")headers["content-type"]="application/json";
    const timeout=AbortSignal.timeout(body?30000:12000);
    const res=await this.fetch(SITE+"/v1/images/"+path,{
      method:body?"POST":"GET",headers,body,redirect:"error",
      signal:signal?AbortSignal.any([signal,timeout]):timeout,
    });
    if(!res.ok){
      await res.body?.cancel();
      throw new ImageError("图片接口 HTTP "+res.status+"，请核对权限、额度与站点记录");
    }
    const parsed=JSON.parse((await readBounded(res,body||path.startsWith("pricing")?MiB:48*MiB)).toString());
    return parsed.code===0?parsed.data:parsed;
  }
  async select(id) {
    const routes=await this.routes();
    const available=[...new Set(routes.map(r=>r.route).filter(isImage))].sort();
    const route=id??(available.includes("gpt-image-2.6--g4")?"gpt-image-2.6--g4":available[0]);
    check(isImage(route)&&available.includes(route),"没有可用的 GPT Image 线路，请登录、启用 Key 并刷新模型");
    const matching=routes.filter(r=>r.route===route);
    check(matching.length===1,"该模型有多个可用 Key，请在 Magpie 中只启用目标 Key 后再试");
    return {r:matching[0],available};
  }
  async pricing(r,signal) {
    const q=await this.api(r,"pricing?model="+encodeURIComponent(r.model),signal);
    const prices=unitPrices(q);
    check(Object.keys(prices).length,"本次没有可用的按张报价，已停止提交");
    return prices;
  }
  async quote({route},signal) {
    const {r,available}=await this.select(route);
    return {route:r.route,available,unit:"USD/image",prices:await this.pricing(r,signal)};
  }
  async usage({route},signal) {
    const {r}=await this.select(route);
    return imageUsage(this.client,r,signal);
  }
  path(job) {
    check(validJob(job),"任务编号无效");
    return join(this.dir,job+".json");
  }
  async load(job) {
    const stored=JSON.parse(await readFile(this.path(job),"utf8"));
    check(stored.job===job && isImage(stored.route),"任务记录无效");
    return stored;
  }
  async saved(row) {
    check(["png","jpeg","webp"].includes(row.ext),"任务文件类型无效");
    const file=join(this.dir,row.job+"."+row.ext);
    const stat=await lstat(file);
    check(stat.isFile()&&stat.size<=32*MiB,"请检查结果文件");
    const bytes=await readFile(file);
    check(format(bytes)===row.ext&&createHash("sha256").update(bytes).digest("hex")===row.sha,"结果文件已更改");
    return {file,bytes};
  }
  async jobs() {
    const routes=await this.routes();
    const allowed=new Set(routes.map(owner));
    const files=await readdir(this.dir).catch(e=>{if(e.code==="ENOENT")return [];throw e;});
    const list=[];
    for(const name of files.filter(n=>/^[a-f0-9]{32}\.json$/.test(n))){
      const row=await this.load(name.slice(0,32)).catch(()=>null);
      if(row&&allowed.has(row.owner))list.push(publicJob(row));
    }
    return list.sort((a,b)=>b.created.localeCompare(a.created)).slice(0,25);
  }
  async start({prompt,route,size="1024x1024",quality="medium",max_usd=0.03,reference,variation=""},signal) {
    check(typeof prompt==="string"&&prompt.trim()&&prompt.length<=12000,"提示词需要 1 至 12000 个字符");
    check(typeof size==="string"&&Object.hasOwn(sizes,size)&&["low","medium","high","auto"].includes(quality),"不支持的尺寸或质量");
    check(typeof variation==="string"&&variation.length<=96&&Number.isFinite(max_usd)&&max_usd>=0,"参数无效");
    const {r}=await this.select(route);
    const job=hash([owner(r),prompt,size,quality,reference,variation]);
    const file=this.path(job);
    const prior=await this.load(job).catch(e=>{if(e.code!=="ENOENT")throw e;});
    if(prior)return statusOf(prior);
    const prices=await this.pricing(r,signal), usd=prices[sizes[size]];
    check(usd!==undefined,"该尺寸没有报价或尚未开放");
    check(usd<=max_usd,"实时单价 $"+usd+" 超过本次上限，请先确认预算");
    check((await this.routes()).some(candidate=>owner(candidate)===owner(r)),"授权或线路已变化，未提交");
    const payload={model:r.model,prompt,n:1,size,quality};
    let body=JSON.stringify(payload);
    if(reference!==undefined){
      const prev=await this.load(reference);
      check(prev.owner===owner(r)&&prev.status==="completed","只能编辑同一路线已保存的任务");
      const {bytes}=await this.saved(prev);
      body=new FormData();
      for(const [k,v] of Object.entries(payload))body.set(k,String(v));
      body.set("image",new Blob([bytes],{type:"image/"+prev.ext}),"source."+prev.ext);
    }
    await mkdir(this.dir,{recursive:true,mode:0o700});
    signal?.throwIfAborted();
    const row={job,owner:owner(r),route:r.route,usd,status:"unconfirmed",created:new Date().toISOString(),
      ...(!reference&&!variation?{match:hash([prompt,size,quality])}:{})};
    // Claim the request before the only billable POST, even across MCP restarts.
    try{await writeFile(file,JSON.stringify(row),{flag:"wx",mode:0o600});}
    catch(e){
      if(e.code!=="EEXIST")throw e;
      return statusOf(await this.load(job).catch(()=>row));
    }
    try {
      const a=await this.api(r,reference?"edits/async":"generations/async",signal,body);
      const task=a?.task_id??a?.id;
      if(!taskID(task))return statusOf(row);
      const accepted={...row,task,status:"pending"};
      delete accepted.match;
      await atomic(file,JSON.stringify(accepted));
      return statusOf(accepted);
    } catch(e) {
      return {...statusOf(row),...(e instanceof ImageError?{detail:e.message}:{})};
    }
  }
  async download(item,signal) {
    if(typeof item?.b64_json==="string")return Buffer.from(item.b64_json,"base64");
    check(typeof item?.url==="string","结果没有图片内容");
    const url=new URL(item.url);
    // Z-API returns expiring signatures on its Cloudflare R2 image bucket.
    // No credentials, cookies, redirects or generic user-supplied hosts.
    const bucket=/^https:\/\/image\.[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.origin);
    check((url.origin===SITE||bucket)&&url.protocol==="https:"&&!url.username&&!url.password,"资源域名未获准，使用 Z-API 图片工作台取图");
    const timeout=AbortSignal.timeout(18000);
    const res=await this.fetch(url.href,{method:"GET",redirect:"error",credentials:"omit",
      signal:signal?AbortSignal.any([signal,timeout]):timeout});
    return readBounded(res,32*MiB);
  }
  async recover(row,r,signal) {
    if(!row.match)return false;
    // Never import an unrelated job. A missing or ambiguous match stays
    // unconfirmed; editing also needs a reference the history cannot prove.
    const history=await this.api(r,"tasks?limit=10",signal);
    if(!Array.isArray(history?.data))return false;
    const matches=history.data.filter(item=>{
      const m=item.metadata;
      const diff=item.created_at*1000-Date.parse(row.created);
      return m?.model===r.model&&m.group_id===r.group&&m.quantity===1&&m.operation==="generate"&&
        diff>=-10000&&diff<=90000&&taskID(item.task_id)&&hash([m.prompt,m.size,m.quality])===row.match;
    });
    if(matches.length!==1)return false;
    row.task=matches[0].task_id;
    row.status="pending";
    delete row.match;
    return true;
  }
  async result({job,wait_seconds=0},signal) {
    check(Number.isInteger(wait_seconds)&&wait_seconds>=0&&wait_seconds<=20,"单次等待范围为 0 至 20 秒");
    const row=await this.load(job), file=this.path(job);
    const route=(await this.routes()).find(r=>owner(r)===row.owner&&r.route===row.route);
    check(route,"原账号、模型或密钥已停用或更换，禁止跨账号查询");
    if(row.status==="unconfirmed"&&await this.recover(row,route,signal)){
      await atomic(file,JSON.stringify(row));
    }
    if(row.status==="completed"){
      try{return {...publicJob(row),file:(await this.saved(row)).file};}
      catch(e){if(e.code!=="ENOENT")throw e;}
    }else if(row.status!=="pending")return statusOf(row);
    check(taskID(row.task),"缺少有效站点任务编号");
    const until=Date.now()+wait_seconds*1000;
    for(;;){
      let state;
      try { state=await this.api(route,"tasks/"+row.task,signal); }
      catch(e){
        signal?.throwIfAborted();
        return {...publicJob(row),status:"pending",note:e instanceof ImageError?e.message:"查询暂时不可用，保留编号继续查，勿重发"};
      }
      check(!state.task_id||state.task_id===row.task,"任务编号不一致");
      if(state.status==="failed"){
        row.status="failed";
        await atomic(file,JSON.stringify(row));
        return {...publicJob(row),note:"任务失败，请查看站点用量，不能据此认定未扣费"};
      }
      if(state.status==="completed"){
        const image=await this.download(state.result?.data?.[0]??{url:state.image_url},signal);
        const u=state.result?.usage;
        if(Number.isSafeInteger(u?.input_tokens)&&Number.isSafeInteger(u?.output_tokens))
          row.tokens={input:u.input_tokens,output:u.output_tokens};
        row.ext=format(image);
        row.sha=createHash("sha256").update(image).digest("hex");
        const target=join(this.dir,job+"."+row.ext);
        await atomic(target,image);
        row.status="completed";
        await atomic(file,JSON.stringify(row));
        return {...publicJob(row),file:target};
      }
      if(Date.now()+2500>until)return {...publicJob(row),status:"pending"};
      await sleep(2500,null,{signal});
    }
  }
}
