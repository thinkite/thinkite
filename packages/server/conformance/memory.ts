// Memory of the TypeScript server, thinkite (release build) and the installed opencode doing the same things. macOS only (footprint).
//   bun conformance/memory.ts records ts|rs|official      sessions, clients and projects without running anything
//   bun conformance/memory.ts run-10-same ts|rs  10 sessions answering at once; run-10-each: each in its own project
import fs from "node:fs"; import path from "node:path"; 
import { Server, sleep } from "./lib/server"
const H=path.resolve(import.meta.dir,"..")
const targets={official:{command:`${process.env.HOME}/.opencode/bin/opencode serve --port {port}`,prefix:"OPENCODE"},ts:{command:`bun ${H}/../opencode-slim/packages/server/script/serve.ts --port {port} --resume`,prefix:"OPENCODE"},rs:{command:`${H}/target/release/thinkite serve --port {port}`,prefix:"THINKITE"}} as const
const unit:any={KB:1/1024,MB:1,GB:1024}
const mb=(pid:number)=>{const t=Bun.spawnSync(["footprint",String(pid)]).stdout.toString();const m=t.match(/Footprint:\s+([\d.]+) (KB|MB|GB)/);const rss=Number(Bun.spawnSync(["ps","-o","rss=","-p",String(pid)]).stdout.toString())/1024;return {own:m?Number(m[1])*unit[m[2]!]:NaN,rss}}
const [mode,kind]=process.argv.slice(2) as [string,"ts"|"rs"|"official"]
const folder=(s:Server,i:number)=>{const d=path.join(s.root,"p"+i);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+"/a.txt","x\n");for(const a of [["init","-q"],["add","."],["-c","user.name=t","-c","user.email=t@t","commit","-qm","f"]])Bun.spawnSync(["git",...a],{cwd:d,env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null"}});return d}
const s=new Server(targets[kind]); 
const out:string[]=[]; const note=(what:string)=>{const m=mb(s.child!.pid!);out.push(`${mode} ${kind} | ${what} | ${m.own.toFixed(1)} MB (rss ${m.rss.toFixed(1)})`)}
try{
 if(mode==="records"){
  s.bare=true; await s.start(); await sleep(3000); note("started")
  const make=(n:number,dir?:string)=>Promise.all(Array.from({length:n},()=>s.fetch("POST","/api/session",{title:"t",...(dir?{location:{directory:dir}}:{})}).then(r=>{if(r.status!==200)throw Error(JSON.stringify(r.body));return r.body.data.id})))
  await make(1); await sleep(4000); note("1 session")
  await make(99); await sleep(3000); note("100 sessions")
  for(let i=0;i<9;i++)await make(100); await sleep(3000); note("1000 sessions")
  const feeds=Array.from({length:20},()=>{const c=new AbortController();void fetch(s.base+"/api/event",{headers:s.headers,signal:c.signal}).then(async r=>{for await(const _ of r.body as any);}).catch(()=>{});return c})
  await sleep(500); const [id]=await make(1); for(let i=0;i<10;i++)await Promise.all(Array.from({length:50},(_,k)=>s.fetch("PATCH","/api/session/"+id,{title:"n"+i+k}))); await sleep(3000); note("+20 clients, 500 changes")
  feeds.forEach(f=>f.abort())
  for(let i=0;i<10;i++)await make(1,folder(s,i)); await sleep(5000); note("+10 projects")
 } else {
  // running: n sessions answering at once, in one project or one each
  const n=Number(mode.split("-")[1]), each=mode.endsWith("each"); await s.start(); await sleep(2000); note("ready")
  const ids:string[]=[]
  for(let i=0;i<n;i++){const r=await s.fetch("POST","/api/session",{title:"t",...(each?{location:{directory:folder(s,i)}}:{})});ids.push(r.body.data.id)}
  await Promise.all(ids.map(async id=>{const r=await s.fetch("POST",`/api/session/${id}/prompt`,{text:"DO slow"});if(r.status>=300)throw Error(r.status+JSON.stringify(r.body))}))
  await s.until("all answering",()=>s.model.asked.filter(a=>a.last.includes("DO slow")).length>=n,30000); await sleep(10000); const m1=mb(s.child!.pid!).own; await sleep(5000); note(`${n} answering (5 s earlier ${m1.toFixed(0)})`)
  await Promise.all(ids.map(id=>s.fetch("POST",`/api/session/${id}/interrupt`))); await sleep(8000); note("stopped, 8 s later")
 }
}catch(e){out.push(`${mode} ${kind} ERROR ${e}`)}finally{await s.close()}
console.log(out.join("\n"))
