const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

async function toBlob(imageInput) {
  if (imageInput.startsWith('data:')) {
    const matches = imageInput.match(/^data:(.+?);base64,(.+)$/);
    if (!matches) throw new Error('Image format sahi nahi hai.');
    const mimeType = matches[1];
    const buffer = Buffer.from(matches[2], 'base64');
    return new Blob([buffer], { type: mimeType });
  } else {
    const resp = await fetch(imageInput);
    if (!resp.ok) throw new Error('Image URL load nahi ho paya.');
    const arrayBuffer = await resp.arrayBuffer();
    const contentType = resp.headers.get('content-type') || 'image/jpeg';
    return new Blob([arrayBuffer], { type: contentType });
  }
}

function mapClothType(category) {
  const c = String(category || '').toLowerCase();
  if (c.includes('upper') || c.includes('top') || c.includes('shirt') || c.includes('blouse')) {
    return 'upper';
  }
  if (c.includes('lower') || c.includes('bottom') || c.includes('pant') || c.includes('palazzo') || c.includes('skirt')) {
    return 'lower';
  }
  return 'overall';
}

function extractImageUrl(output) {
  if (!output) return null;
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    for (const item of output) {
      const found = extractImageUrl(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof output === 'object') {
    if (typeof output.url === 'string') return output.url;
    if (output.image) return extractImageUrl(output.image);
  }
  return null;
}

async function fetchAsDataUrl(url) {
  try {
    const headers = process.env.HF_TOKEN ? { Authorization: `Bearer ${process.env.HF_TOKEN}` } : {};
    const imgResp = await fetch(url, { headers });
    if (imgResp.ok) {
      const mime = imgResp.headers.get('content-type') || 'image/png';
      const buf = Buffer.from(await imgResp.arrayBuffer());
      return `data:${mime};base64,${buf.toString('base64')}`;
    }
  } catch (e) {
    console.warn('Direct URL fallback:', e.message);
  }
  return url;
}

async function runKolors(Client, humanBlob, garmentBlob, usedSeed) {
  console.log('Trying Engine 1: Kwai-Kolors/Kolors-Virtual-Try-On');
  const client = await Client.connect('Kwai-Kolors/Kolors-Virtual-Try-On', {
    hf_token: process.env.HF_TOKEN || undefined,
  });

  const result = await client.predict('/tryon', [
    humanBlob,
    garmentBlob,
    usedSeed,
    true,
  ]);

  const url = extractImageUrl(result.data);
  if (!url) throw new Error('Kolors se result image nahi mili.');
  return url;
}

async function runCatVTON(Client, humanBlob, garmentBlob, clothType, usedSeed) {
  console.log(`Trying Engine 2: zhengchong/CatVTON (mode: ${clothType})`);
  const client = await Client.connect('zhengchong/CatVTON', {
    hf_token: process.env.HF_TOKEN || undefined,
  });

  const result = await client.predict('/submit_function', [
    { background: humanBlob, layers: [], composite: null },
    garmentBlob,
    clothType,
    40,
    2.5,
    usedSeed,
    'result only',
  ]);

  const url = extractImageUrl(result.data);
  if (!url) throw new Error('CatVTON se result image nahi mili.');
  return url;
}

app.get('/', (req, res) => {
  res.send('Virtual Try-On Server (Kolors + CatVTON Realistic Mode) is Running!');
});

app.post('/try-on', async (req, res) => {
  try {
    const { humanImage, garmentImage, category, seed } = req.body;

    if (!humanImage || !garmentImage) {
      return res.status(400).json({ success: false, error: 'Dono photos zaroori hain.' });
    }

    const humanBlob = await toBlob(humanImage);
    const garmentBlob = await toBlob(garmentImage);
    const clothType = mapClothType(category);
    const usedSeed =
      typeof seed === 'number' && Number.isFinite(seed)
        ? Math.abs(Math.floor(seed)) % 100000
        : Math.floor(Math.random() * 100000);

    const { Client } = await import('@gradio/client');

    let rawUrl = null;
    let usedEngine = '';
    const errors = [];

    try {
      rawUrl = await runKolors(Client, humanBlob, garmentBlob, usedSeed);
      usedEngine = 'Kolors-VTON';
    } catch (kolorsErr) {
      console.error('Kolors failed:', kolorsErr.message);
      errors.push(`Kolors: ${kolorsErr.message}`);

      try {
        rawUrl = await runCatVTON(Client, humanBlob, garmentBlob, clothType, usedSeed);
        usedEngine = `CatVTON (${clothType})`;
      } catch (catErr) {
        console.error('CatVTON failed:', catErr.message);
        errors.push(`CatVTON: ${catErr.message}`);
      }
    }

    if (!rawUrl) {
      const combined = errors.join(' | ');
      if (combined.toLowerCase().includes('quota')) {
        throw new Error('Dono free AI engines ka daily GPU quota abhi full hai. Thodi der baad try karein.');
      }
      throw new Error(`AI Try-On fail hua: ${combined}`);
    }

    const resultUrl = await fetchAsDataUrl(rawUrl);
    console.log(`Success via ${usedEngine}`);
    res.json({ success: true, resultUrl, engine: usedEngine });
  } catch (error) {
    console.error('Try-On Error:', error);
    res.status(500).json({ success: false, error: error.message || 'Server error aa gaya.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
