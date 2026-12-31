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
  const result = await database().ref("/").transaction(current => {
    const root = current && typeof current === "object" ? current : rootDefaults();
    root.settings ||= {};
    root.users ||= {};
    root.tasks ||= {};
    root.withdrawals ||= {};
    return mutator(root);
  });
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
  if (!data.ok) throw new Error(data.description || "Telegram could not verify this channel. Check the channel ID and bot admin permission.");
  return joinedStatuses.includes(data.result?.status) || (data.result?.status === "restricted" && data.result?.is_member === true);
}
function adminAllowed(req) {
  return Boolean(process.env.ADMIN_KEY) && req.headers["x-admin-key"] === process.env.ADMIN_KEY;
}
async function getSettings() {
  return await read("settings/main") || { channels: [], referralBonus: 5, minWithdraw: 50, botUsername: "" };
}
function values(obj) { return Object.entries(obj || {}).map(([id, value]) => ({ id, ...value })); }
function safeTask(id, d) {
  return { id, title: d.title, channelId: d.channelId, channelUrl: d.channelUrl, reward: d.reward, limit: d.limit, completed: d.completed || 0, active: d.active !== false };
}

export default async function handler(req, res) {
  const origin = process.env.APP_ORIGIN || "https://aslame-bot.vercel.app";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data, X-Admin-Key");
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
        service: "Aslame Bot API",
        database: "Firebase Realtime Database",
        firebaseConfigured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON),
        realtimeDatabaseConfigured: Boolean(process.env.FIREBASE_DATABASE_URL),
        databaseConnection,
        ...(databaseError ? { databaseError } : {}),
        telegramConfigured: Boolean(process.env.BOT_TOKEN)
      });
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
        await write("settings/main", { channels, referralBonus: bonus, minWithdraw: minimum, botUsername: String(body.botUsername || "").replace(/^@/, "").trim() });
        return send(res, 200, { ok: true });
      }
      if (action === "admin-tasks" && req.method === "GET") {
        const tasks = await read("tasks") || {};
        return send(res, 200, values(tasks).sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0)).map(t => safeTask(t.id, t)));
      }
      if (action === "admin-tasks" && req.method === "POST") {
        const { title, channelUrl, channelId, reward, limit } = req.body || {};
        if (!String(title || "").trim() || !String(channelId || "").trim() || !/^https:\/\/t\.me\//i.test(String(channelUrl || "")) || !(Number(reward) > 0) || !(Number(limit) > 0)) return send(res, 400, { error: "Enter task title, channel ID, Telegram link, reward and completion limit." });
        const id = database().ref("tasks").push().key;
        await write("tasks/" + id, { title: String(title).trim(), channelId: String(channelId).trim(), channelUrl: String(channelUrl).trim(), reward: Number(reward), limit: Math.floor(Number(limit)), completed: 0, active: true, createdAt: Date.now() });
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
        return send(res, 200, values(users).sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,100));
      }
      return send(res, 404, { error: "Unknown admin action." });
    }

    const user = await requireUser(req, res);
    if (!user) return;
    const uid = String(user.id);
    if (action === "bootstrap" && req.method === "GET") {
      const referralCode = String(req.query?.ref || "");
      await transactRoot(root => {
        if (!root.users[uid]) {
          const referrer = referralCode && referralCode !== uid ? referralCode : null;
          root.users[uid] = { telegramId: uid, name: [user.first_name, user.last_name].filter(Boolean).join(" ") || "User", username: user.username || "", balance: 0, referralCount: 0, completedTasks: [], verifiedChannels: [], referredBy: referrer, referralCredited: false, createdAt: Date.now() };
        }
        return root;
      });
      const [profile, settings, tasks] = await Promise.all([read("users/" + uid), getSettings(), read("tasks")]);
      const botUsername = settings.botUsername || process.env.BOT_USERNAME || "";
      return send(res, 200, { user: { ...profile, telegramId: uid }, settings: { ...settings, botUsername }, tasks: values(tasks || {}).filter(t => t.active !== false).map(t => safeTask(t.id, t)) });
    }
    if (action === "verify-channel" && req.method === "POST") {
      const channelId = String(req.body?.channelId || "");
      if (!channelId) return send(res, 400, { error: "Channel ID required." });
      const isMember = await telegramMember(channelId, uid);
      if (!isMember) return send(res, 200, { joined: false });
      const settings = await getSettings();
      const required = (settings.channels || []).some(c => String(c.id) === channelId);
      await transactRoot(root => {
        const profile = root.users[uid] || {};
        const verified = new Set(profile.verifiedChannels || []);
        verified.add(channelId);
        profile.verifiedChannels = [...verified];
        if (required && !profile.referralCredited && profile.referredBy && profile.referredBy !== uid) {
          const referrer = root.users[String(profile.referredBy)];
          if (referrer) {
            const bonus = Number(settings.referralBonus || 0);
            profile.referralCredited = true;
            profile.referralCreditedAt = Date.now();
            referrer.balance = Number(referrer.balance || 0) + bonus;
            referrer.referralCount = Number(referrer.referralCount || 0) + 1;
          }
        }
        root.users[uid] = profile;
        return root;
      });
      return send(res, 200, { joined: true });
    }
    if (action === "complete-task" && req.method === "POST") {
      const taskId = String(req.body?.taskId || "");
      if (!taskId) return send(res, 400, { error: "Task ID required." });
      const task = await read("tasks/" + taskId);
      if (!task || task.active === false) return send(res, 404, { error: "Task is unavailable." });
      if (!await telegramMember(task.channelId, uid)) return send(res, 403, { error: "Join the task channel first, then verify." });
      let reward = 0;
      await transactRoot(root => {
        const freshTask = root.tasks[taskId], profile = root.users[uid] || {};
        if (!freshTask || freshTask.active === false) throw new Error("Task is unavailable.");
        const completed = profile.completedTasks || [];
        if (completed.includes(taskId)) throw new Error("You already completed this task.");
        if (Number(freshTask.completed || 0) >= Number(freshTask.limit)) throw new Error("Task completion limit reached.");
        reward = Number(freshTask.reward);
        freshTask.completed = Number(freshTask.completed || 0) + 1;
        profile.balance = Number(profile.balance || 0) + reward;
        profile.completedTasks = [...completed, taskId];
        root.tasks[taskId] = freshTask;
        root.users[uid] = profile;
        return root;
      });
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
