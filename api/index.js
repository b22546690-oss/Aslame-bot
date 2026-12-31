import admin from "firebase-admin";
import crypto from "node:crypto";

function database() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const databaseURL = process.env.FIREBASE_DATABASE_URL;
    if (!raw) throw new Error("Firebase is not configured. Add FIREBASE_SERVICE_ACCOUNT_JSON in Vercel.");
    if (!databaseURL) throw new Error("Realtime Database URL is missing. Add FIREBASE_DATABASE_URL in Vercel.");
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(raw)),
      databaseURL
    });
  }
  return admin.database();
}
const send = (res, status, data) => res.status(status).json(data);
const joinedStatuses = ["creator", "administrator", "member"];
const rootDefaults = () => ({ settings: {}, users: {}, tasks: {}, withdrawals: {} });

async function read(path) {
  const snap = await database().ref(path).get();
  return snap.exists() ? snap.val() : null;
}
async function write(path, value) { await database().ref(path).set(value); }
async function patch(path, value) { await database().ref(path).update(value); }
async function remove(path) { await database().ref(path).remove(); }
async function transactRoot(mutator) {
  // Keep the data cached so the first transaction pass sees real values, not null.
  const ref = database().ref("/");
  const keep = () => {};
  ref.on("value", keep);
  let result;
  try {
  await ref.once("value");
  result = await ref.transaction(current => {
    const root = current && typeof current === "object" ? current : rootDefaults();
    root.settings ||= {};
    root.users ||= {};
    root.tasks ||= {};
    root.withdrawals ||= {};
    return mutator(root);
  });
  } finally { ref.off("value", keep); }
  if (!result.committed) throw new Error("Database transaction could not be completed. Please retry.");
  return result.snapshot.val();
}
function verifyTelegram(initData) {
  const token = process.env.BOT_TOKEN;
  if (!token || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  const expected = crypto.createHmac("sha256", secret).update(check).digest("hex");
  const a = Buffer.from(hash, "hex"), b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 3600 || authDate > Date.now() / 1000 + 60) return null;
  try { return JSON.parse(params.get("user") || "{}"); } catch { return null; }
}
async function requireUser(req, res) {
  const user = verifyTelegram(req.headers["x-telegram-init-data"]);
  if (!user?.id) { send(res, 401, { error: "Open this Mini App inside Telegram and try again." }); return null; }
  return user;
}
async function telegramMember(channelId, uid) {
  if (!process.env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured in Vercel.");
  const response = await fetch("https://api.telegram.org/bot" + process.env.BOT_TOKEN + "/getChatMember?chat_id=" + encodeURIComponent(channelId) + "&user_id=" + encodeURIComponent(uid));
  const data = await response.json();
  if (!data.ok) {
    if (data.description === "Bad Request: chat not found") {
      throw new Error("Telegram চ্যানেলটি খুঁজে পায়নি। Admin Panel-এ Channel ID ঠিক আছে কি না দেখুন (public হলে @username, private হলে -100 দিয়ে শুরু হওয়া ID) এবং বটটিকে ওই চ্যানেলে Admin করুন।");
    }
    if (data.description === "Forbidden: bot is not a member of the channel chat" || data.description === "Bad Request: not enough rights to get members") {
      throw new Error("বটটি এই চ্যানেলের Admin নয়। Telegram channel settings থেকে বটটিকে Admin করুন।");
    }
    throw new Error(data.description || "Telegram could not verify this channel. Check the channel ID and bot admin permission.");
  }
  return joinedStatuses.includes(data.result?.status) || (data.result?.status === "restricted" && data.result?.is_member === true);
}
function adminAllowed(req) {
  return Boolean(process.env.ADMIN_KEY) && req.headers["x-admin-key"] === process.env.ADMIN_KEY;
}
async function getSettings() {
  return await read("settings/main") || { channels: [], referralBonus: 5, minWithdraw: 50, botUsername: "", deviceProtection: true, ipProtection: true };
}
const bannedMessage = "এক ডিভাইসে একাধিক অ্যাকাউন্ট খোলার কারণে এই অ্যাকাউন্টটি ব্যান করা হয়েছে।";
// The first account seen on a device owns it. Returns the owner's ID if it is someone else.
function deviceOwner(root, uid, deviceHash) {
  const registered = root.devices[deviceHash];
  if (registered) return registered === uid ? null : registered;
  // Accounts created before the device registry existed.
  const first = Object.entries(root.users)
    .filter(([, u]) => u.deviceHash === deviceHash)
    .sort(([, a], [, b]) => Number(a.createdAt || 0) - Number(b.createdAt || 0))[0];
  const owner = first ? first[0] : uid;
  root.devices[deviceHash] = owner;
  return owner === uid ? null : owner;
}
// Pays the referrer once the invited user has verified every required channel and finished every task.
// Paused tasks and tasks with no slots left are not counted, since the user cannot do them.
function creditReferral(root, uid, settings) {
  const profile = root.users[uid];
  if (!profile || profile.status === "blocked" || profile.referralCredited || !profile.referredBy || profile.referredBy === uid) return null;
  const referrer = root.users[String(profile.referredBy)];
  if (!referrer) return null;
  const verified = new Set(profile.verifiedChannels || []);
  if (!(settings.channels || []).every(c => verified.has(String(c.id)))) return null;
  const done = new Set(profile.completedTasks || []);
  const remaining = Object.entries(root.tasks || {}).some(([id, t]) => t && t.active !== false && !done.has(id) && Number(t.completed || 0) < Number(t.limit));
  if (remaining) return null;
  const bonus = Number(settings.referralBonus ?? 5);
  profile.referralCredited = true;
  profile.referralCreditedAt = Date.now();
  profile.referralStatus = "credited";
  referrer.balance = Number(referrer.balance || 0) + bonus;
  referrer.totalEarned = Number(referrer.totalEarned || 0) + bonus;
  referrer.referralCount = Number(referrer.referralCount || 0) + 1;
  referrer.pendingReferralCount = Math.max(0, Number(referrer.pendingReferralCount || 0) - 1);
  return { referrerId: String(profile.referredBy), bonus, balance: referrer.balance, name: String(profile.name || "User").replace(/[<>&]/g, "") };
}
async function notifyReferralBonus(credit) {
  if (!credit) return;
  await notifyTelegram(credit.referrerId, "✅ <b>রেফারেল বোনাস যোগ হয়েছে!</b>\nইউজার: " + credit.name + "\nবোনাস: ৳" + credit.bonus + "\nবর্তমান ব্যালেন্স: ৳" + credit.balance);
}
function values(obj) { return Object.entries(obj || {}).map(([id, value]) => ({ id, ...value })); }
function safeTask(id, d) {
  return { id, title: d.title, description: d.description || "", type: d.type || "channel", channelId: d.channelId || "", channelUrl: d.channelUrl || d.taskUrl || "", reward: d.reward, limit: d.limit, completed: d.completed || 0, active: d.active !== false };
}
function hashValue(value) { return crypto.createHash("sha256").update(String(process.env.ADMIN_KEY || process.env.BOT_TOKEN || "device-lock") + ":" + String(value)).digest("hex"); }
async function notifyTelegram(uid, message) {
  if (!process.env.BOT_TOKEN || !uid) return;
  try { await fetch("https://api.telegram.org/bot" + process.env.BOT_TOKEN + "/sendMessage", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({chat_id:String(uid),text:message,parse_mode:"HTML"}) }); } catch {}
}


