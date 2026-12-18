/**
 * Vercel Serverless Function: /api/transcript
 * Mengambil metadata (judul, channel) dan transkrip video YouTube secara akurat.
 *
 * Perbaikan v1.1:
 * - Tidak memakai static top-level import youtube-transcript-plus (mencegah crash cold start / FUNCTION_INVOCATION_FAILED)
 * - Menggunakan dynamic import() aman + pengecekan eksistensi listLanguages
 * - Seluruh handler dibungkus try/catch agar respons error selalu string jelas (bukan object)
 * - Pesan error jelas untuk masalah umum Supadata API (401/402/429)
 */

// Helper: bersihkan HTML entities agar tanda petik/simbol transkrip 100% rapi
function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&amp;#39;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper: ekstrak 11-karakter YouTube Video ID dari berbagai format URL
function extractVideoId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(candidate);
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (['youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    // lanjut ke regex fallback
  }

  const m = trimmed.match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

// Helper: ambil judul & channel resmi lewat YouTube oEmbed (dari sisi server bebas CORS)
async function fetchYouTubeMetadata(watchUrl) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: data.title || '',
      channel: data.author_name || 'YouTube',
    };
  } catch {
    return null;
  }
}

// Lapis 1: Supadata API (akurat & anti-blokir IP datacenter Vercel)
async function fetchViaSupadata(watchUrl, lang, apiKey) {
  const mode = process.env.SUPADATA_MODE || 'native'; // 'native' hemat kuota, atau 'auto' untuk AI fallback
  const params = new URLSearchParams({
    url: watchUrl,
    text: 'false',
    mode,
  });
  if (lang && lang !== 'auto') {
    params.set('lang', lang);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let res;
  try {
    res = await fetch(`https://api.supadata.ai/v1/transcript?${params.toString()}`, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 202) {
    const e = new Error('Transkrip video panjang sedang diproses. Silakan klik Ambil Transkrip lagi dalam 10–15 detik.');
    e.code = 'PROCESSING';
    throw e;
  }

  if (res.status === 401 || res.status === 403) {
    const e = new Error('SUPADATA_API_KEY tidak valid atau belum aktif. Periksa kembali API Key di Vercel → Settings → Environment Variables lalu lakukan Redeploy.');
    e.code = 'AUTH';
    throw e;
  }

  if (res.status === 402 || res.status === 429) {
    const e = new Error('Kuota Supadata API sudah habis atau terkena batas sementara (429/402).');
    e.code = 'QUOTA';
    throw e;
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const e = new Error(`Supadata error (${res.status}): ${errText.slice(0, 140)}`);
    e.code = 'SUPADATA_OTHER';
    throw e;
  }

  const data = await res.json();
  if (!data || !Array.isArray(data.content) || data.content.length === 0) {
    const e = new Error('Video ini tidak memiliki subtitle yang tersedia di YouTube.');
    e.code = 'NO_CAPTIONS';
    throw e;
  }

  // Catatan: Supadata mengirim offset & duration dalam MILIDETIK -> konversi ke DETIK
  const segments = data.content
    .map((item) => ({
      start: Number(item.offset || 0) / 1000,
      duration: Number(item.duration || 0) / 1000,
      text: decodeHtmlEntities(item.text),
    }))
    .filter((s) => s.text.length > 0);

  return {
    language: data.lang || lang || 'auto',
    source: 'supadata',
    segments,
  };
}

// Lapis 2: youtube-transcript-plus (dynamic import aman agar tidak pernah crash cold start)
async function fetchViaLibrary(videoId, lang) {
  let mod;
  try {
    mod = await import('youtube-transcript-plus');
  } catch (err) {
    const e = new Error(`Dependency youtube-transcript-plus gagal dimuat: ${err?.message || 'module missing'}`);
    e.code = 'LIB_MISSING';
    throw e;
  }

  const fetchTranscript = mod?.fetchTranscript || mod?.default?.fetchTranscript;
  const listLanguages = mod?.listLanguages || mod?.default?.listLanguages;

  if (typeof fetchTranscript !== 'function') {
    const e = new Error('Fungsi fetchTranscript tidak ditemukan di youtube-transcript-plus.');
    e.code = 'LIB_MISSING';
    throw e;
  }

  let targetLang = lang && lang !== 'auto' ? lang : undefined;

  // Jika mode otomatis & fungsi listLanguages tersedia, prioritaskan Bahasa Indonesia / English
  if (!targetLang && typeof listLanguages === 'function') {
    try {
      const langs = await listLanguages(videoId);
      if (Array.isArray(langs) && langs.length > 0) {
        const manualId = langs.find((l) => l.languageCode?.startsWith('id') && !l.isAutoGenerated);
        const anyId = langs.find((l) => l.languageCode?.startsWith('id'));
        const manualEn = langs.find((l) => l.languageCode?.startsWith('en') && !l.isAutoGenerated);
        const chosen = manualId || anyId || manualEn || langs[0];
        targetLang = chosen?.languageCode;
      }
    } catch {
      // Abaikan error listLanguages, langsung coba fetchTranscript default
    }
  }

  const rawSegments = await fetchTranscript(videoId, targetLang ? { lang: targetLang } : undefined);
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    throw new Error('Tidak ada segmen transkrip ditemukan.');
  }

  // youtube-transcript-plus mengirim offset & duration dalam DETIK
  const segments = rawSegments
    .map((item) => ({
      start: Number(item.offset || 0),
      duration: Number(item.duration || 0),
      text: decodeHtmlEntities(item.text),
    }))
    .filter((s) => s.text.length > 0);

  return {
    language: rawSegments[0]?.lang || targetLang || 'auto',
    source: 'youtube-transcript-plus',
    segments,
  };
}

export default async function handler(req, res) {
  // Header CORS aman
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  try {
    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    if (req.method !== 'GET') {
      return res.status(405).json({ ok: false, error: 'Metode tidak diizinkan. Gunakan GET.' });
    }

    const rawUrl = String(req.query?.url || '');
    const lang = String(req.query?.lang || 'auto').toLowerCase();
    const videoId = extractVideoId(rawUrl);

    if (!videoId) {
      return res.status(400).json({
        ok: false,
        error: 'Link atau ID video YouTube tidak valid.',
      });
    }

    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const metaPromise = fetchYouTubeMetadata(watchUrl);
    const supadataKey = String(process.env.SUPADATA_API_KEY || '').trim();

    let result = null;
    let supadataError = null;
    let libraryError = null;

    // 1. Prioritas utama: Supadata API jika API key terpasang di Vercel
    if (supadataKey) {
      try {
        result = await fetchViaSupadata(watchUrl, lang, supadataKey);
      } catch (err) {
        supadataError = err;
      }
    }

    // 2. Fallback otomatis: youtube-transcript-plus gratis
    if (!result && supadataError?.code !== 'PROCESSING') {
      try {
        result = await fetchViaLibrary(videoId, lang);
      } catch (err) {
        libraryError = err;
      }
    }

    const meta = await metaPromise;

    if (!result) {
      let friendlyError =
        'Transkrip tidak dapat diambil. Pastikan video bersifat publik dan memiliki subtitle (CC).';

      if (supadataError?.code === 'PROCESSING' || supadataError?.code === 'AUTH' || supadataError?.code === 'QUOTA') {
        friendlyError = supadataError.message;
      } else if (libraryError?.code === 'LIB_MISSING' && !supadataKey) {
        friendlyError =
          'Library backend belum terpasang sempurna dan SUPADATA_API_KEY belum diisi. Pastikan package.json sudah di-upload sejajar dengan index.html, atau isi SUPADATA_API_KEY (gratis di supadata.ai) di Environment Variables Vercel lalu Redeploy.';
      } else {
        const combinedMsg = `${supadataError?.message || ''} ${libraryError?.message || ''}`;
        if (/block|429|ip|captcha/i.test(combinedMsg)) {
          friendlyError =
            'YouTube sedang membatasi akses dari IP server Vercel. Tambahkan SUPADATA_API_KEY (gratis di supadata.ai) di Environment Variables Vercel agar transkrip selalu lancar.';
        } else if (/disabled|no transcript|not available|tidak memiliki subtitle/i.test(combinedMsg)) {
          friendlyError =
            'Video ini tidak mengaktifkan subtitle/CC di YouTube. Kamu bisa gunakan fitur Input Manual di halaman utama.';
        } else if (!supadataKey) {
          friendlyError =
            'Gagal menarik transkrip langsung dari server Vercel (YouTube sering memblokir IP datacenter). Solusi paling stabil: pasang SUPADATA_API_KEY gratis dari supadata.ai di Vercel → Settings → Environment Variables, lalu Redeploy.';
        }
      }

      return res.status(422).json({
        ok: false,
        videoId,
        title: meta?.title || '',
        channel: meta?.channel || '',
        error: friendlyError,
      });
    }

    // Cache ringan di Edge Vercel (1 jam) supaya permintaan video yang sama lebih cepat & hemat kuota
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');

    return res.status(200).json({
      ok: true,
      videoId,
      title: meta?.title || `Video YouTube (${videoId})`,
      channel: meta?.channel || 'YouTube',
      language: result.language,
      source: result.source,
      segments: result.segments,
    });
  } catch (unexpectedErr) {
    return res.status(500).json({
      ok: false,
      error: `Terjadi kesalahan internal server: ${unexpectedErr?.message || 'Unknown error'}`,
    });
  }
}
