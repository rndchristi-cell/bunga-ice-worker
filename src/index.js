export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
  return new Response(null, { headers: corsHeaders });
}

const url = new URL(request.url);
    if (
  url.pathname === "/qris-setup" &&
  ["GET", "POST"].includes(request.method)
) {
  if (!adminAuthorized(request, env)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="Bunga Ice QRIS Setup"',
      },
    });
  }

  return handleQrisSetup(request, env);
}
if (request.method === "GET" && url.pathname === "/admin") {
  return handleAdminDashboard(request, env);
}

if (url.pathname === "/api/catalog" && request.method === "GET") {
  return handleCatalog(env, corsHeaders);
}

if (url.pathname.startsWith("/media/") && request.method === "GET") {
  return handleMedia(request, env);
}


if (url.pathname === "/api/admin/login" && request.method === "POST") {
  if (!env.BUNGA_ICE_DB) {
    return jsonResponse({ success: false, error: "Database belum terpasang" }, 503, corsHeaders);
  }

  if (!adminAuthorized(request, env)) {
    return jsonResponse({ success: false, error: "Username atau password salah" }, 401, corsHeaders);
  }

  const session = await createAdminSession(env);

  return jsonResponse({
    success: true,
    token: session.token,
    expiresAt: session.expiresAt
  }, 200, corsHeaders);
}

if (url.pathname === "/api/admin/logout" && request.method === "POST") {
  if (!await validateAdminSession(request, env)) {
    return jsonResponse({ success: false, error: "Sesi tidak valid" }, 401, corsHeaders);
  }

  await revokeAdminSession(request, env);

  return jsonResponse({ success: true }, 200, corsHeaders);
}

if (url.pathname.startsWith("/api/admin/")) {
  return handleAdminApi(request, env, corsHeaders, url);
}


if (request.method !== "POST") {
  return new Response("Method not allowed", { status: 405, headers: corsHeaders });
}

    let body;
    try {
      body = await request.json();
    } catch (err) {
      return new Response("Invalid JSON", { status: 400, headers: corsHeaders });
    }
    if (url.pathname === "/api/payment/create" && request.method === "POST") {
  return handleCreatePayment(body, env, corsHeaders);
}

    if (body.orderCode) {
      return handleNewOrder(body, env, corsHeaders);
    }

    return new Response("Unrecognized payload", { status: 400, headers: corsHeaders });
  },
};

async function handleCatalog(env, corsHeaders) {
  if (!env.BUNGA_ICE_DB) {
    return jsonResponse({ success: false, error: "D1 belum terpasang" }, 503, corsHeaders);
  }
  const products = await env.BUNGA_ICE_DB.prepare(`
    SELECT p.id, p.name, p.slug, p.description, p.base_price AS harga,
           p.is_available AS tersedia, p.is_active AS aktif, p.sort_order,
           c.name AS kategori
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.is_active = 1 AND p.is_available = 1
    ORDER BY p.sort_order, p.name
  `).all();
  const groups = await env.BUNGA_ICE_DB.prepare(`
    SELECT vg.id AS group_id, vg.product_id, vg.name AS grup,
           vg.input_type AS tipe, vg.is_required AS wajib,
           v.id AS id_varian, v.name AS nama_varian,
           v.price_delta AS tambah_harga
    FROM variant_groups vg
    LEFT JOIN variants v ON v.group_id = vg.id AND v.is_active = 1
    WHERE vg.is_active = 1
    ORDER BY vg.product_id, vg.sort_order, v.sort_order
  `).all();
  const images = await env.BUNGA_ICE_DB.prepare(`
    SELECT product_id, object_key, alt_text, sort_order
    FROM product_images WHERE is_active = 1
    ORDER BY product_id, sort_order
  `).all();
  const imageMap = {};
  for (const image of images.results || []) {
    (imageMap[image.product_id] ||= []).push(`/media/${encodeURIComponent(image.object_key)}`);
  }
  const variantMap = {};
  for (const row of groups.results || []) {
    const product = (variantMap[row.product_id] ||= {});
    const list = (product[row.grup] ||= []);
    if (row.id_varian) list.push({
      id_varian: row.id_varian,
      nama_varian: row.nama_varian,
      tambah_harga: Number(row.tambah_harga || 0),
      aktif: true,
      wajib: Boolean(row.wajib),
      tipe: row.tipe,
    });
  }
  return jsonResponse({
    produk: (products.results || []).map((p) => ({
      id: p.id, nama: p.name, harga: Number(p.harga), foto: imageMap[p.id] || [],
      deskripsi: p.description, aktif: Boolean(p.aktif), tersedia: Boolean(p.tersedia),
      kategori: p.kategori || "Menu",
    })),
    varian: variantMap,
    config: { toko: "Bunga Ice and Snack" },
  }, 200, corsHeaders);
}

