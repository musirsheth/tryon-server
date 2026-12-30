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

// Promise timeout helper taaki koi busy Space server ko hang na kare
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout (${Math.round(ms / 1000)}s)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Category ko standard format mein map karein (default: 'dresses' = Full Dress)
function normalizeCategory(category) {
  const c = String(category || '').toLowerCase().trim();
  if (c.includes('upper') || c.includes('top') || c.includes('shirt') || c.includes('blouse')) {
    return 'upper_body';
  }
  if (c.includes('lower') || c.includes('bottom') || c.includes('pant') || c.includes('palazzo') || c.includes('skirt')) {
    return 'lower_body';
  }
  return 'dresses';
}

function toOotdCategory(cat) {
  if (cat === 'upper_body') return 'Upper-body';
  if (cat === 'lower_body') return 'Lower-body';
  return 'Dress';
}

// Kisi bhi Gradio response shape se first output image URL nikalein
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

// Hugging Face output image ko Base64 data URL mein convert karein (token fallback ke saath)
async function fetchAsDataUrl(url) {
  try {
    const headers = process.env.HF_TOKEN ? { Authorization: `Bearer ${process.env.HF_TOKEN}` } : {};
    let imgResp = await fetch(url, { headers });
    if (!imgResp.ok && headers.Authorization) {
      imgResp = await fetch(url);
    }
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

function countImageParams(epInfo) {
  const params = (epInfo && epInfo.parameters) || [];
  return params.filter((p) => {
    const comp = String(p.component || '').toLowerCase();
    return comp.includes('image') || comp === 'sketchpad' || comp === 'paint';
  }).length;
}

function findEndpoint(api, preferredNames) {
  const named = (api && api.named_endpoints) || {};
  const unnamed = (api && api.unnamed_endpoints) || {};

  for (const name of preferredNames) {
    if (named[name] && countImageParams(named[name]) >= 2) {
      return { key: name, info: named[name] };
    }
  }
  for (const [name, info] of Object.entries(named)) {
    if (countImageParams(info) >= 2 && !name.toLowerCase().includes('pose')) {
      return { key: name, info };
    }
  }
  for (const [idx, info] of Object.entries(unnamed)) {
    if (countImageParams(info) >= 2) {
      return { key: Number(idx), info };
    }
  }
  return null;
}

// Har engine ke verified parameters auto-build karein (endpoint mismatch se bachav)
function buildEngineArgs(engineKey, epInfo, ctx) {
  const params = (epInfo && epInfo.parameters) || [];
  let usedHuman = false;

  return params.map((p) => {
    const comp = String(p.component || '').toLowerCase();
    const name = String(p.parameter_name || '').toLowerCase();
    const label = `${name} ${String(p.label || '').toLowerCase()}`;

    const isEditor =
      comp.includes('imageeditor') ||
      comp.includes('image_editor') ||
      comp === 'sketchpad' ||
      comp === 'paint';
    const isImage = comp.includes('image') || isEditor;

    if (isImage) {
      const looksGarment =
        label.includes('ref') ||
        label.includes('garm') ||
        label.includes('cloth') ||
        label.includes('dress');
      const looksHuman =
        label.includes('src') ||
        label.includes('vton') ||
        label.includes('human') ||
        label.includes('person') ||
        label.includes('model') ||
        label.includes('background');

      let useHuman;
      if (isEditor || (looksHuman && !looksGarment)) {
        useHuman = true;
      } else if (looksGarment && !looksHuman) {
        useHuman = false;
      } else {
        useHuman = !usedHuman;
      }

      if (useHuman) {
        usedHuman = true;
        return isEditor
          ? { background: ctx.humanBlob, layers: [], composite: null }
          : ctx.humanBlob;
      }
      return ctx.garmentBlob;
    }

    if (engineKey === 'leffa') {
      if (label.includes('model_type') || label.includes('model type')) {
        return ctx.category === 'upper_body' ? 'viton_hd' : 'dress_code';
      }
      if (label.includes('garment_type') || label.includes('garment type')) {
        return ctx.category;
      }
      if (label.includes('accel') || label.includes('repaint') || label.includes('preprocess')) {
        return false;
      }
      if (label.includes('step')) return 30;
      if (label.includes('scale')) return 2.5;
      if (label.includes('seed')) return ctx.seed;
    }

    if (engineKey === 'ootd') {
      if (label.includes('category')) return toOotdCategory(ctx.category);
      if (label.includes('sample') || label.includes('images')) return 1;
      if (label.includes('step')) return 20;
      if (label.includes('scale')) return 2.0;
      if (label.includes('seed')) return -1;
    }

    if (engineKey === 'change_clothes') {
      if (label.includes('category')) return ctx.category;
      if (label.includes('des') || label.includes('prompt')) return ctx.description;
      if (label.includes('crop')) return false;
      if (label.includes('is_checked') || label.includes('mask') || label.includes('auto')) return true;
      if (label.includes('step')) return 30;
      if (label.includes('seed')) return ctx.seed;
    }

    if (p.parameter_has_default) {
      return p.parameter_default;
    }
    return null;
  });
}

async function runFullDressEngine(Client, engine, ctx) {
  console.log(`Connecting to ${engine.space}...`);
  const client = await withTimeout(
    Client.connect(engine.space, { hf_token: process.env.HF_TOKEN || undefined }),
    18000,
    `${engine.space} connect`
  );

  const api = await withTimeout(client.view_api(), 12000, `${engine.space} view_api`);
  const match = findEndpoint(api, engine.preferred);
  if (!match) {
    throw new Error(`${engine.space} par usable try-on endpoint nahi mila.`);
  }

  // OOTD mein /process_hd sirf upper_body karta hai — full dress ke liye sirf /process_dc allow karein
  if (engine.key === 'ootd' && ctx.category !== 'upper_body' && String(match.key) !== '/process_dc') {
    throw new Error('OOTDiffusion /process_dc full-dress endpoint available nahi hai.');
  }

  const args = buildEngineArgs(engine.key, match.info, ctx);
  console.log(`Calling ${engine.space} -> ${match.key} (category: ${ctx.category}, args: ${args.length})`);

  const result = await withTimeout(
    client.predict(match.key, args),
    75000,
    `${engine.space} predict`
  );

  const url = extractImageUrl(result && result.data);
  if (!url) {
    throw new Error(`${engine.space} ne result image return nahi ki.`);
  }
  return url;
}

app.get('/', (req, res) => {
  res.send('Virtual Try-On Server (Full Dress Mode: Leffa + OOTD + Change-Clothes-AI) is Running!');
});

app.post('/try-on', async (req, res) => {
  try {
    const { humanImage, garmentImage, description, category } = req.body;

    if (!humanImage || !garmentImage) {
      return res.status(400).json({ success: false, error: 'Dono photos zaroori hain.' });
    }

    const ctx = {
      humanBlob: await toBlob(humanImage),
      garmentBlob: await toBlob(garmentImage),
      category: normalizeCategory(category),
      description: description || 'A stylish full traditional dress',
      seed: 42
    };

    const { Client } = await import('@gradio/client');

    // Teeno engines genuine Full Dress (DressCode / dresses) support karte hain
    const engines = [
      {
        key: 'leffa',
        label: 'Leffa Full Dress',
        space: 'franciszzj/Leffa',
        preferred: ['/leffa_predict_vt', '/predict']
      },
      {
        key: 'ootd',
        label: 'OOTDiffusion DC',
        space: 'levihsu/OOTDiffusion',
        preferred: ['/process_dc']
      },
      {
        key: 'change_clothes',
        label: 'IDM-VTON Dresses',
        space: 'jallenjia/Change-Clothes-AI',
        preferred: ['/tryon']
      }
    ];

    let rawUrl = null;
    let usedEngine = '';
    const errors = [];

    for (const eng of engines) {
      try {
        rawUrl = await runFullDressEngine(Client, eng, ctx);
        usedEngine = eng.label;
        break;
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        console.error(`${eng.space} failed:`, msg);
        errors.push(`${eng.label}: ${msg}`);
      }
    }

    if (!rawUrl) {
      const combined = errors.join(' | ');
      if (combined.toLowerCase().includes('quota')) {
        throw new Error('Free Hugging Face GPU quota abhi full hai. Thodi der baad try karein.');
      }
      throw new Error(`Full Dress Try-On fail hua: ${combined}`);
    }

    const resultUrl = await fetchAsDataUrl(rawUrl);
    console.log(`Success via ${usedEngine} (${ctx.category})`);
    res.json({ success: true, resultUrl, engine: usedEngine, category: ctx.category });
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