export default async function handler(req, res) {
  const origin = process.env.APP_ORIGIN || "https://aslame-bot.vercel.app";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data, X-Admin-Key, X-Device-ID, X-Device-Fingerprint");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  const action = req.query?.action || req.body?.action;
  try {
    if (action === "health") {
      let databaseConnection = false;
      let databaseError = null;
      try {
        await database().ref("/").get();
        databaseConnection = true;
      } catch (error) {
        databaseError = String(error?.code || error?.message || "Database connection failed").slice(0, 200);
      }
      return send(res, databaseConnection ? 200 : 503, {
        ok: databaseConnection,
        service: "𝗕𝗞𝗔𝗦𝗛 𝗜𝗡𝗖𝗢𝗠𝗘 API",
        database: "Firebase Realtime Database",
        firebaseConfigured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON),
        realtimeDatabaseConfigured: Boolean(process.env.FIREBASE_DATABASE_URL),
        databaseConnection,
        ...(databaseError ? { databaseError } : {}),
        telegramConfigured: Boolean(process.env.BOT_TOKEN)
      });
    }
    if (action === "leaderboard" && req.method === "GET") {
      const users = await read("users") || {};
      const ranking = Object.entries(users)
        .filter(([id,u]) => u && u.status !== "blocked" && Number(u.totalEarned || 0) > 0)
        .map(([id,u]) => ({
          id, name: String(u.name || u.username || "User").slice(0,80),
          username: String(u.username || ""), photoUrl: String(u.photoUrl || ""),
          totalEarned: Number(u.totalEarned || 0), referralCount: Number(u.referralCount || 0)
        }))
        .sort((a,b) => b.totalEarned-a.totalEarned)
        .slice(0,10);
      return send(res, 200, ranking);
    }
    if (action === "admin-login" && req.method === "POST") {
      if (!process.env.ADMIN_KEY || req.body?.key !== process.env.ADMIN_KEY) return send(res, 401, { error: "Invalid admin key" });
      return send(res, 200, { ok: true });
    }
    if (String(action || "").startsWith("admin-")) {
      if (!adminAllowed(req)) return send(res, 401, { error: "Admin authentication required" });
      if (action === "admin-settings" && req.method === "GET") return send(res, 200, await getSettings());
      if (action === "admin-settings" && req.method === "POST") {
        const body = req.body || {}, bonus = Number(body.referralBonus), minimum = Number(body.minWithdraw);
        if (!Array.isArray(body.channels) || bonus < 0 || !Number.isFinite(bonus) || minimum < 0 || !Number.isFinite(minimum)) return send(res, 400, { error: "Invalid settings values." });
        const channels = body.channels.map(c => ({ title: String(c.title || "").trim(), id: String(c.id || "").trim(), url: String(c.url || "").trim() }));
        if (channels.some(c => !c.title || !c.id || !/^https:\/\/t\.me\//i.test(c.url))) return send(res, 400, { error: "Each channel needs a title, channel ID and https://t.me/ link." });
        await write("settings/main", { channels, referralBonus: bonus, minWithdraw: minimum, botUsername: String(body.botUsername || "").replace(/^@/, "").trim(), deviceProtection: body.deviceProtection !== false, ipProtection: body.ipProtection !== false });
        return send(res, 200, { ok: true });
      }
      if (action === "admin-tasks" && req.method === "GET") {
        const tasks = await read("tasks") || {};
        return send(res, 200, values(tasks).sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0)).map(t => safeTask(t.id, t)));
      }
      if (action === "admin-tasks" && req.method === "POST") {
        const { title, description="", type="channel", channelUrl="", channelId="", reward, limit } = req.body || {};
        const taskType=type==="screenshot"?"screenshot":"channel";
        if (!String(title || "").trim() || !(Number(reward) > 0) || !(Number(limit) > 0) || (taskType==="channel" && (!String(channelId).trim() || !/^https:\/\/t\.me\//i.test(String(channelUrl))))) return send(res, 400, { error: "Task name, reward, limit and valid Telegram channel details are required for channel tasks." });
        const id = database().ref("tasks").push().key;
        await write("tasks/" + id, { title:String(title).trim(), description:String(description).trim(), type:taskType, channelId:String(channelId).trim(), channelUrl:String(channelUrl).trim(), reward:Number(reward), limit:Math.floor(Number(limit)), completed:0, active:true, createdAt:Date.now() });
        return send(res, 200, { ok: true, id });
      }
      if (action === "admin-task-update" && req.method === "POST") {
        const { id, title, channelId, channelUrl, reward, limit, active } = req.body || {};
        if (!id) return send(res, 400, { error: "Task ID required." });
        const current = await read("tasks/" + String(id));
        if (!current) return send(res, 404, { error: "Task not found." });
        const patchData = {};
        if (title !== undefined) patchData.title = String(title).trim();
        if (channelId !== undefined) patchData.channelId = String(channelId).trim();
        if (channelUrl !== undefined) patchData.channelUrl = String(channelUrl).trim();
        if (reward !== undefined && Number(reward) > 0) patchData.reward = Number(reward);
        if (limit !== undefined && Number(limit) > 0) patchData.limit = Math.floor(Number(limit));
        if (active !== undefined) patchData.active = Boolean(active);
        await patch("tasks/" + String(id), patchData);
        return send(res, 200, { ok: true });
      }
      if (action === "admin-task-delete" && req.method === "POST") {
        if (!req.body?.id) return send(res, 400, { error: "Task ID required." });
        await remove("tasks/" + String(req.body.id));
        return send(res, 200, { ok: true });
      }
      if (action === "admin-withdrawals" && req.method === "GET") {
        const items = await read("withdrawals") || {};
        return send(res, 200, values(items).sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,100));
      }
      if (action === "admin-withdraw-action" && req.method === "POST") {
        const { id, decision, note = "" } = req.body || {};
        if (!id || !["approve", "reject"].includes(decision)) return send(res, 400, { error: "Choose approve or reject." });
        await transactRoot(root => {
          const item = root.withdrawals[String(id)];
          if (!item) throw new Error("Withdrawal request not found.");
          if (item.status !== "pending") throw new Error("This request has already been processed.");
          item.status = decision === "approve" ? "approved" : "rejected";
          item.adminNote = String(note).slice(0,300);
          item.processedAt = Date.now();
          if (decision === "reject") {
            const user = root.users[String(item.uid)];
            if (user) user.balance = Number(user.balance || 0) + Number(item.amount || 0);
          }
          return root;
        });
        return send(res, 200, { ok: true });
      }
      if (action === "admin-users" && req.method === "GET") {
        const users = await read("users") || {};
        return send(res, 200, values(users).sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,200));
      }
      if (action === "admin-user-action" && req.method === "POST") {
        const { uid, operation, amount, note = "" } = req.body || {};
        if (!uid || !["add","subtract","block","unblock"].includes(operation)) return send(res,400,{error:"Select a valid user action."});
        await transactRoot(root => {
          const u=root.users[String(uid)]; if(!u) throw new Error("User not found.");
          if(operation==="add" || operation==="subtract"){
            const n=Number(amount); if(!Number.isFinite(n)||n<=0) throw new Error("Enter a valid amount greater than zero.");
            const current=Number(u.balance||0);
            if(operation==="subtract" && n>current) throw new Error("Balance is not enough to subtract.");
            u.balance=operation==="add"?current+n:current-n;
            u.balanceAdjustments=Number(u.balanceAdjustments||0)+(operation==="add"?n:-n);
            u.lastBalanceNote=String(note).slice(0,200);
          } else { u.status=operation==="block"?"blocked":"active"; u.deviceExempt=operation==="unblock"; u.statusNote=String(note).slice(0,200); }
          root.users[String(uid)]=u; return root;
        });
        return send(res,200,{ok:true});
      }
      if (action === "admin-submissions" && req.method === "GET") {
        const items=await read("submissions")||{};
        return send(res,200,values(items).sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,150));
      }
      if (action === "admin-submission-action" && req.method === "POST") {
        const {id,decision,note=""}=req.body||{};
        if(!id||!["approve","reject"].includes(decision)) return send(res,400,{error:"Choose approve or reject."});
        let credit=null;
        await transactRoot(root=>{
          credit=null;
          const item=root.submissions?.[String(id)]; if(!item) throw new Error("Submission not found.");
          if(item.status!=="pending") throw new Error("This submission has already been reviewed.");
          item.status=decision==="approve"?"approved":"rejected"; item.adminNote=String(note).slice(0,300); item.processedAt=Date.now();
          if(decision==="approve"){
            const u=root.users[String(item.uid)]; const task=root.tasks[String(item.taskId)];
            if(!u||!task) throw new Error("User or task not found.");
            u.balance=Number(u.balance||0)+Number(item.reward||task.reward||0);
            u.totalEarned=Number(u.totalEarned||0)+Number(item.reward||task.reward||0);
            u.completedTasks=[...new Set([...(u.completedTasks||[]),String(item.taskId)])];
            task.completed=Number(task.completed||0)+1; root.tasks[String(item.taskId)]=task; root.users[String(item.uid)]=u;
          }
          root.submissions[String(id)]=item;
          if(decision==="approve") credit=creditReferral(root,String(item.uid),root.settings.main||{});
          return root;
        });
        await notifyReferralBonus(credit);
        return send(res,200,{ok:true});
      }
      return send(res, 404, { error: "Unknown admin action." });
    }

    const user = await requireUser(req, res);
    if (!user) return;
    const uid = String(user.id);
    const existingUser = await read("users/" + uid);
    if (existingUser?.status === "blocked") return send(res,403,{error:existingUser.statusNote === bannedMessage ? bannedMessage : "আপনার অ্যাকাউন্টটি অ্যাডমিন ব্লক করেছেন। সাপোর্টে যোগাযোগ করুন।", banned:true});
    // Only bootstrap (which runs the device check) may create an account.
    if (action !== "bootstrap" && !existingUser) return send(res,403,{error:"অ্যাপটি বন্ধ করে আবার খুলুন।"});
    if (action === "bootstrap" && req.method === "GET") {
      const referralCode = String(req.query?.ref || "");
      const settingsBefore = await getSettings();
      const deviceId=String(req.headers["x-device-id"]||"").slice(0,160);
      const trustedIpHeader=req.headers["x-real-ip"]||req.headers["x-forwarded-for"]||req.headers["x-vercel-forwarded-for"]||req.socket?.remoteAddress||"";
      const ip=String(Array.isArray(trustedIpHeader)?trustedIpHeader[0]:trustedIpHeader).split(",")[0].trim().replace(/^::ffff:/i,"");
      const deviceHash=deviceId?hashValue(deviceId):"";
      const ipHash=ip?hashValue(ip):"";
      const fingerprint=String(req.headers["x-device-fingerprint"]||"").slice(0,200);
      const fingerprintHash=fingerprint?hashValue(fingerprint):"";
      let wasCreated=false, newReferrer=null, banned=false;
      await transactRoot(root => {
        const settings=root.settings.main||settingsBefore;
        wasCreated=false; newReferrer=null; banned=false;
        root.devices ||= {};
        const current=root.users[uid];
        if (current?.status==="blocked") { banned=true; return root; }
        if (settings.deviceProtection!==false && !current?.deviceExempt) {
          if (!deviceHash) throw new Error("ডিভাইস যাচাই করা যায়নি। অ্যাপটি আপডেট করে আবার খুলুন।");
          let owner=deviceOwner(root,uid,deviceHash);
          // New account with cleared storage: same phone details on the same network.
          if (!owner && !current && fingerprintHash && ipHash) {
            owner=Object.entries(root.users).find(([id,u])=>id!==uid&&u.fingerprintHash===fingerprintHash&&u.ipHash===ipHash)?.[0];
            if (owner) root.devices[deviceHash]=owner; // keep the device with its real owner
          }
          if (owner) {
            banned=true;
            root.users[uid]={ ...(current || {telegramId:uid,name:[user.first_name,user.last_name].filter(Boolean).join(" ")||"User",username:user.username||"",balance:0,totalEarned:0,referralCount:0,createdAt:Date.now()}), deviceHash, fingerprintHash, ipHash, status:"blocked", statusNote:bannedMessage, duplicateOf:owner };
            return root;
          }
        }
        if (!current) {
          if(settings.ipProtection!==false && !ipHash) throw new Error("আপনার IP ঠিকানা যাচাই করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।");
          if(settings.ipProtection!==false && ipHash){
            const duplicate=Object.entries(root.users).find(([id,u])=>id!==uid&&u.ipHash===ipHash);
            if(duplicate) throw new Error("এই IP ঠিকানা থেকে আগে একটি অ্যাকাউন্ট খোলা হয়েছে। অন্য নেটওয়ার্ক ব্যবহার করুন বা সাপোর্টে যোগাযোগ করুন।");
          }
          const referrer=referralCode&&referralCode!==uid&&root.users[referralCode]?referralCode:null;
          root.users[uid]={telegramId:uid,name:[user.first_name,user.last_name].filter(Boolean).join(" ")||"User",username:user.username||"",photoUrl:user.photo_url||"",balance:0,totalEarned:0,referralCount:0,pendingReferralCount:0,completedTasks:[],verifiedChannels:[],referredBy:referrer,referralCredited:false,referralStatus:referrer?"pending":"none",deviceHash,fingerprintHash,ipHash,status:"active",createdAt:Date.now()};
          if(referrer){newReferrer=referrer;const ref=root.users[referrer];ref.pendingReferralCount=Number(ref.pendingReferralCount||0)+1;root.users[referrer]=ref;}
          wasCreated=true;
        } else {
          const p=root.users[uid]; p.name=[user.first_name,user.last_name].filter(Boolean).join(" ")||p.name||"User";p.username=user.username||p.username||"";p.photoUrl=user.photo_url||p.photoUrl||"";
          if(deviceHash&&!p.deviceHash)p.deviceHash=deviceHash;if(fingerprintHash&&!p.fingerprintHash)p.fingerprintHash=fingerprintHash;if(ipHash&&!p.ipHash)p.ipHash=ipHash;root.users[uid]=p;
        }
        return root;
      });
      if(banned) return send(res,403,{error:bannedMessage,banned:true});
      let credit=null;
      await transactRoot(root=>{ credit=creditReferral(root,uid,root.settings.main||settingsBefore); return root; });
      await notifyReferralBonus(credit);
      if(wasCreated&&newReferrer) await notifyTelegram(newReferrer,"🎉 <b>আপনার নতুন রেফারেল এসেছে!</b>\nনতুন ইউজার: "+String(user.first_name||"User").replace(/[<>]/g,"")+"\nস্ট্যাটাস: ⏳ Pending\n\nবন্ধু চ্যানেল ভেরিফাই করে সব টাস্ক সম্পন্ন করলে বোনাস যোগ হবে।");
      const [profile, settings, tasks] = await Promise.all([read("users/" + uid), getSettings(), read("tasks")]);
      const botUsername = settings.botUsername || process.env.BOT_USERNAME || "";
      return send(res, 200, { user: { ...profile, telegramId: uid }, settings: { ...settings, botUsername }, tasks: values(tasks || {}).filter(t => t.active !== false).map(t => safeTask(t.id, t)), submissions: values(await read("submissions") || {}).filter(x => x.uid === uid).map(x => ({ taskId:x.taskId, status:x.status })) });
    }
    if (action === "verify-channel" && req.method === "POST") {
      const channelId = String(req.body?.channelId || "");
      if (!channelId) return send(res, 400, { error: "Channel ID required." });
      const isMember = await telegramMember(channelId, uid);
      if (!isMember) return send(res, 200, { joined: false });
      const settings = await getSettings();
      let credit = null;
      await transactRoot(root => {
        const profile = root.users[uid] || {};
        const verified = new Set(profile.verifiedChannels || []);
        verified.add(channelId);
        profile.verifiedChannels = [...verified];
        root.users[uid] = profile;
        credit = creditReferral(root, uid, settings);
        return root;
      });
      await notifyReferralBonus(credit);
      return send(res, 200, { joined: true });
    }
    if (action === "submit-task-screenshot" && req.method === "POST") {
      const taskId=String(req.body?.taskId||""), imageData=String(req.body?.imageData||""), note=String(req.body?.note||"").slice(0,500);
      const task=await read("tasks/"+taskId);
      if(!task||task.active===false||task.type!=="screenshot") return send(res,404,{error:"Screenshot task is unavailable."});
      if(!/^data:image\/(png|jpeg|jpg|webp);base64,/.test(imageData)||imageData.length>900000) return send(res,400,{error:"সঠিক ছবি দিন। ছবির সাইজ 650KB-এর মধ্যে রাখুন।"});
      const id=database().ref("submissions").push().key;
      await transactRoot(root=>{
        const profile=root.users[uid]||{}, completed=profile.completedTasks||[];
        if(completed.includes(taskId)) throw new Error("আপনি এই কাজটি আগেই সম্পন্ন করেছেন।");
        const existing=Object.values(root.submissions||{}).some(x=>x.uid===uid&&x.taskId===taskId&&x.status==="pending");
        if(existing) throw new Error("এই কাজের স্ক্রিনশট আগে থেকেই Pending আছে।");
        root.submissions||={};root.submissions[id]={uid,taskId,title:task.title,reward:Number(task.reward),imageData,note,status:"pending",createdAt:Date.now()};return root;
      });
      return send(res,200,{ok:true,id,status:"pending"});
    }
    if (action === "complete-task" && req.method === "POST") {
      const taskId = String(req.body?.taskId || "");
      if (!taskId) return send(res, 400, { error: "Task ID required." });
      const task = await read("tasks/" + taskId);
      if (!task || task.active === false || task.type==="screenshot") return send(res, 404, { error: "This task requires screenshot submission or is unavailable." });
      if (!await telegramMember(task.channelId, uid)) return send(res, 403, { error: "Join the task channel first, then verify." });
      let reward = 0, credit = null;
      await transactRoot(root => {
        credit = null;
        const freshTask = root.tasks[taskId], profile = root.users[uid] || {};
        if (!freshTask || freshTask.active === false) throw new Error("Task is unavailable.");
        const completed = profile.completedTasks || [];
        if (completed.includes(taskId)) throw new Error("You already completed this task.");
        if (Number(freshTask.completed || 0) >= Number(freshTask.limit)) throw new Error("Task completion limit reached.");
        reward = Number(freshTask.reward);
        freshTask.completed = Number(freshTask.completed || 0) + 1;
        profile.balance = Number(profile.balance || 0) + reward;
        profile.totalEarned = Number(profile.totalEarned || 0) + reward;
        profile.completedTasks = [...completed, taskId];
        root.tasks[taskId] = freshTask;
        root.users[uid] = profile;
        credit = creditReferral(root, uid, root.settings.main || {});
        return root;
      });
      await notifyReferralBonus(credit);
      return send(res, 200, { ok: true, reward });
    }
    if (action === "withdraw" && req.method === "POST") {
      const amount = Number(req.body?.amount), method = String(req.body?.method || ""), account = String(req.body?.account || "").trim();
      if (!(amount > 0) || !Number.isFinite(amount) || !method || !account) return send(res, 400, { error: "Enter a valid amount, payment method and account number." });
      const id = database().ref("withdrawals").push().key;
      await transactRoot(root => {
        const profile = root.users[uid] || {}, settings = root.settings.main || {};
        const balance = Number(profile.balance || 0), minimum = Number(settings.minWithdraw ?? 50);
        if (amount < minimum) throw new Error("Minimum withdrawal is ৳" + minimum + ".");
        if (amount > balance) throw new Error("Insufficient wallet balance.");
        profile.balance = balance - amount;
        root.users[uid] = profile;
        root.withdrawals[id] = { uid, amount, method, account, status: "pending", createdAt: Date.now() };
        return root;
      });
      return send(res, 200, { ok: true, id });
    }
    return send(res, 404, { error: "Unknown action." });
  } catch (error) {
    const message = error?.message || "Request failed.";
    const status = /not found/i.test(message) ? 404 : /already|limit|insufficient|minimum|unavailable|join|below/i.test(message) ? 409 : 400;
    return send(res, status, { error: message });
  }
}