async function handleMedia(request, env) {
  if (!env.BUNGA_ICE_ASSETS) return new Response("R2 belum terpasang", { status: 503 });
  const url = new URL(request.url);
  const key = decodeURIComponent(url.pathname.slice("/media/".length));
  if (!key || key.includes("..")) return new Response("Invalid asset key", { status: 400 });
  const object = await env.BUNGA_ICE_ASSETS.get(key);
  if (!object) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  return new Response(object.body, { headers });
}

async function hashAdminToken(token) {
  const data = new TextEncoder().encode(token);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function createAdminSession(env) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  const tokenHash = await hashAdminToken(token);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await env.BUNGA_ICE_DB.prepare(`
    INSERT INTO admin_sessions (token_hash, expires_at)
    VALUES (?, ?)
  `).bind(tokenHash, expiresAt).run();

  return { token, expiresAt };
}

async function validateAdminSession(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;

  const token = auth.slice(7);
  if (!token) return false;

  const tokenHash = await hashAdminToken(token);
  const session = await env.BUNGA_ICE_DB.prepare(`
    SELECT token_hash FROM admin_sessions
    WHERE token_hash = ? AND expires_at > ?
  `).bind(tokenHash, new Date().toISOString()).first();

  return Boolean(session);
}

async function revokeAdminSession(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return;

  const token = auth.slice(7);
  if (!token) return;

  const tokenHash = await hashAdminToken(token);
  await env.BUNGA_ICE_DB.prepare(`
    DELETE FROM admin_sessions WHERE token_hash = ?
  `).bind(tokenHash).run();
}


function adminAuthorized(request, env) {
  const auth = request.headers.get("Authorization");
  return Boolean(auth && env.ADMIN_PASSWORD && checkAuth(auth, env.ADMIN_PASSWORD));
}

