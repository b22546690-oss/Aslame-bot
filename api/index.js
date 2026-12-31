import admin from "firebase-admin";
import crypto from "node:crypto";

const Field = () => admin.firestore.FieldValue;
function db() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("Firebase is not configured yet. Add FIREBASE_SERVICE_ACCOUNT_JSON in Vercel.");
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  }
  return admin.firestore();
}
const send = (res, status, data) => res.status(status).json(data);
const joinedStatuses = ["creator", "administrator", "member"];

function verifyTelegram(initData) {
  const token = process.env.BOT_TOKEN;
  if (!token || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => \`\${k}=\${v}\`).join("\n");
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
  if (!data.ok) throw new Error(data.description || "Telegram could not verify this channel. Check the channel ID and bot admin permission.");
  return joinedStatuses.includes(data.result?.status) || (data.result?.status === "restricted" && data.result?.is_member === true);
}
function adminAllowed(req) {
  return Boolean(process.env.ADMIN_KEY) && req.headers["x-admin-key"] === process.env.ADMIN_KEY;
}
const settingsRef = store => store.collection("settings").doc("main");
async function getSettings(store) {
  const snap = await settingsRef(store).get();
  return snap.exists ? snap.data() : { channels: [], referralBonus: 5, minWithdraw: 50, botUsername: "" };
}
function safeTask(doc) { const d = doc.data(); return { id: doc.id, title: d.title, channelId: d.channelId, channelUrl: d.channelUrl, reward: d.reward, limit: d.limit, completed: d.completed || 0, active: d.active !== false }; }

export default async function handler(req, res) {
  const origin = process.env.APP_ORIGIN || "https://aslame-bot.vercel.app";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data, X-Admin-Key");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  const action = req.query?.action || req.body?.action;
  try {
    if (action === "health") return send(res, 200, { ok: true, service: "Aslame Bot API", firebaseConfigured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON), telegramConfigured: Boolean(process.env.BOT_TOKEN) });
    if (action === "admin-login" && req.method === "POST") {
      if (!process.env.ADMIN_KEY || req.body?.key !== process.env.ADMIN_KEY) return send(res, 401, { error: "Invalid admin key" });
      return send(res, 200, { ok: true });
    }
    if (String(action || "").startsWith("admin-")) {
      if (!adminAllowed(req)) return send(res, 401, { error: "Admin authentication required" });
      const store = db();
      if (action === "admin-settings" && req.method === "GET") return send(res, 200, await getSettings(store));
      if (action === "admin-settings" && req.method === "POST") {
        const body = req.body || {};
        const bonus = Number(body.referralBonus), minimum = Number(body.minWithdraw);
        if (!Array.isArray(body.channels) || bonus < 0 || !Number.isFinite(bonus) || minimum < 0 || !Number.isFinite(minimum)) return send(res, 400, { error: "Invalid settings values." });
        const channels = body.channels.map(c => ({ title: String(c.title || "").trim(), id: String(c.id || "").trim(), url: String(c.url || "").trim() }));
        if (channels.some(c => !c.title || !c.id || !/^https:\/\/t\.me\//i.test(c.url))) return send(res, 400, { error: "Each channel needs a title, channel ID and https://t.me/ link." });
        await settingsRef(store).set({ channels, referralBonus: bonus, minWithdraw: minimum, botUsername: String(body.botUsername || "").replace(/^@/, "").trim() }, { merge: true });
        return send(res, 200, { ok: true });
      }
      if (action === "admin-tasks" && req.method === "GET") {
        const snap = await store.collection("tasks").orderBy("createdAt", "desc").get();
        return send(res, 200, snap.docs.map(safeTask));
      }
      if (action === "admin-tasks" && req.method === "POST") {
        const { title, channelUrl, channelId, reward, limit } = req.body || {};
        if (!String(title || "").trim() || !String(channelId || "").trim() || !/^https:\/\/t\.me\//i.test(String(channelUrl || "")) || !(Number(reward) > 0) || !(Number(limit) > 0)) return send(res, 400, { error: "Enter task title, channel ID, Telegram link, reward and completion limit." });
        const ref = await store.collection("tasks").add({ title: String(title).trim(), channelId: String(channelId).trim(), channelUrl: String(channelUrl).trim(), reward: Number(reward), limit: Math.floor(Number(limit)), completed: 0, active: true, createdAt: Date.now() });
        return send(res, 200, { ok: true, id: ref.id });
      }
      if (action === "admin-task-update" && req.method === "POST") {
        const { id, title, channelId, channelUrl, reward, limit, active } = req.body || {};
        if (!id) return send(res, 400, { error: "Task ID required." });
        const patch = {};
        if (title !== undefined) patch.title = String(title).trim();
        if (channelId !== undefined) patch.channelId = String(channelId).trim();
        if (channelUrl !== undefined) patch.channelUrl = String(channelUrl).trim();
        if (reward !== undefined && Number(reward) > 0) patch.reward = Number(reward);
        if (limit !== undefined && Number(limit) > 0) patch.limit = Math.floor(Number(limit));
        if (active !== undefined) patch.active = Boolean(active);
        await store.collection("tasks").doc(String(id)).update(patch);
        return send(res, 200, { ok: true });
      }
      if (action === "admin-task-delete" && req.method === "POST") {
        if (!req.body?.id) return send(res, 400, { error: "Task ID required." });
        await store.collection("tasks").doc(String(req.body.id)).delete();
        return send(res, 200, { ok: true });
      }
      if (action === "admin-withdrawals" && req.method === "GET") {
        const snap = await store.collection("withdrawals").orderBy("createdAt", "desc").limit(100).get();
        return send(res, 200, snap.docs.map(d => ({ id: d.id, ...d.data(), account: d.data().account })));
      }
      if (action === "admin-withdraw-action" && req.method === "POST") {
        const { id, decision, note = "" } = req.body || {};
        if (!id || !["approve", "reject"].includes(decision)) return send(res, 400, { error: "Choose approve or reject." });
        await store.runTransaction(async tx => {
          const ref = store.collection("withdrawals").doc(String(id));
          const snap = await tx.get(ref);
          if (!snap.exists) throw new Error("Withdrawal request not found.");
          const item = snap.data();
          if (item.status !== "pending") throw new Error("This request has already been processed.");
          tx.update(ref, { status: decision === "approve" ? "approved" : "rejected", adminNote: String(note).slice(0, 300), processedAt: Date.now() });
          if (decision === "reject") tx.update(store.collection("users").doc(String(item.uid)), { balance: Field().increment(Number(item.amount)) });
        });
        return send(res, 200, { ok: true });
      }
      if (action === "admin-users" && req.method === "GET") {
        const snap = await store.collection("users").orderBy("createdAt", "desc").limit(100).get();
        return send(res, 200, snap.docs.map(d => ({ id: d.id, ...d.data() })));
      }
      return send(res, 404, { error: "Unknown admin action." });
    }

    const user = await requireUser(req, res);
    if (!user) return;
    const store = db(), uid = String(user.id), userRef = store.collection("users").doc(uid);
    if (action === "bootstrap" && req.method === "GET") {
      const referralCode = String(req.query?.ref || "");
      await store.runTransaction(async tx => {
        const existing = await tx.get(userRef);
        if (!existing.exists) {
          const referrer = referralCode && referralCode !== uid ? referralCode : null;
          tx.set(userRef, { telegramId: uid, name: [user.first_name, user.last_name].filter(Boolean).join(" ") || "User", username: user.username || "", balance: 0, referralCount: 0, completedTasks: [], verifiedChannels: [], referredBy: referrer, referralCredited: false, createdAt: Date.now() });
        }
      });
      const [profile, settings, tasks] = await Promise.all([userRef.get(), getSettings(store), store.collection("tasks").where("active", "==", true).get()]);
      const botUsername = settings.botUsername || process.env.BOT_USERNAME || "";
      return send(res, 200, { user: { ...profile.data(), telegramId: uid }, settings: { ...settings, botUsername }, tasks: tasks.docs.map(safeTask) });
    }
    if (action === "verify-channel" && req.method === "POST") {
      const channelId = String(req.body?.channelId || "");
      if (!channelId) return send(res, 400, { error: "Channel ID required." });
      const isMember = await telegramMember(channelId, uid);
      if (!isMember) return send(res, 200, { joined: false });
      const settings = await getSettings(store);
      const required = (settings.channels || []).some(c => String(c.id) === channelId);
      await store.runTransaction(async tx => {
        const snap = await tx.get(userRef), profile = snap.data() || {};
        const verified = new Set(profile.verifiedChannels || []);
        verified.add(channelId);
        const patch = { verifiedChannels: [...verified] };
        if (required && !profile.referralCredited && profile.referredBy && profile.referredBy !== uid) {
          const referrerRef = store.collection("users").doc(String(profile.referredBy));
          const referrer = await tx.get(referrerRef);
          if (referrer.exists) {
            const bonus = Number(settings.referralBonus || 0);
            patch.referralCredited = true;
            patch.referralCreditedAt = Date.now();
            tx.update(referrerRef, { balance: Field().increment(bonus), referralCount: Field().increment(1) });
          }
        }
        tx.set(userRef, patch, { merge: true });
      });
      return send(res, 200, { joined: true });
    }
    if (action === "complete-task" && req.method === "POST") {
      const taskId = String(req.body?.taskId || "");
      if (!taskId) return send(res, 400, { error: "Task ID required." });
      const taskRef = store.collection("tasks").doc(taskId);
      const taskSnap = await taskRef.get();
      if (!taskSnap.exists || taskSnap.data().active === false) return send(res, 404, { error: "Task is unavailable." });
      const task = taskSnap.data();
      if (!await telegramMember(task.channelId, uid)) return send(res, 403, { error: "Join the task channel first, then verify." });
      const result = await store.runTransaction(async tx => {
        const [freshTask, profile] = await Promise.all([tx.get(taskRef), tx.get(userRef)]);
        if (!freshTask.exists || freshTask.data().active === false) throw new Error("Task is unavailable.");
        const completed = profile.data()?.completedTasks || [];
        if (completed.includes(taskId)) throw new Error("You already completed this task.");
        if (Number(freshTask.data().completed || 0) >= Number(freshTask.data().limit)) throw new Error("Task completion limit reached.");
        const reward = Number(freshTask.data().reward);
        tx.update(taskRef, { completed: Field().increment(1) });
        tx.set(userRef, { balance: Field().increment(reward), completedTasks: Field().arrayUnion(taskId) }, { merge: true });
        return { reward };
      });
      return send(res, 200, { ok: true, ...result });
    }
    if (action === "withdraw" && req.method === "POST") {
      const amount = Number(req.body?.amount), method = String(req.body?.method || ""), account = String(req.body?.account || "").trim();
      if (!(amount > 0) || !Number.isFinite(amount) || !method || !account) return send(res, 400, { error: "Enter a valid amount, payment method and account number." });
      const withdrawalRef = store.collection("withdrawals").doc();
      await store.runTransaction(async tx => {
        const [profile, settings] = await Promise.all([tx.get(userRef), tx.get(settingsRef(store))]);
        const balance = Number(profile.data()?.balance || 0), minimum = Number(settings.data()?.minWithdraw ?? 50);
        if (amount < minimum) throw new Error("Minimum withdrawal is ৳" + minimum + ".");
        if (amount > balance) throw new Error("Insufficient wallet balance.");
        tx.update(userRef, { balance: Field().increment(-amount) });
        tx.set(withdrawalRef, { uid, amount, method, account, status: "pending", createdAt: Date.now() });
      });
      return send(res, 200, { ok: true, id: withdrawalRef.id });
    }
    return send(res, 404, { error: "Unknown action." });
  } catch (error) {
    const message = error?.message || "Request failed.";
    const status = /not found/i.test(message) ? 404 : /already|limit|insufficient|minimum|unavailable|join|below/i.test(message) ? 409 : 400;
    return send(res, status, { error: message });
  }
}