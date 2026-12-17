import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ImageTools } from "../lib/image-tools.mjs";
import { setupImages } from "../lib/image-install.mjs";

const root = async t => {
  const dir = await mkdtemp(join(tmpdir(),"zapi-images-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
};
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const price = {tiers:{"1K":{unit_price:0.02},"2K":{unit_price:0.05},"4K":{unit_price:0.10}},openai4k_allowed:false};
const route = { model:"gpt-image-2.6", group:4, route:"gpt-image-2.6--g4", key:"credential-one", owner:"account-a" };
const request = {prompt:"private prompt",route:route.route};
async function fixture(t, override = {}) {
  const dir = await root(t), calls = [];
  let routes=[route], state="completed";
  const options={
    directory:dir, routes:async()=>routes,
    fetch:async (url,init) => {
      calls.push({url,init});
      assert.equal(init.redirect,"error");
      assert.equal(new URL(url).origin,"https://api.zicc.cc");
      if(url.includes("/pricing?"))return Response.json(price);
      if(init.method==="POST")return Response.json({task_id:"imgtask_abc"},{status:202});
      return Response.json({task_id:"imgtask_abc",status:state,result:{data:[{b64_json:png}]}});
    }, ...override,
  };
  return {dir,calls,open:()=>new ImageTools(options),setRoutes:r=>routes=r, setState:s=>state=s};
}
test("live quote, cap, allowed sizes and no charge during discovery",async t=>{
  const f=await fixture(t), tool=f.open();
  const q=await tool.quote({});
  assert.equal(q.prices["1K"],0.02);
  assert.equal(q.prices["4K"],undefined);
  await assert.rejects(tool.start({...request,max_usd:0.01}));
  await assert.rejects(tool.start({...request,size:"3840x2160"}));
  await assert.rejects(tool.start({...request,size:"1024x1024&n=4"}));
  assert.ok(f.calls.every(c=>c.init.method==="GET"));
});
test("one paid POST, durable receipt, restart, recover and re-open image locally",async t=>{
  const f=await fixture(t);
  const replies=await Promise.all([f.open().start(request),f.open().start(request)]);
  const id=replies[0].job;
  assert.equal(replies[1].job,id);
  const posts=f.calls.filter(c=>c.init.method==="POST");
  assert.equal(posts.length,1);
  assert.equal(JSON.parse(posts[0].init.body).n,1);
  assert.ok(posts[0].url.endsWith("/images/generations/async"));
  f.setState("running");
  assert.equal((await f.open().result({job:id})).status,"pending");
  f.setState("completed");
  const r=await f.open().result({job:id});
  assert.equal(r.status,"completed");
  assert.equal((await readFile(r.file)).toString("base64"),png);
  const n=f.calls.length;
  assert.equal((await f.open().result({job:id})).file,r.file);
  assert.equal(f.calls.length,n);
  const jobs=await f.open().jobs({});
  assert.equal(jobs[0].job,id);
  assert.doesNotMatch(JSON.stringify(jobs),/private prompt|credential-one|account-a|imgtask_abc/);
  for(const name of await readdir(f.dir))if(name.endsWith(".json"))
    assert.doesNotMatch(await readFile(join(f.dir,name),"utf8"),/private prompt|credential-one|account-a/);
});
test("blocked or rotated keys cannot poll; never use a second account",async t=>{
  const f=await fixture(t);
  const {job}=await f.open().start(request);
  const n=f.calls.length;
  for(const r of [[],[{...route,key:"rotated"}],[{...route,owner:"account-b"}]]){
    f.setRoutes(r);
    await assert.rejects(f.open().result({job}));
  }
  assert.equal(n,f.calls.length);
});
test("edits accept a previous job without file or URL input",async t=>{
  const f=await fixture(t), tool=f.open(), {job}=await tool.start(request);
  await tool.result({job});
  await assert.rejects(tool.start({...request,reference:"../secret"}));
  await tool.start({...request,reference:job});
  const edit=f.calls.at(-1);
  assert.ok(edit.url.endsWith("/images/edits/async"));
  assert.ok(edit.init.body.get("image") instanceof Blob);
});
test("lost acknowledgement never resubmits, unknown URLs cannot receive credentials",async t=>{
  let count=0;
  const f=await fixture(t,{fetch:async(url,init)=>{
    if(init.method==="GET")return Response.json(price);
    count++; throw new Error("credential-one");
  }});
  const a=await f.open().start(request);
  assert.equal(a.status,"unconfirmed");
  assert.equal((await f.open().start(request)).status,"unconfirmed");
  assert.equal(count,1);
  const b=await fixture(t,{fetch:async(url,init)=>{
    if(url.includes("/pricing"))return Response.json(price);
    if(init.method==="POST")return Response.json({id:"task-x"},{status:202});
    return Response.json({status:"completed",result:{data:[{url:"https://127.0.0.1/private"}]}});
  }});
  const {job}=await b.open().start(request);
  await assert.rejects(b.open().result({job}));
});

test("recover a lost acknowledgement only from one matching server history record",async t=>{
  let count=0, ambiguous=true;
  const record={task_id:"task_ok",created_at:Math.floor(Date.now()/1000),
    metadata:{model:route.model,operation:"generate",group_id:4,quantity:1,size:"1024x1024",quality:"medium",prompt:request.prompt}};
  const f=await fixture(t,{fetch:async(url,init)=>{
    if(url.includes("pricing"))return Response.json(price);
    if(init.method==="POST"){count++;throw Error("lost");}
    if(url.includes("tasks?"))return Response.json({data:ambiguous?[record,{...record,task_id:"second"}]:[record]});
    return Response.json({task_id:"task_ok",status:"completed",result:{data:[{b64_json:png}],usage:{input_tokens:21,output_tokens:144}}});
  }});
  const item=await f.open().start(request);
  assert.equal((await f.open().result(item)).status,"unconfirmed");
  ambiguous=false;
  const recovered=await f.open().result(item);
  assert.equal(recovered.status,"completed");
  assert.deepEqual(recovered.tokens,{input:21,output:144});
  assert.equal(count,1);
});
test("actual image spend only counts matching key, group and model",async ()=>{
  const {imageUsage}=await import("../lib/image-tools.mjs");
  const first={model:route.model,group_id:4,api_key_id:71,actual_cost:0.02,image_count:1,image_size:"1K",
    created_at:new Date().toISOString(),user_agent:"redacted",request_id:"private"};
  const c={request:async(path,init)=>{
    assert.ok(path.startsWith("/api/v1/usage?"));
    assert.equal(init.token,"test-access");
    return {items:[first,{...first,api_key_id:72},{...first,model:"other"},{...first,group_id:15},{...first,image_count:0}],pages:1};
  }};
  const bill=await imageUsage(c,{...route,keyId:71,access:"test-access"});
  assert.equal(bill.images,1);
  assert.equal(bill.actual_usd,0.02);
  assert.doesNotMatch(JSON.stringify(bill),/private|test-access|user_agent|api_key/);
});
test("download only from approved origins without any credential, redirect or cookie",async t=>{
  let reads=0;
  const f=await fixture(t,{fetch:async(url,init)=>{
    reads++;assert.equal(init.credentials,"omit");assert.equal(init.redirect,"error");assert.equal(init.headers,undefined);
    return new Response(Buffer.from(png,"base64"));
  }});
  const tool=f.open();
  const base="https://image."+"a".repeat(32)+".r2.cloudflarestorage.com";
  await tool.download({url:base+"/art.png"});
  const withUser = new URL("https://api.zicc.cc/");
  withUser.username = "example";
  for (const url of [base+".example.invalid/x",base.replace("https:","http:"),base+":8000/path","file:///tmp/test",withUser.href])
    await assert.rejects(tool.download({url}));
  assert.equal(reads,1);
});
test("unavailable quote or duplicate enabled accounts cannot silently bill",async t=>{
  const f=await fixture(t);
  f.setRoutes([route,{...route,key:"other"}]);
  await assert.rejects(f.open().start(request));
  assert.equal(f.calls.length,0);
  const g=await fixture(t,{fetch:async()=>Response.json({tiers:{}})});
  await assert.rejects(g.open().start(request));
});

test("registry and credential policies stop access after logout, key disable or uninstall",async t=>{
  const {activeRoutes}=await import("../lib/image-mcp.mjs");
  const {entry}=await import("../lib/image-install.mjs");
  const {Vault}=await import("../lib/vault.mjs");
  const {keyOption}=await import("../lib/keys.mjs");
  const dir=await root(t),vault=new Vault(dir),ref=vault.ref(100),id="zapi-connect";
  const group={id:4,name:"Images",platform:"openai",status:"active"};
  const model={id:route.model,keyIds:[1]};
  const data={user:{id:100},keys:[{id:1,group_id:4,key:route.key,status:"active",group}],
    catalog:[{group,models:[model]}],keyCatalogs:[{keyId:1,groupId:4,models:[model]}]};
  const write=async(k,v)=>writeFile(join(dir,k+".json"),JSON.stringify(v));
  await vault.put(ref,data);
  const registered={command:process.execPath,args:[entry,dir]};
  await write("zapi-connector/image-mcp-v1",registered);
  const service={...registered,name:"zapi-images",agents:["codex"],local:true,hub:"direct"};
  await write("library",{mcp:[service]});
  const spec="opencode-zicc-auth@latest";
  await write("plugins",{plugins:[{spec}]});
  await write("plugin-providers",[{id,spec,signedIn:true,accounts:[{key:id,models:[route.route]}]}]);
  const auth={[id]:{zapiVault:ref}};
  await write("plugin-auth",auth);
  const count=async n=>assert.equal((await activeRoutes(dir)).length,n);
  await count(1);
  for(const settings of [{disabledModels:[id+"/"+route.route]},
    ...[{[keyOption(ref,1)]:true},{autoImageTools:false},{hide_images:true},{only_claude:true}].map(v=>({pluginOptions:{[id]:v}}))]){
    await write("settings",settings);
    await count(0);
  }
  await write("settings",{});
  await write("plugin-auth",{});
  await count(0);
  await write("plugin-auth",auth);
  await count(1);
  await write("plugins",{plugins:[]});
  await count(0);
});
test("MCP refuses foreign fields, hides secrets on errors and does not accept local paths",async t=>{
  const {callTool}=await import("../lib/image-mcp.mjs");
  const f=await fixture(t,{fetch:async()=>{throw Error("credential-one");}});
  for(const args of [{...request,output_path:"../image.png"},{...request,n:2},request]){
    const r=await callTool(f.open(),{name:"zapi_generate_image",arguments:args});
    assert.ok(r.isError);
    assert.doesNotMatch(JSON.stringify(r),/credential-one|private prompt/);
  }
});
test("no setup from external projects or text-only routes",async t=>{
  const directory=await root(t);
  assert.equal(await setupImages({project:{id:"other"},directory},{},true),"skipped");
  assert.equal(await setupImages({project:{id:"magpie"},directory},{},true),"skipped");
});