async function handleAdminApi(request, env, corsHeaders, url) {
  if (!await validateAdminSession(request, env)) {
  return jsonResponse({ success: false, error: "Sesi admin tidak valid atau sudah berakhir" }, 401, corsHeaders);
}
  if (!env.BUNGA_ICE_DB) return jsonResponse({ success: false, error: "D1 belum terpasang" }, 503, corsHeaders);
  
  
if (url.pathname === "/api/admin/products" && request.method === "POST") {
  const body = await request.json();

  const name = String(body.name || "").trim();
  const description = String(body.description || "").trim();
  const basePrice = Number(body.base_price);
  const categoryId = body.category_id ? String(body.category_id) : null;

  if (!name || !Number.isFinite(basePrice) || basePrice < 0) {
    return jsonResponse({
      success: false,
      error: "Nama produk dan harga yang valid wajib diisi"
    }, 400, corsHeaders);
  }

  if (categoryId) {
    const category = await env.BUNGA_ICE_DB.prepare(`
      SELECT id FROM categories WHERE id = ?
    `).bind(categoryId).first();

    if (!category) {
      return jsonResponse({
        success: false,
        error: "Kategori tidak ditemukan"
      }, 400, corsHeaders);
    }
  }

  const slug = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const duplicate = await env.BUNGA_ICE_DB.prepare(`
    SELECT id FROM products
    WHERE slug = ?
  `).bind(slug).first();

  if (duplicate) {
    return jsonResponse({
      success: false,
      error: "Nama produk tersebut sudah digunakan"
    }, 409, corsHeaders);
  }

  const next = await env.BUNGA_ICE_DB.prepare(`
    SELECT MAX(CAST(SUBSTR(id, 2) AS INTEGER)) AS last_id
    FROM products
    WHERE id GLOB 'P[0-9]*'
  `).first();

  const id = `P${String(Number(next?.last_id || 0) + 1).padStart(3, "0")}`;

  await env.BUNGA_ICE_DB.prepare(`
    INSERT INTO products (
      id, category_id, name, slug, description,
      base_price, is_active, is_available, sort_order
    )
    VALUES (
      ?, ?, ?, ?, ?, ?, 1, 1,
      COALESCE((SELECT MAX(sort_order) + 1 FROM products), 0)
    )
  `).bind(
    id,
    categoryId,
    name,
    slug,
    description,
    Math.round(basePrice)
  ).run();

  return jsonResponse({
    success: true,
    product: { id, name, slug }
  }, 201, corsHeaders);
}

  if (url.pathname === "/api/admin/products" && request.method === "PUT") {
  const body = await request.json();

  if (!body.id || !body.name || !Number.isFinite(Number(body.base_price))) {
    return jsonResponse({
      success: false,
      error: "id, name, dan base_price wajib diisi"
    }, 400, corsHeaders);
  }

  const categoryId = body.category_id
    ? String(body.category_id)
    : null;

  if (categoryId) {
    const category = await env.BUNGA_ICE_DB.prepare(`
      SELECT id FROM categories WHERE id = ?
    `).bind(categoryId).first();

    if (!category) {
      return jsonResponse({
        success: false,
        error: "Kategori tidak ditemukan"
      }, 400, corsHeaders);
    }
  }

  await env.BUNGA_ICE_DB.prepare(`
    UPDATE products
    SET
      name = ?,
      description = ?,
      base_price = ?,
      is_active = ?,
      is_available = ?,
      sort_order = ?,
      category_id = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(
    String(body.name).trim(),
    String(body.description || "").trim(),
    Math.max(0, Math.round(Number(body.base_price))),
    body.is_active === false ? 0 : 1,
    body.is_available === false ? 0 : 1,
    Number.isFinite(Number(body.sort_order)) ? Number(body.sort_order) : 0,
    categoryId,
    String(body.id)
  ).run();

  return jsonResponse({ success: true }, 200, corsHeaders);
}
if (url.pathname === "/api/admin/products" && request.method === "GET") {
  const data = await env.BUNGA_ICE_DB.prepare(`
    SELECT
      p.id,
      p.name,
      p.description,
      p.base_price,
      p.is_active,
      p.is_available,
      p.sort_order,
      p.category_id,
      c.name AS category_name
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    ORDER BY p.sort_order, p.name
  `).all();

  return jsonResponse({ products: data.results || [] }, 200, corsHeaders);
}
  
if (
  url.pathname === "/api/admin/categories" &&
  request.method === "GET"
) {
  const data = await env.BUNGA_ICE_DB.prepare(`
    SELECT id, name, sort_order, is_active
    FROM categories
    WHERE is_active = 1
    ORDER BY sort_order, name
  `).all();

  return jsonResponse({
    categories: data.results || []
  }, 200, corsHeaders);
}

  if (url.pathname === "/api/admin/categories" && request.method === "POST") {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 60);

    if (!name) {
      return jsonResponse({ success: false, error: "Nama kategori wajib diisi" }, 400, corsHeaders);
    }

    const duplicate = await env.BUNGA_ICE_DB.prepare(`
      SELECT id FROM categories
      WHERE lower(name) = lower(?)
      LIMIT 1
    `).bind(name).first();

    if (duplicate) {
      return jsonResponse({ success: false, error: "Kategori dengan nama tersebut sudah ada" }, 409, corsHeaders);
    }

    const id = crypto.randomUUID();

    await env.BUNGA_ICE_DB.prepare(`
      INSERT INTO categories (id, name, sort_order, is_active)
      VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM categories), 0), 1)
    `).bind(id, name).run();

    return jsonResponse({ success: true, category: { id, name } }, 201, corsHeaders);
  }
    // GET daftar foto produk
  if (url.pathname === "/api/admin/images" && request.method === "GET") {
    const productId = url.searchParams.get("product_id");

    if (!productId) {
      return jsonResponse({
        success: false,
        error: "product_id wajib diisi"
      }, 400, corsHeaders);
    }

    const data = await env.BUNGA_ICE_DB.prepare(`
      SELECT id, product_id, object_key, alt_text, sort_order
      FROM product_images
      WHERE product_id = ? AND is_active = 1
      ORDER BY sort_order
    `).bind(productId).all();

    return jsonResponse({
      images: data.results || []
    }, 200, corsHeaders);
  }

  // DELETE foto produk
  const imageMatch = url.pathname.match(/^\/api\/admin\/images\/([^/]+)$/);

  if (imageMatch && request.method === "DELETE") {
    const imageId = imageMatch[1];

    const image = await env.BUNGA_ICE_DB.prepare(`
      SELECT id, object_key
      FROM product_images
      WHERE id = ?
    `).bind(imageId).first();

    if (!image) {
      return jsonResponse({
        success: false,
        error: "Foto tidak ditemukan"
      }, 404, corsHeaders);
    }

    if (!env.BUNGA_ICE_ASSETS) {
      return jsonResponse({
        success: false,
        error: "R2 belum terpasang"
      }, 503, corsHeaders);
    }

    await env.BUNGA_ICE_DB.prepare(`
      DELETE FROM product_images WHERE id = ?
    `).bind(imageId).run();

    await env.BUNGA_ICE_ASSETS.delete(image.object_key);

    return jsonResponse({
      success: true
    }, 200, corsHeaders);
  }
  

  if (url.pathname === "/api/admin/variants" && request.method === "GET") {
    const productId = url.searchParams.get("product_id");
    if (!productId) return jsonResponse({ success: false, error: "product_id wajib diisi" }, 400, corsHeaders);
    const groups = await env.BUNGA_ICE_DB.prepare(`SELECT id, name, input_type, is_required, sort_order, is_active FROM variant_groups WHERE product_id = ? ORDER BY sort_order, name`).bind(productId).all();
    const variants = await env.BUNGA_ICE_DB.prepare(`SELECT v.id, v.group_id, v.name, v.price_delta, v.sort_order, v.is_active FROM variants v JOIN variant_groups g ON g.id = v.group_id WHERE g.product_id = ? ORDER BY v.group_id, v.sort_order, v.name`).bind(productId).all();
    return jsonResponse({ groups: groups.results || [], variants: variants.results || [] }, 200, corsHeaders);
  }
  if (url.pathname === "/api/admin/variants" && request.method === "PUT") {
    const body = await request.json();
    const productId = String(body.product_id || "");
    if (!productId || !Array.isArray(body.groups)) return jsonResponse({ success: false, error: "product_id dan groups wajib diisi" }, 400, corsHeaders);
    const statements = [env.BUNGA_ICE_DB.prepare(`UPDATE variant_groups SET is_active = 0 WHERE product_id = ?`).bind(productId)];
    for (const [gi, group] of body.groups.entries()) {
      const groupId = String(group.id || `VG-${productId}-${crypto.randomUUID().slice(0, 8)}`);
      statements.push(env.BUNGA_ICE_DB.prepare(`INSERT INTO variant_groups (id, product_id, name, input_type, is_required, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET name=excluded.name,input_type=excluded.input_type,is_required=excluded.is_required,sort_order=excluded.sort_order,is_active=1`).bind(groupId, productId, String(group.name || "Pilihan").trim(), String(group.input_type || "radio"), group.is_required ? 1 : 0, gi));
      for (const [vi, variant] of (Array.isArray(group.variants) ? group.variants : []).entries()) {
        const variantId = String(variant.id || `V-${crypto.randomUUID().slice(0, 8)}`);
        statements.push(env.BUNGA_ICE_DB.prepare(`INSERT INTO variants (id, group_id, name, price_delta, sort_order, is_active) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET group_id=excluded.group_id,name=excluded.name,price_delta=excluded.price_delta,sort_order=excluded.sort_order,is_active=1`).bind(variantId, groupId, String(variant.name || "").trim(), Math.round(Number(variant.price_delta || 0)), vi));
      }
    }
    await env.BUNGA_ICE_DB.batch(statements);
    return jsonResponse({ success: true }, 200, corsHeaders);
  }
  if (url.pathname === "/api/admin/orders" && request.method === "GET") {
  const date = url.searchParams.get("date");
  const status = url.searchParams.get("status");

  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({
      success: false,
      error: "Format tanggal tidak valid"
    }, 400, corsHeaders);
  }

  let query = "SELECT * FROM orders WHERE 1=1";
  const params = [];

  if (date) {
    query += " AND date(created_at, '+7 hours') = ?";
    params.push(date);
  }

  if (status) {
    query += " AND status = ?";
    params.push(status);
  }

  query += " ORDER BY created_at DESC LIMIT 100";

  const result = await env.BUNGA_ICE_DB
    .prepare(query)
    .bind(...params)
    .all();

  return jsonResponse({
    orders: result.results || []
  }, 200, corsHeaders);
}
  const orderDetailMatch = url.pathname.match(
  /^\/api\/admin\/orders\/(?!summary$)([^/]+)$/
);

if (orderDetailMatch && request.method === "GET") {
  const orderId = orderDetailMatch[1];

  const order = await env.BUNGA_ICE_DB
    .prepare("SELECT * FROM orders WHERE id = ?")
    .bind(orderId)
    .first();

  if (!order) {
    return jsonResponse({
      success: false,
      error: "Order tidak ditemukan"
    }, 404, corsHeaders);
  }

  const items = await env.BUNGA_ICE_DB
    .prepare(`
      SELECT id, order_id, product_id, product_name_snapshot,
             unit_price_snapshot, quantity, variants_json, subtotal
      FROM order_items
      WHERE order_id = ?
      ORDER BY rowid
    `)
    .bind(orderId)
    .all();

  return jsonResponse({
    order,
    items: items.results || []
  }, 200, corsHeaders);
}
  
if (
  url.pathname === "/api/admin/orders/summary" &&
  request.method === "GET"
) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");

  if (
    !from ||
    !to ||
    !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
    from > to
  ) {
    return jsonResponse({
      success: false,
      error: "Rentang tanggal tidak valid"
    }, 400, corsHeaders);
  }

  const totals = await env.BUNGA_ICE_DB.prepare(`
    SELECT
      COUNT(*) AS order_count,
      COALESCE(
        SUM(
          CASE
            WHEN status IN ('diterima', 'selesai') THEN total
            ELSE 0
          END
        ), 0
      ) AS total,
      SUM(CASE WHEN status = 'selesai' THEN 1 ELSE 0 END)
        AS completed_count,
      SUM(CASE WHEN status = 'dibatalkan' THEN 1 ELSE 0 END)
        AS cancelled_count
    FROM orders
    WHERE date(created_at, '+7 hours') BETWEEN ? AND ?
  `).bind(from, to).first();

  const days = await env.BUNGA_ICE_DB.prepare(`
    SELECT
      date(created_at, '+7 hours') AS order_date,
      COUNT(*) AS order_count,
      COALESCE(
        SUM(
          CASE
            WHEN status IN ('diterima', 'selesai') THEN total
            ELSE 0
          END
        ), 0
      ) AS total
    FROM orders
    WHERE date(created_at, '+7 hours') BETWEEN ? AND ?
    GROUP BY date(created_at, '+7 hours')
    ORDER BY order_date
  `).bind(from, to).all();

  return jsonResponse({
    totals,
    days: days.results || []
  }, 200, corsHeaders);
}

  const orderStatusMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/status$/);
  if (orderStatusMatch && request.method === "PUT") {
    const body = await request.json();
    const allowed = ["menunggu_bukti", "diterima", "masalah", "selesai", "dibatalkan"];
    if (!allowed.includes(body.status)) return jsonResponse({ success: false, error: "Status tidak valid" }, 400, corsHeaders);
    await env.BUNGA_ICE_DB.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?`).bind(body.status, orderStatusMatch[1]).run();
    return jsonResponse({ success: true }, 200, corsHeaders);
  }
  if (url.pathname === "/api/admin/settings" && request.method === "GET") {
    const result = await env.BUNGA_ICE_DB.prepare(`SELECT key, value FROM store_settings ORDER BY key`).all();
    return jsonResponse({ settings: result.results || [] }, 200, corsHeaders);
  }
  if (url.pathname === "/api/admin/settings" && request.method === "PUT") {
    const body = await request.json();
    if (!body || typeof body !== "object") return jsonResponse({ success: false, error: "Format setting tidak valid" }, 400, corsHeaders);
    const entries = Object.entries(body).filter(([key, value]) => /^[a-z0-9_]{1,50}$/.test(key) && typeof value === "string");
    await env.BUNGA_ICE_DB.batch(entries.map(([key, value]) => env.BUNGA_ICE_DB.prepare(`INSERT INTO store_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`).bind(key, value.slice(0, 500))));
    return jsonResponse({ success: true }, 200, corsHeaders);
  }
  if (url.pathname === "/api/admin/upload" && request.method === "POST") {
    if (!env.BUNGA_ICE_ASSETS) return jsonResponse({ success: false, error: "R2 belum terpasang" }, 503, corsHeaders);
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return jsonResponse({ success: false, error: "file wajib diisi" }, 400, corsHeaders);
    if (!file.type.startsWith("image/") || file.size > 5 * 1024 * 1024) return jsonResponse({ success: false, error: "File harus gambar maksimal 5MB" }, 400, corsHeaders);
    const safeName = file.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    const productId = String(form.get("product_id") || "");
    const key = `products/${crypto.randomUUID()}-${safeName}`;
    await env.BUNGA_ICE_ASSETS.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
    if (productId) {
      const product = await env.BUNGA_ICE_DB.prepare(`SELECT id FROM products WHERE id = ?`).bind(productId).first();
      if (!product) return jsonResponse({ success: false, error: "Produk tidak ditemukan" }, 404, corsHeaders);
      const imageId = crypto.randomUUID();
      await env.BUNGA_ICE_DB.prepare(`INSERT INTO product_images (id, product_id, object_key, alt_text, sort_order) VALUES (?, ?, ?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM product_images WHERE product_id = ?), 0))`).bind(imageId, productId, key, file.name.slice(0, 120), productId).run();
    }
    return jsonResponse({ success: true, object_key: key, url: `/media/${encodeURIComponent(key)}`, product_id: productId || null }, 201, corsHeaders);
  }
  return jsonResponse({ success: false, error: "Admin route tidak ditemukan" }, 404, corsHeaders);
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
}

