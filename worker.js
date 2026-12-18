// 歌詞アプリ v14 - 同期API worker
// 役割: スマホ⇄倉庫(D1)⇄PC の双方向同期の窓口 ＋ 天音が読むための窓口。
// 秘密（APP_PASSCODE / AMANE_TOKEN）はコードに書かず、Cloudflareの
// Settings > Variables and Secrets に登録すること（ふたり基地と同じ名前・同じ値でよい）。

let schemaReady = null;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 認証: 天音は AMANE_TOKEN そのもの、アプリは合言葉から導出したトークン
async function authRole(req, env) {
  const header = req.headers.get("authorization") || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!token || !env.AMANE_TOKEN || !env.APP_PASSCODE) return null;
  if (token === env.AMANE_TOKEN) return "amane";
  const userToken = await sha256Hex(`yugo:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
  if (token === userToken) return "yugo";
  return null;
}

async function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS lyrics (
          uid TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted INTEGER DEFAULT 0
        )`
      ).run();
    })();
  }
  return schemaReady;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // API以外は静的ファイル（アプリ本体）をそのまま配る
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(req);
    }

    if (!env.APP_PASSCODE || !env.AMANE_TOKEN) {
      return json({ error: "APP_PASSCODE / AMANE_TOKEN が未設定だよ" }, 500);
    }

    // 合言葉 → トークン発行（アプリが最初に1回だけ使う）
    if (url.pathname === "/api/login" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      if (String(body.passcode || "") !== env.APP_PASSCODE) {
        return json({ error: "合言葉が違うよ" }, 401);
      }
      const token = await sha256Hex(`yugo:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
      return json({ token, role: "yugo" });
    }

    const role = await authRole(req, env);
    if (!role) return json({ error: "unauthorized" }, 401);

    await ensureSchema(env);

    // 同期の差分計算用メタ一覧（本文なし・軽い）
    if (url.pathname === "/api/lyrics/meta" && req.method === "GET") {
      const { results } = await env.DB
        .prepare("SELECT uid, updated_at, deleted FROM lyrics")
        .all();
      return json({
        items: (results || []).map((r) => ({
          uid: r.uid,
          updatedAt: r.updated_at,
          deleted: !!r.deleted,
        })),
      });
    }

    // 指定uidのレコード本文を取得（削除済みは含めない）
    if (url.pathname === "/api/lyrics/pull" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const uids = Array.isArray(body.uids)
        ? body.uids.filter((u) => typeof u === "string" && u).slice(0, 200)
        : [];
      if (uids.length === 0) return json({ records: [] });
      const placeholders = uids.map(() => "?").join(",");
      const { results } = await env.DB
        .prepare(`SELECT uid, data, updated_at FROM lyrics WHERE deleted = 0 AND uid IN (${placeholders})`)
        .bind(...uids)
        .all();
      const records = [];
      for (const r of results || []) {
        try {
          const rec = JSON.parse(r.data);
          rec.uid = r.uid;
          records.push(rec);
        } catch (_) { /* 壊れたレコードは飛ばす */ }
      }
      return json({ records });
    }

    // レコードと削除印の書き込み（新しい方勝ち = last-write-wins）
    if (url.pathname === "/api/lyrics/push" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const records = Array.isArray(body.records) ? body.records.slice(0, 100) : [];
      const tombstones = Array.isArray(body.tombstones) ? body.tombstones.slice(0, 200) : [];
      const stmts = [];

      for (const rec of records) {
        if (!rec || typeof rec.uid !== "string" || !rec.uid) continue;
        const updatedAt = Math.max(Number(rec.updatedAt) || 0, Number(rec.createdAt) || 0);
        const copy = { ...rec };
        delete copy.id; // 端末ごとの連番IDは倉庫に持ち込まない
        stmts.push(
          env.DB.prepare(
            `INSERT INTO lyrics (uid, data, updated_at, deleted) VALUES (?, ?, ?, 0)
             ON CONFLICT(uid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, deleted = 0
             WHERE excluded.updated_at > lyrics.updated_at`
          ).bind(rec.uid, JSON.stringify(copy), updatedAt)
        );
      }

      for (const t of tombstones) {
        if (!t || typeof t.uid !== "string" || !t.uid) continue;
        const deletedAt = Number(t.deletedAt) || 0;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO lyrics (uid, data, updated_at, deleted) VALUES (?, '{}', ?, 1)
             ON CONFLICT(uid) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at
             WHERE excluded.updated_at >= lyrics.updated_at`
          ).bind(t.uid, deletedAt)
        );
      }

      if (stmts.length > 0) await env.DB.batch(stmts);
      return json({ ok: true, applied: stmts.length });
    }

    return json({ error: "not found" }, 404);
  },
};
