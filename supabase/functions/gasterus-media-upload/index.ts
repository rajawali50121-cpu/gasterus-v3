import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = String(Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const SECRET_KEYS = (() => {
  try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); }
  catch { return {}; }
})();
const STORAGE_KEY = String(SECRET_KEYS.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
const LEGACY_JWT_KEY = STORAGE_KEY.startsWith("eyJ");
const BUCKET = "gasterus-content";
const MAX_FILE_BYTES = 1_800_000;
const OWNER_VERIFY_URL = "https://gasterus-v3.pages.dev/admin-api/owner/media/authorize";
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

function json(status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function storageHeaders(contentType?: string): Headers {
  const headers = new Headers({ apikey: STORAGE_KEY });
  if (LEGACY_JWT_KEY) headers.set("authorization", `Bearer ${STORAGE_KEY}`);
  if (contentType) headers.set("content-type", contentType);
  return headers;
}

function extensionFor(type: string): string | null {
  return type === "image/png" ? "png" : type === "image/jpeg" ? "jpg" : type === "image/webp" ? "webp" : null;
}

function matchesImageSignature(bytes: Uint8Array, type: string): boolean {
  if (type === "image/png") {
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v);
  }
  if (type === "image/jpeg") return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (type === "image/webp") {
    return bytes.length >= 12 &&
      bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 &&
      bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80;
  }
  return false;
}

async function ensureBucket(): Promise<void> {
  const headers = storageHeaders("application/json");
  const current = await fetch(`${SUPABASE_URL}/storage/v1/bucket/${BUCKET}`, { headers });
  if (current.ok) return;
  if (current.status !== 404) throw new Error("Storage bucket status check failed");

  const created = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: BUCKET,
      name: BUCKET,
      public: true,
      file_size_limit: MAX_FILE_BYTES,
      allowed_mime_types: [...ALLOWED_TYPES],
    }),
  });
  if (!created.ok && created.status !== 409) throw new Error("Storage bucket creation failed");
}

async function authorizeOwner(request: Request): Promise<boolean> {
  const cookie = request.headers.get("cookie") || "";
  const csrf = request.headers.get("x-csrf-token") || "";
  if (!cookie || !csrf) return false;
  const response = await fetch(OWNER_VERIFY_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      "x-csrf-token": csrf,
    },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return false;
  const result = await response.json().catch(() => null);
  return result?.data?.authorized === true;
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return json(405, { error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed." } });
  if (!SUPABASE_URL || !STORAGE_KEY) return json(503, { error: { code: "STORAGE_NOT_CONFIGURED", message: "Storage service is not configured." } });

  try {
    const authorized = await authorizeOwner(request);
    if (!authorized) return json(401, { error: { code: "OWNER_AUTH_REQUIRED", message: "Sesi OWNER tidak valid atau telah berakhir." } });

    const form = await request.formData();
    const entries = form.getAll("file");
    if (entries.length !== 1 || !(entries[0] instanceof File)) {
      return json(400, { error: { code: "FILE_REQUIRED", message: "Kirim tepat satu file gambar." } });
    }
    const file = entries[0];
    if (!ALLOWED_TYPES.has(file.type) || file.size < 1 || file.size > MAX_FILE_BYTES) {
      return json(400, { error: { code: "FILE_INVALID", message: "File harus PNG, JPEG, atau WebP dengan ukuran maksimal 1,8 MB." } });
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!matchesImageSignature(bytes, file.type)) {
      return json(415, { error: { code: "IMAGE_SIGNATURE_INVALID", message: "Isi file tidak cocok dengan tipe gambar yang diizinkan." } });
    }
    const extension = extensionFor(file.type);
    if (!extension) return json(415, { error: { code: "IMAGE_TYPE_INVALID", message: "Tipe gambar tidak didukung." } });

    await ensureBucket();
    const month = new Date().toISOString().slice(0, 7).replace("-", "/");
    const objectPath = `${month}/${crypto.randomUUID()}.${extension}`;
    const upload = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${objectPath}`, {
      method: "POST",
      headers: new Headers([
        ...storageHeaders(file.type),
        ["cache-control", "public, max-age=31536000, immutable"],
        ["x-upsert", "false"],
      ]),
      body: bytes,
    });
    if (!upload.ok) return json(502, { error: { code: "STORAGE_UPLOAD_FAILED", message: "Supabase Storage gagal menyimpan gambar." } });

    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${objectPath}`;
    return json(201, { data: { url: publicUrl, path: objectPath, contentType: file.type, size: bytes.byteLength } });
  } catch {
    return json(503, { error: { code: "MEDIA_UPLOAD_UNAVAILABLE", message: "Layanan upload gambar sementara tidak tersedia." } });
  }
});