async function handleQrisSetup(request, env) {
  if (!env.QRISLY_API_KEY) {
    return new Response("QRISLY_API_KEY belum disetel", {
      status: 503
    });
  }

  if (request.method === "GET") {
    return new Response(`<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Setup QRIS Bunga Ice</title>
</head>
<body style="font-family:system-ui;padding:24px;max-width:500px;margin:auto">
<h2>Upload QRIS Bunga Ice</h2>
<form method="POST" enctype="multipart/form-data">
<label>File QRIS asli (PNG/JPG)</label>
<p><input type="file" name="qris_image" accept="image/png,image/jpeg" required></p>
<button type="submit">Upload ke QRISLY Sandbox</button>
</form>
</body>
</html>`, {
      headers: { "Content-Type": "text/html; charset=utf-8" }
    });
  }

  try {
    const form = await request.formData();
    const file = form.get("qris_image");

    if (!(file instanceof File)) {
      return new Response("File QRIS wajib dipilih", { status: 400 });
    }

    if (
      !["image/png", "image/jpeg"].includes(file.type) ||
      file.size > 5 * 1024 * 1024
    ) {
      return new Response("File harus PNG/JPG maksimal 5 MB", {
        status: 400
      });
    }

    const uploadForm = new FormData();
    uploadForm.append("name", "Bunga Ice and Snack");
    uploadForm.append("qris_image", file, file.name);

    const response = await fetch(
      "https://api-sandbox.collaborator.komerce.id/user/api/v1/qrisly/upload-qris",
      {
        method: "POST",
        headers: {
          "X-API-Key": env.QRISLY_API_KEY
        },
        body: uploadForm
      }
    );

    const rawResponse = await response.text();

let result = {};
try {
  result = JSON.parse(rawResponse);
} catch {
  result = {};
}

if (
  !response.ok ||
  result.meta?.status !== "success" ||
  !result.data?.qris_id
) {
  console.log("QRISLY upload gagal:", response.status, rawResponse);

  return new Response(
    `QRISLY menolak upload.\nHTTP Status: ${response.status}\nRespons: ${rawResponse.slice(0, 500)}`,
    {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    }
  );
}
    const qrisId = String(result.data.qris_id);

    

    return new Response(
     `QRIS berhasil diunggah ke Sandbox QRISLY.\n\nqris_id: ${qrisId}\n\nSimpan ID ini untuk konfigurasi Preview.`,
      {
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      }
    );
  } catch (error) {
    console.log("QRIS setup error:", error.message);
    return new Response("Terjadi kesalahan saat upload QRIS.", {
      status: 500
    });
  }
}

