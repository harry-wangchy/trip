const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function normalizeRoom(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!/^[\w\u4e00-\u9fa5-]{2,32}$/.test(s)) return "";
  return s;
}

async function hashPin(room, pin) {
  const clean = String(pin || "").trim();
  if (!clean) return "";
  const data = new TextEncoder().encode(`xingjian-pin-v1:${room}:${clean}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequestGet({ request, env }) {
  if (!env.TRIP_KV) {
    return json({ error: "云端存储未绑定（TRIP_KV）" }, 500);
  }
  const url = new URL(request.url);
  const room = normalizeRoom(url.searchParams.get("room"));
  const pin = url.searchParams.get("pin") || "";
  if (!room) {
    return json({ error: "房间号格式无效（2–32 位字母、数字、汉字或短横线）" }, 400);
  }

  const raw = await env.TRIP_KV.get(`room:${room}`);
  if (!raw) {
    return json({ error: "房间不存在，请检查房间号或先创建新房间" }, 404);
  }

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return json({ error: "云端数据损坏" }, 500);
  }

  if (record.pinHash) {
    const incomingHash = await hashPin(room, pin);
    if (incomingHash !== record.pinHash) {
      return json({ error: "房间口令不正确", needPin: true }, 403);
    }
  }

  return json({
    ok: true,
    room,
    version: record.version || 1,
    updatedAt: record.updatedAt || "",
    updatedBy: record.updatedBy || "同行人",
    payload: record.payload
  });
}

export async function onRequestPost({ request, env }) {
  if (!env.TRIP_KV) {
    return json({ error: "云端存储未绑定（TRIP_KV）" }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "请求体必须是合法 JSON" }, 400);
  }

  const room = normalizeRoom(body?.room);
  const pin = String(body?.pin || "").trim();
  const mode = body?.mode || "push";
  const nickname = String(body?.nickname || "同行人").trim().slice(0, 24) || "同行人";
  const payload = body?.payload;

  if (!room) {
    return json({ error: "房间号须为 2–32 位字母、数字、汉字或短横线" }, 400);
  }
  if (!payload || typeof payload !== "object") {
    return json({ error: "缺少有效的行程数据" }, 400);
  }

  const existingRaw = await env.TRIP_KV.get(`room:${room}`);
  let pinHash = await hashPin(room, pin);
  let nextVersion = 1;

  if (existingRaw) {
    if (mode === "create") {
      return json({ error: "该房间号已被占用，请换一个或切换到「加入已有房间」" }, 409);
    }
    const existing = JSON.parse(existingRaw);
    if (existing.pinHash) {
      if (pinHash !== existing.pinHash) {
        return json({ error: "房间口令不正确", needPin: true }, 403);
      }
      pinHash = existing.pinHash;
    } else {
      pinHash = "";
    }
    const baseVersion = Number(body?.baseVersion);
    if (mode !== "force" && Number.isFinite(baseVersion) && (existing.version || 1) > baseVersion) {
      return json({
        conflict: true,
        error: "云端已有更新版本",
        serverVersion: existing.version || 1,
        updatedAt: existing.updatedAt || "",
        updatedBy: existing.updatedBy || "同行人",
        payload: existing.payload
      }, 409);
    }
    nextVersion = (existing.version || 1) + 1;
  }

  const updatedAt = new Date().toISOString();
  const toStore = JSON.stringify({
    pinHash,
    version: nextVersion,
    updatedAt,
    updatedBy: nickname,
    payload
  });

  if (toStore.length > 400_000) {
    return json({ error: "行程数据超出云端单房间大小限制" }, 413);
  }

  await env.TRIP_KV.put(`room:${room}`, toStore);

  return json({
    ok: true,
    room,
    version: nextVersion,
    updatedAt,
    updatedBy: nickname
  });
}
