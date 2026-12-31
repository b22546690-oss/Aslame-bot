import admin from "firebase-admin";
import crypto from "node:crypto";

function db() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured");
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  }
  return admin.firestore();
}
const json=(res,status,data)=>res.status(status).json(data);
function verifyTelegram(initData) {
  const token=process.env.BOT_TOKEN;
  if (!token || !initData) return null;
  const p=new URLSearchParams(initData), hash=p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const check=[...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret=crypto.createHmac("sha256","WebAppData").update(token).digest();
  const expected=crypto.createHmac("sha256",secret).update(check).digest("hex");
  const a=Buffer.from(hash,"hex"), b=Buffer.from(expected,"hex");
  if(a.length!==b.length || !crypto.timingSafeEqual(a,b)) return null;
  const authDate=Number(p.get("auth_date"));
  if(!authDate || Date.now()/1000-authDate>86400) return null;
  try{return JSON.parse(p.get("user")||"{}");}catch{return null;}
}
async function userFrom(req,res) {
  const u=verifyTelegram(req.headers["x-telegram-init-data"]);
  if(!u?.id){json(res,401,{error:"Open this app inside Telegram"});return null;}
  return u;
}
export default async function handler(req,res) {
  res.setHeader("Access-Control-Allow-Origin", process.env.APP_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, X-Telegram-Init-Data, X-Admin-Key");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  if(req.method==="OPTIONS") return res.status(204).end();
  try {
    const store=db(), action=req.query.action || req.body?.action;
    if(action==="health") return json(res,200,{ok:true,service:"Aslame Bot API"});
    if(action==="admin-login" && req.method==="POST") {
      if(!process.env.ADMIN_KEY || req.body?.key!==process.env.ADMIN_KEY) return json(res,401,{error:"Invalid admin key"});
      return json(res,200,{ok:true,adminToken:process.env.ADMIN_KEY});
    }
    if(action?.startsWith("admin-")) {
      if(!process.env.ADMIN_KEY || req.headers["x-admin-key"]!==process.env.ADMIN_KEY) return json(res,401,{error:"Admin authentication required"});
      if(action==="admin-settings" && req.method==="GET") {
        const s=await store.collection("settings").doc("main").get(); return json(res,200,s.exists?s.data():{channels:[],referralBonus:5,minWithdraw:50});
      }
      if(action==="admin-settings" && req.method==="POST") {
        const allowed={channels:req.body.channels,referralBonus:req.body.referralBonus,minWithdraw:req.body.minWithdraw};
        await store.collection("settings").doc("main").set(Object.fromEntries(Object.entries(allowed).filter(([,v])=>v!==undefined)),{merge:true});
        return json(res,200,{ok:true});
      }
      if(action==="admin-tasks" && req.method==="GET") {
        const snap=await store.collection("tasks").orderBy("createdAt","desc").get(); return json(res,200,snap.docs.map(d=>({id:d.id,...d.data()})));
      }
      if(action==="admin-tasks" && req.method==="POST") {
        const {title,channelUrl,channelId,reward,limit}=req.body||{};
        if(!title||!channelUrl||!channelId||!(Number(reward)>0)||!(Number(limit)>0)) return json(res,400,{error:"Title, channel URL/ID, reward and limit are required"});
        const doc=await store.collection("tasks").add({title,channelUrl,channelId,reward:Number(reward),limit:Number(limit),completed:0,active:true,createdAt:Date.now()});
        return json(res,200,{ok:true,id:doc.id});
      }
      if(action==="admin-withdrawals") {
        const snap=await store.collection("withdrawals").orderBy("createdAt","desc").limit(100).get(); return json(res,200,snap.docs.map(d=>({id:d.id,...d.data()})));
      }
      return json(res,404,{error:"Unknown admin action"});
    }
    const user=await userFrom(req,res); if(!user)return;
    const uid=String(user.id), userRef=store.collection("users").doc(uid);
    if(action==="bootstrap") {
      const [profile,settings,tasks]=await Promise.all([userRef.get(),store.collection("settings").doc("main").get(),store.collection("tasks").where("active","==",true).get()]);
      if(!profile.exists) await userRef.set({telegramId:uid,name:user.first_name||"User",balance:0,referralCount:0,createdAt:Date.now(),referredBy:null});
      return json(res,200,{user:{...profile.data(),telegramId:uid,name:user.first_name||"User"},settings:settings.exists?settings.data():{channels:[],referralBonus:5,minWithdraw:50},tasks:tasks.docs.map(d=>({id:d.id,...d.data()}))});
    }
    if(action==="verify-channel" && req.method==="POST") {
      const {channelId}=req.body||{};
      if(!channelId) return json(res,400,{error:"channelId required"});
      const r=await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(channelId)}&user_id=${uid}`);
      const data=await r.json(), status=data.result?.status;
      const joined=data.ok && ["creator","administrator","member"].includes(status);
      if(joined) await userRef.set({verifiedChannels:admin.firestore.FieldValue.arrayUnion(String(channelId))},{merge:true});
      return json(res,200,{joined});
    }
    if(action==="complete-task" && req.method==="POST") {
      const {taskId}=req.body||{}; const taskRef=store.collection("tasks").doc(String(taskId||""));
      const result=await store.runTransaction(async tx=>{
        const [t,u]=await Promise.all([tx.get(taskRef),tx.get(userRef)]);
        if(!t.exists||!t.data().active) throw new Error("Task unavailable");
        const done=u.data()?.completedTasks||[];
        if(done.includes(taskRef.id)) throw new Error("Task already completed");
        if(t.data().completed>=t.data().limit) throw new Error("Task limit reached");
        const channel=String(t.data().channelId);
        const member=await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(channel)}&user_id=${uid}`).then(x=>x.json());
        if(!member.ok||!["creator","administrator","member"].includes(member.result?.status)) throw new Error("Join the task channel first");
        tx.update(taskRef,{completed:admin.firestore.FieldValue.increment(1)});
        tx.set(userRef,{balance:admin.firestore.FieldValue.increment(Number(t.data().reward)),completedTasks:admin.firestore.FieldValue.arrayUnion(taskRef.id)},{merge:true});
        return {reward:Number(t.data().reward)};
      });
      return json(res,200,{ok:true,...result});
    }
    if(action==="withdraw" && req.method==="POST") {
      const {amount,method,account}=req.body||{}, n=Number(amount);
      if(!(n>0)||!method||!account) return json(res,400,{error:"Enter amount, method and account"});
      await store.runTransaction(async tx=>{
        const u=await tx.get(userRef), settings=await tx.get(store.collection("settings").doc("main"));
        const min=Number(settings.data()?.minWithdraw||50), balance=Number(u.data()?.balance||0);
        if(n<min||n>balance) throw new Error("Insufficient balance or below minimum withdrawal");
        tx.update(userRef,{balance:admin.firestore.FieldValue.increment(-n)});
        const ref=store.collection("withdrawals").doc();
        tx.set(ref,{uid,amount:n,method,account,status:"pending",createdAt:Date.now()});
      });
      return json(res,200,{ok:true});
    }
    return json(res,404,{error:"Unknown action"});
  } catch(e) { return json(res,400,{error:e.message||"Request failed"}); }
}