async function handleCreatePayment(body, env, corsHeaders) {
  try {
    if (!env.BUNGA_ICE_DB) {
      throw new Error("D1 belum terpasang");
    }

    const missingQrislyConfig = [];
    if (!String(env.QRISLY_API_KEY || "").trim()) {
      missingQrislyConfig.push("QRISLY_API_KEY");
    }
    if (!String(env.QRISLY_QRIS_ID || "").trim()) {
      missingQrislyConfig.push("QRISLY_QRIS_ID");
    }
    if (missingQrislyConfig.length) {
      throw new Error(
        `Konfigurasi QRISLY belum lengkap. Variable yang belum terbaca: ${missingQrislyConfig.join(", ")}`
      );
    }

    const orderCode = String(body.orderCode || "").trim();

    if (!/^BIS-\d{6}-[A-Z0-9]{4}$/.test(orderCode)) {
      throw new Error("Kode order tidak valid");
    }

    const order = await env.BUNGA_ICE_DB.prepare(`
      SELECT id, order_code, total, status,
             qris_history_id, qris_string,
             payment_status, payment_expires_at,
             payment_amount
      FROM orders
      WHERE order_code = ?
    `).bind(orderCode).first();

    if (!order) {
      return jsonResponse(
        { success: false, error: "Order tidak ditemukan" },
        404,
        corsHeaders
      );
    }

    if (order.status === "dibatalkan") {
      throw new Error("Order sudah dibatalkan");
    }

    if (order.payment_status === "paid") {
      throw new Error("Pembayaran order ini sudah lunas");
    }

    // Gunakan QR yang sama jika sudah pernah dibuat.
    if (
      order.payment_status === "unpaid" &&
      order.qris_history_id &&
      order.qris_string
    ) {
      return jsonResponse({
        success: true,
        reused: true,
        data: {
          history_id: order.qris_history_id,
          qris_string: order.qris_string,
          amount: order.payment_amount,
          expiry_time: order.payment_expires_at
        }
      }, 200, corsHeaders);
    }

    if (order.payment_status === "creating") {
      return jsonResponse({
        success: false,
        error: "QRIS sedang dibuat. Coba lagi sebentar."
      }, 409, corsHeaders);
    }

    const paymentAmount = Number(order.total);
    if (!Number.isFinite(paymentAmount) || !Number.isInteger(paymentAmount) || paymentAmount <= 0) {
      throw new Error(`Nominal pembayaran tidak valid untuk order ${orderCode}: ${String(order.total)}`);
    }

    // Kunci sementara agar permintaan bersamaan tidak
    // membuat beberapa transaksi QRIS untuk satu order.
    const lock = await env.BUNGA_ICE_DB.prepare(`
      UPDATE orders
      SET payment_status = 'creating'
      WHERE id = ?
        AND payment_status NOT IN ('paid', 'creating')
        AND (
          qris_history_id IS NULL
          OR payment_status IN ('expired', 'cancelled')
        )
    `).bind(order.id).run();

    if (!lock.meta?.changes) {
      return jsonResponse({
        success: false,
        error: "Pembayaran sedang diproses. Coba lagi sebentar."
      }, 409, corsHeaders);
    }

    console.log("QRISLY generate request:", JSON.stringify({
      order_code: orderCode,
      amount: paymentAmount,
      qris_id: Number(env.QRISLY_QRIS_ID)
    }));

    const response = await fetch(
      "https://api-sandbox.collaborator.komerce.id/user/api/v1/qrisly/generate-qris",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": env.QRISLY_API_KEY
        },
        body: JSON.stringify({
          qris_id: Number(env.QRISLY_QRIS_ID),
          amount: paymentAmount,
          output_type: "string",
          unique_amount: true
        })
      }
    );

    const raw = await response.text();
    let result = {};

    try {
      result = JSON.parse(raw);
    } catch {
      result = {};
    }

    const data = result.data || {};

    if (
      !response.ok ||
      result.meta?.status !== "success" ||
      !data.history_id ||
      !data.qris_string ||
      !data.final_amount
    ) {
      console.log("QRISLY generate gagal:", response.status, raw);

      const upstreamMessage = String(
        result.message ||
        result.error ||
        result.meta?.message ||
        data.message ||
        ""
      ).trim();

      let detail;
      if (response.status === 401 || response.status === 403) {
        detail = "API key QRISLY ditolak. Pastikan QRISLY_API_KEY adalah key Sandbox yang aktif.";
      } else if (response.status === 404) {
        detail = `QRIS ID ${String(env.QRISLY_QRIS_ID)} tidak ditemukan di QRISLY Sandbox.`;
      } else if (response.status === 422) {
        detail = "Data QRIS ditolak QRISLY. Periksa QRIS ID dan nominal pembayaran.";
      } else if (response.status === 429) {
        detail = "Batas request QRISLY tercapai. Coba lagi beberapa saat lagi.";
      } else if (response.status >= 500) {
        detail = `QRISLY Sandbox sedang bermasalah (HTTP ${response.status}).`;
      } else {
        detail = `QRISLY menolak pembuatan QR (HTTP ${response.status}).`;
      }

      if (upstreamMessage && !/api[-_ ]?key|token|secret/i.test(upstreamMessage)) {
        detail += ` Detail: ${upstreamMessage.slice(0, 240)}`;
      }

      throw new Error(detail);
    }

    await env.BUNGA_ICE_DB.prepare(`
      UPDATE orders
      SET qris_history_id = ?,
          qris_string = ?,
          payment_status = 'unpaid',
          payment_expires_at = ?,
          payment_amount = ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).bind(
      String(data.history_id),
      data.qris_string,
      data.expiry_time || null,
      Number(data.final_amount),
      order.id
    ).run();

    return jsonResponse({
      success: true,
      reused: false,
      data: {
        history_id: String(data.history_id),
        qris_string: data.qris_string,
        amount: Number(data.final_amount),
        expiry_time: data.expiry_time || null
      }
    }, 200, corsHeaders);

  } catch (err) {
    console.log("ERROR CREATE PAYMENT:", err.message);

    if (env.BUNGA_ICE_DB && body.orderCode) {
      await env.BUNGA_ICE_DB.prepare(`
        UPDATE orders
        SET payment_status =
          CASE
            WHEN qris_history_id IS NULL THEN 'not_created'
            ELSE 'expired'
          END
        WHERE order_code = ?
          AND payment_status = 'creating'
      `).bind(String(body.orderCode)).run().catch(() => {});
    }

    return jsonResponse({
      success: false,
      error: err.message
    }, 400, corsHeaders);
  }
}


async function handleNewOrder(order, env, corsHeaders) {
  try {
    if (!env.BUNGA_ICE_DB) throw new Error("D1 belum terpasang");
    if (!order.orderCode || !/^BIS-\d{6}-[A-Z0-9]{4}$/.test(order.orderCode)) throw new Error("Kode order tidak valid");
    if (!Array.isArray(order.items) || order.items.length === 0) throw new Error("Pesanan kosong");
    if (!["hari_ini", "besok"].includes(order.ambil) || !order.jamAmbil) throw new Error("Waktu pengambilan tidak valid");

    const normalized = [];
    let serverTotal = 0;
    for (const item of order.items) {
      const productId = String(item.produkId || item.productId || "");
      const quantity = Math.floor(Number(item.qty));
      if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error("Item order tidak valid");
      const productResult = await env.BUNGA_ICE_DB.prepare(`SELECT id, name, base_price FROM products WHERE id = ? AND is_active = 1 AND is_available = 1`).bind(productId).all();
      const product = productResult.results?.[0];
      if (!product) throw new Error(`Produk ${productId} tidak tersedia`);

      const selected = Array.isArray(item.varianTerpilih) ? item.varianTerpilih : [];
      const variantIds = selected.map((v) => String(v.id_varian || "")).filter(Boolean);
      let variants = [];
      if (variantIds.length) {
        const placeholders = variantIds.map(() => "?").join(",");
        const variantResult = await env.BUNGA_ICE_DB.prepare(`SELECT v.id, v.name, v.price_delta, vg.product_id FROM variants v JOIN variant_groups vg ON vg.id = v.group_id WHERE v.id IN (${placeholders}) AND v.is_active = 1 AND vg.is_active = 1 AND vg.product_id = ?`).bind(...variantIds, productId).all();
        variants = variantResult.results || [];
        if (variants.length !== variantIds.length) throw new Error(`Varian ${productId} tidak valid`);
      }
      const variantSnapshot = variants.map((v) => ({ id_varian: v.id, nama_varian: v.name, tambah_harga: Number(v.price_delta || 0) }));
      const unitPrice = Number(product.base_price) + variantSnapshot.reduce((sum, v) => sum + v.tambah_harga, 0);
      const subtotal = unitPrice * quantity;
      serverTotal += subtotal;
      normalized.push({ productId, productName: product.name, unitPrice, quantity, variants: variantSnapshot, subtotal });
    }
    if (Number(order.total) !== serverTotal) throw new Error("Total pesanan tidak sesuai harga menu");

    const orderId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const orderInsert = env.BUNGA_ICE_DB.prepare(`INSERT INTO orders (id, order_code, customer_name, customer_phone, pickup_day, pickup_time, note, status, total, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'menunggu_bukti', ?, ?)`).bind(orderId, order.orderCode, String(order.namaPemesan || "").slice(0, 120), String(order.noHp || "").slice(0, 40), order.ambil, order.jamAmbil, String(order.catatan || "").slice(0, 500), serverTotal, createdAt);
    const itemStatements = normalized.map((item) => env.BUNGA_ICE_DB.prepare(`INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, unit_price_snapshot, quantity, variants_json, subtotal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), orderId, item.productId, item.productName, item.unitPrice, item.quantity, JSON.stringify(item.variants), item.subtotal));
    await env.BUNGA_ICE_DB.batch([orderInsert, ...itemStatements]);

    
    return jsonResponse({ success: true, orderCode: order.orderCode, total: serverTotal }, 200, corsHeaders);
  } catch (err) {
    console.log("ERROR DI HANDLENEWORDER:", err.message);
    return jsonResponse({ success: false, error: err.message }, 400, corsHeaders);
  }
}

