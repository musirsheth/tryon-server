const express = require('express');
const cors = require('cors');

// Server crash hone se bachane ke liye safety handlers
process.on('unhandledRejection', (err) => {
  console.error('UnhandledRejection:', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('UncaughtException:', err && err.message ? err.message : err);
});

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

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

app.get('/', (req, res) => {
  res.send('Virtual Try-On Server (Free Hugging Face Mode) is Running!');
});

app.post('/try-on', async (req, res) => {
  try {
    const { humanImage, garmentImage, description } = req.body;

    if (!humanImage || !garmentImage) {
      return res.status(400).json({ success: false, error: 'Dono photos zaroori hain.' });
    }

    const humanBlob = await toBlob(humanImage);
    const garmentBlob = await toBlob(garmentImage);

    const { Client } = await import('@gradio/client');
    const client = await Client.connect('yisol/IDM-VTON', {
      hf_token: process.env.HF_TOKEN || undefined
    });

    const result = await client.predict('/tryon', [
      { background: humanBlob, layers: [], composite: null },
      garmentBlob,
      description || 'A stylish traditional outfit',
      true,
      false,
      30,
      42
    ]);

    const outputItem = Array.isArray(result.data) ? result.data[0] : result.data;
    let resultUrl = typeof outputItem === 'string' ? outputItem : (outputItem && outputItem.url);

    if (!resultUrl) {
      throw new Error('AI se result image nahi mil payi. Dobara try karein.');
    }

    try {
      const headers = process.env.HF_TOKEN ? { Authorization: `Bearer ${process.env.HF_TOKEN}` } : {};
      const imgResp = await fetch(resultUrl, { headers });
      if (imgResp.ok) {
        const mime = imgResp.headers.get('content-type') || 'image/png';
        const buf = Buffer.from(await imgResp.arrayBuffer());
        resultUrl = `data:${mime};base64,${buf.toString('base64')}`;
      }
    } catch (e) {
      console.warn('Direct URL fallback:', e.message);
    }

    res.json({ success: true, resultUrl });
  } catch (error) {
    console.error('Try-On Error:', error);
    let msg = error.message || 'Server error aa gaya.';
    if (msg.toLowerCase().includes('quota')) {
      msg = 'Hugging Face ka aaj ka free GPU quota khatam ho gaya hai. Thodi der baad try karein.';
    }
    res.status(500).json({ success: false, error: msg });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
