import 'dotenv/config';
import express from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadFirebaseWebApiKey(): string | null {
  try {
    const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
    const raw = fs.readFileSync(cfgPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return typeof parsed.apiKey === 'string' && parsed.apiKey ? parsed.apiKey : null;
  } catch {
    return null;
  }
}

async function verifyFirebaseIdToken(idToken: string, firebaseApiKey: string): Promise<{ uid: string; emailVerified: boolean; email: string }> {
  const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!resp.ok) {
    throw new Error('Token sesi Cloud tidak valid atau sudah kedaluwarsa.');
  }
  const data = (await resp.json()) as {
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean; providerUserInfo?: Array<{ providerId?: string }> }>;
  };
  const user = data?.users?.[0];
  if (!user || !user.localId) {
    throw new Error('Akun pengguna Cloud tidak ditemukan.');
  }
  const isAnon = !user.providerUserInfo || user.providerUserInfo.length === 0;
  if (isAnon || !user.emailVerified) {
    throw new Error('Hanya akun terverifikasi yang dapat menggunakan pemindaian struk.');
  }
  return { uid: user.localId, emailVerified: true, email: (user.email || '').toLowerCase() };
}

// Email yang boleh memakai /api/scan-receipt (endpoint OCR Gemini berbayar).
// Sumber utama: env OWNER_EMAILS (daftar dipisah koma). Bila env tidak diisi,
// fallback ke daftar owner yang sudah ada di cloud-auth-service.ts — TIDAK
// ada email baru yang di-hardcode di sini. Tambahkan email staf ke
// OWNER_EMAILS bila staf non-owner perlu memakai fitur ini.
const ALLOWED_SCAN_EMAILS: ReadonlySet<string> = new Set(
  (process.env.OWNER_EMAILS || 'ridohaloho1@gmail.com,ridohaloho@gmail.com')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

// Batas ukuran gambar struk yang diteruskan ke Gemini (setelah decode base64).
const MAX_RECEIPT_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
const ALLOWED_RECEIPT_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const distPath = path.resolve(__dirname, 'dist');
  const hasDistBuild = fs.existsSync(path.join(distPath, 'index.html'));
  const isTsxDev =
    process.execArgv.some((arg) => arg.includes('tsx')) ||
    process.env.npm_lifecycle_event === 'dev';
  const isProd = process.env.NODE_ENV === 'production' || (!isTsxDev && hasDistBuild);
  const firebaseWebApiKey = loadFirebaseWebApiKey();

  // Jangan percaya header X-Forwarded-For: header itu bisa dipalsukan
  // client. Tanpa proxy tepercaya di depan server ini, identitas IP diambil
  // dari koneksi socket (req.ip, trust proxy MATI / default Express).
  app.set('trust proxy', false);

  // Payload dipangkas 25 MB -> 5 MB: struk foto tidak butuh lebih dari itu,
  // dan limit besar mempermudah abuse biaya Gemini.
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  // Initialize Gemini API client
  const apiKey = process.env.GEMINI_API_KEY;
  let ai: GoogleGenAI | null = null;
  if (apiKey) {
    ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  // Sliding-window IP + user rate limiter for /api/scan-receipt (15 requests / 10 minutes)
  const scanRateLimitStore = new Map<string, number[]>();
  const RATE_WINDOW_MS = 10 * 60 * 1000;
  const RATE_MAX_REQUESTS = 15;

  // Receipt OCR & Item Extraction Endpoint
  app.post('/api/scan-receipt', async (req, res) => {
    try {
      // Rate limit DIHITUNG SEBELUM auth — termasuk percobaan 401 — agar
      // percobaan token tak terbatas tidak bisa membanjiri endpoint gratis.
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      const nowMs = Date.now();
      const recentTimestamps = (scanRateLimitStore.get(clientIp) || []).filter((ts) => nowMs - ts < RATE_WINDOW_MS);
      if (recentTimestamps.length >= RATE_MAX_REQUESTS) {
        return res.status(429).json({
          error: 'Batas pemindaian struk tercapai. Silakan tunggu beberapa menit lalu coba lagi.',
        });
      }
      recentTimestamps.push(nowMs);
      scanRateLimitStore.set(clientIp, recentTimestamps);

      const authHeader = req.headers.authorization || '';
      const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!tokenMatch || !tokenMatch[1]) {
        return res.status(401).json({
          error: 'Otorisasi diperlukan: Hubungkan akun Google Owner/Admin terlebih dahulu.',
        });
      }
      if (!firebaseWebApiKey) {
        return res.status(500).json({ error: 'Konfigurasi autentikasi Cloud tidak ditemukan.' });
      }
      let verified: { uid: string; emailVerified: boolean; email: string };
      try {
        verified = await verifyFirebaseIdToken(tokenMatch[1].trim(), firebaseWebApiKey);
      } catch (authErr: any) {
        return res.status(401).json({
          error: authErr?.message || 'Sesi otorisasi tidak valid.',
        });
      }
      // Cek role/allowlist: akun Google terverifikasi sembarang TIDAK cukup.
      // Hanya email di OWNER_EMAILS (atau fallback owner) yang boleh memakai
      // OCR Gemini berbayar ini.
      if (!verified.email || !ALLOWED_SCAN_EMAILS.has(verified.email)) {
        return res.status(403).json({
          error: 'Akses ditolak: akun ini tidak terdaftar sebagai Owner/staf toko.',
        });
      }

      const { image, mimeType = 'image/jpeg', productCatalogHints = [] } = req.body;

      if (!image) {
        return res.status(400).json({ error: 'Foto atau gambar struk belanja diperlukan.' });
      }

      if (!ai) {
        return res.status(500).json({ 
          error: 'Gemini API belum dikonfigurasi. Pastikan GEMINI_API_KEY tersedia di environment.' 
        });
      }

      // Clean base64 string if it contains data URI scheme
      let base64Data = image;
      let detectedMime = mimeType;
      if (image.startsWith('data:')) {
        const matches = image.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
        if (matches && matches.length === 3) {
          detectedMime = matches[1];
          base64Data = matches[2];
        } else {
          base64Data = image.replace(/^data:[^;]+;base64,/, '');
        }
      }

      // Validasi ukuran & tipe gambar SEBELUM dikirim ke Gemini (biaya/DoS).
      if (!ALLOWED_RECEIPT_MIME_TYPES.has(detectedMime)) {
        return res.status(400).json({ error: 'Format gambar tidak didukung. Gunakan JPEG, PNG, atau WebP.' });
      }
      const estimatedBytes = Math.floor((base64Data.length * 3) / 4);
      if (estimatedBytes > MAX_RECEIPT_IMAGE_BYTES) {
        return res.status(413).json({ error: 'Ukuran gambar struk melebihi batas 4 MB.' });
      }

      // Build context hints from existing grocery products to help AI map abbreviations
      let catalogHintText = '';
      if (Array.isArray(productCatalogHints) && productCatalogHints.length > 0) {
        const sampleProducts = productCatalogHints.slice(0, 80).map((p: any) => p.name).join(', ');
        catalogHintText = `\nReferensi produk sembako yang sudah terdaftar di toko kami:\n[${sampleProducts}]\nJika nama di struk disingkat (misal 'BRS PNDN 5KG' atau 'MNYK GOR 2L'), cocokkan 'suggestedProductName' dengan nama produk toko yang paling mirip.`;
      }

      const prompt = `Anda adalah asisten AI kasir dan manajemen stok untuk Toko Sembako (kelontong & sembako grosir/eceran).
Tugas Anda adalah membaca gambar struk / nota / faktur belanjaan kulakan yang dilampirkan, lalu mengekstrak informasi terstruktur:
1. Nama toko / supplier (jika ada pada kop nota)
2. Nomor nota / faktur / invoice (jika ada)
3. Tanggal nota (format YYYY-MM-DD jika terbaca, atau kosongkan)
4. Total nominal struk
5. Daftar setiap item barang belanjaan:
   - rawName: nama teks barang persis seperti yang tertulis di struk (bisa berupa singkatan)
   - suggestedProductName: tebakan nama produk sembako lengkap dan jelas (contoh: 'BRS PNDN 5KG' -> 'Beras Pandan Wangi 5kg', 'GULA PS 1KG' -> 'Gula Pasir Gulaku 1kg')
   - quantity: kuantitas/jumlah yang dibeli (angka desimal atau bulat positif, default 1)
   - unit: satuan beli (misal: 'PCS', 'BKS', 'DUS', 'KARTON', 'SAK', 'BAL', 'KG', 'LITER', dll)
   - purchasePrice: harga beli per satuan (dalam rupiah, tanpa koma desimal rupiah)
   - discount: potongan harga/diskon baris item jika ada (default 0)
   - lineTotal: total subtotal baris (quantity * purchasePrice - discount)

Ketentuan:
- Abaikan teks non-barang seperti ucapan terima kasih, nomor antrean, kembalian, pajak terpisah jika ada.
- Jika kuantitas tidak eksplisit tertulis per baris (hanya harga), asumsikan kuantitas 1 dan harga satuan sama dengan subtotal.
- Pastikan angka harga satuan tidak tertukar dengan kuantitas atau nomor urut.${catalogHintText}`;

      const imagePart = {
        inlineData: {
          mimeType: detectedMime,
          data: base64Data,
        },
      };

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: [
          {
            role: 'user',
            parts: [
              imagePart,
              { text: prompt },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              storeName: {
                type: Type.STRING,
                description: 'Nama toko grosir, agen, atau supplier pada nota.',
              },
              invoiceNumber: {
                type: Type.STRING,
                description: 'Nomor nota, faktur, invoice, atau nomor transaksi.',
              },
              date: {
                type: Type.STRING,
                description: 'Tanggal transaksi pada nota dalam format YYYY-MM-DD atau teks tanggal.',
              },
              totalAmount: {
                type: Type.NUMBER,
                description: 'Total nominal akhir pada struk.',
              },
              items: {
                type: Type.ARRAY,
                description: 'Daftar barang belanjaan yang tertera di struk.',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    rawName: {
                      type: Type.STRING,
                      description: 'Nama barang persis yang tertulis di struk.',
                    },
                    suggestedProductName: {
                      type: Type.STRING,
                      description: 'Nama produk lengkap/yang dinormalisasi.',
                    },
                    quantity: {
                      type: Type.NUMBER,
                      description: 'Jumlah kuantitas barang.',
                    },
                    unit: {
                      type: Type.STRING,
                      description: 'Satuan barang (PCS, DUS, KG, dll).',
                    },
                    purchasePrice: {
                      type: Type.NUMBER,
                      description: 'Harga satuan beli.',
                    },
                    discount: {
                      type: Type.NUMBER,
                      description: 'Potongan harga jika ada per item.',
                    },
                    lineTotal: {
                      type: Type.NUMBER,
                      description: 'Subtotal harga baris item.',
                    },
                  },
                  required: ['rawName', 'quantity', 'purchasePrice'],
                },
              },
            },
            required: ['items'],
          },
        },
      });

      const responseText = response.text || '{}';
      let parsedData;
      try {
        parsedData = JSON.parse(responseText);
      } catch (e) {
        console.error('Failed to parse Gemini JSON output:', responseText);
        return res.status(500).json({ 
          error: 'Format pembacaan struk tidak valid dari AI.',
          raw: responseText 
        });
      }

      const unitAliasMap: Record<string, string> = {
        BKS: 'BUNGKUS',
        BGKS: 'BUNGKUS',
        DUS: 'KARDUS',
        KTN: 'KARDUS',
        KARTON: 'KARDUS',
        PC: 'PCS',
        BH: 'PCS',
        BUAH: 'PCS',
        L: 'LITER',
        LTR: 'LITER',
        BTL: 'BOTOL',
        SLOP: 'SLOP',
        PACK: 'PAK',
        RTG: 'RENCENG',
      };

      if (parsedData && Array.isArray(parsedData.items)) {
        parsedData.items = parsedData.items.map((it: any) => {
          const rawUnit = String(it?.unit || 'PCS').trim().toUpperCase();
          return {
            ...it,
            unit: unitAliasMap[rawUnit] || rawUnit,
          };
        });
      }

      return res.json({
        success: true,
        data: parsedData,
      });
    } catch (err: any) {
      console.error('Error scanning receipt:', err);
      return res.status(500).json({
        error: err.message || 'Gagal memproses struk belanja.',
      });
    }
  });

  // Health check endpoint
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'harapan-jaya-pos-server' });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { 
        middlewareMode: true,
        hmr: false,
        watch: null
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distPath, {
        maxAge: '1y',
        setHeaders(res, filePath) {
          if (
            filePath.endsWith('index.html') ||
            filePath.endsWith('sw.js') ||
            filePath.endsWith('manifest.webmanifest')
          ) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      const indexFile = path.resolve(distPath, 'index.html');
      if (!fs.existsSync(indexFile)) {
        res.status(503).send('Application build not found.');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexFile);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 POS Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