async function handleAdminDashboard(request, env) {
  const auth = request.headers.get("Authorization");
const valid = auth && checkAuth(auth, env.ADMIN_PASSWORD);

if (!valid) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="Bunga Ice Admin"',
      },
    });
  }

  if (!env.BUNGA_ICE_DB) {
    return new Response("Database belum dikonfigurasi.", {
      status: 503,
    });
  }

  try {
    const result = await env.BUNGA_ICE_DB.prepare(`
      SELECT
        o.id,
        o.order_code,
        o.customer_name,
        o.customer_phone,
        o.pickup_day,
        o.pickup_time,
        o.note,
        o.status,
        o.total,
        o.created_at,
        oi.product_name_snapshot,
        oi.quantity
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      ORDER BY o.created_at DESC
      LIMIT 500
    `).all();

    const grouped = new Map();

    for (const row of result.results || []) {
      if (!grouped.has(row.id)) {
        grouped.set(row.id, {
          orderCode: row.order_code,
          namaPemesan: row.customer_name || "-",
          noHp: row.customer_phone || "",
          ambil: row.pickup_day || "",
          jamAmbil: row.pickup_time || "",
          catatan: row.note || "",
          status: row.status || "menunggu_bukti",
          total: Number(row.total || 0),
          createdAt: row.created_at,
          items: [],
        });
      }

      if (row.product_name_snapshot) {
        grouped.get(row.id).items.push({
          namaProduk: row.product_name_snapshot,
          qty: Number(row.quantity || 0),
        });
      }
    }

    const orders = Array.from(grouped.values());

    return new Response(renderDashboardHtml(orders), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
      },
    });
  } catch (error) {
    return new Response("Gagal memuat dashboard: " + error.message, {
      status: 500,
    });
  }
}


function checkAuth(authHeader, password) {
  const encoded = authHeader.replace("Basic ", "");
  const decoded = atob(encoded);
  const pass = decoded.split(":")[1];
  return pass === password;
}


function renderDashboardHtml(orders) {
  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[char]);

  const rows = orders.map((order) => {
    const items = (order.items || [])
      .map((i) => `${Number(i.qty || 0)}x ${escapeHtml(i.namaProduk)}`)
      .join(", ");

    const waktu = order.createdAt
      ? new Date(order.createdAt).toLocaleString("id-ID", {
          timeZone: "Asia/Jakarta",
        })
      : "-";

    const ambil = [
      order.ambil,
      order.jamAmbil,
    ].filter(Boolean).map(escapeHtml).join(" - ") || "-";

    return `<tr>
      <td>${escapeHtml(order.orderCode)}</td>
      <td>${escapeHtml(order.namaPemesan || "-")}</td>
      <td>${escapeHtml(order.noHp || "-")}</td>
      <td>${items || "-"}</td>
      <td>${ambil}</td>
      <td>Rp${Number(order.total || 0).toLocaleString("id-ID")}</td>
      <td>${escapeHtml(order.status || "-")}</td>
      <td>${escapeHtml(waktu)}</td>
    </tr>`;
  }).join("");

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard Bunga Ice</title>
<style>
  body { font-family: system-ui, sans-serif; background:#111; color:#eee; padding:1rem; margin:0; }
  h1 { font-size:1.3rem; }
  .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { width:100%; min-width:850px; border-collapse: collapse; font-size:0.8rem; }
  th, td { border:1px solid #333; padding:6px 8px; text-align:left; white-space: nowrap; }
  td:nth-child(4) { white-space: normal; min-width:150px; }
  th { background:#222; position: sticky; top:0; }
  tr:nth-child(even) { background:#1a1a1a; }
</style>
</head>
<body>
<h1>📊 Dashboard Order - Bunga Ice</h1>
<p>Total order: ${orders.length}</p>
<div class="table-wrap">
<table>
<thead>
<tr>
  <th>Kode</th>
  <th>Nama</th>
  <th>No. HP</th>
  <th>Produk</th>
  <th>Jadwal Ambil</th>
  <th>Total</th>
  <th>Status</th>
  <th>Waktu</th>
</tr>
</thead>
<tbody>${rows}</tbody>
</table>
</div>
</body>
</html>`;
}


