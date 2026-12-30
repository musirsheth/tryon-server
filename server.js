const express = require('express');
const cors = require('cors');

process.on('unhandledRejection', (err) => {
  console.error('Caught unhandledRejection:', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('Caught uncaughtException:', err && err.message ? err.message : err);
});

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

function countImageParams(epInfo) {
  const params = (epInfo && epInfo.parameters) || [];
  return params.filter((p) => {
    const comp = String(p.component || '').toLowerCase();
    return comp.includes('image') || comp === 'sketchpad' || comp === 'paint';
  }).length;
}

function findTryOnEndpoint(api, preferredNames) {
  const named = (api && api.named_endpoints) || {};
  const unnamed = (api && api.unnamed_endpoints) || {};

  for (const name of preferredNames) {
    if (named[name] && countImageParams(named[name]) >= 2) {
      return { key: name, info: named[name] };
    }
  }

  for (const [name, info] of Object.entries(named)) {
    if (countImageParams(info) >= 2) {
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

function buildArgs(endpointInfo, ctx) {
  const params = (endpointInfo && endpointInfo.parameters) || [];
  let usedHuman = false;

  return params.map((p) => {
    const comp = String(p.component || '').toLowerCase();
    const label = `${p.parameter_name || ''} ${p.label || ''}`.toLowerCase();

    const isEditor =
      comp.includes('imageeditor') ||
      comp.includes('image_editor') ||
      comp === 'sketchpad' ||
      comp === 'paint';
    const isImage = comp.includes('image') || isEditor;

    if (isImage) {
      const looksGarment =
        label.includes('garm') ||
        label.includes('cloth') ||
        label.includes('dress') ||
        label.includes('outfit');
      const looksHuman =
        label.includes('human') ||
        label.includes('person') ||
        label.includes('model') ||
        label.includes('vton') ||
        label.includes('background');

      let useHumanImg;
      if (isEditor || (looksHuman && !looksGarment)) {
        useHumanImg = true;
      } else if (looksGarment && !looksHuman) {
        useHumanImg = false;
      } else {
        useHumanImg = !usedHuman;
      }

      if (useHumanImg) {
        usedHuman = true;
        return isEditor
          ? { background: ctx.humanBlob, layers: [], composite: null }
          : ctx.humanBlob;
      }
      return ctx.garmentBlob;
    }

    if (label.includes('show')) {
      return 'result only';
    }

    if (label.includes('cloth_type') || label.includes('category') || label.includes('type')) {
      const def = String(p.parameter_default || '').toLowerCase();
      if (def.includes('_body') || def === 'dresses') {
        if (ctx.clothType === 'upper') return 'upper_body';
        if (ctx.clothType === 'lower') return 'lower_body';
        return 'dresses';
      }
      return ctx.clothType;
    }

    if (label.includes('des') || label.includes('prompt')) {
      return ctx.description;
    }

    if (label.includes('random')) {
      return true;
    }

    if (label.includes('seed')) {
      return ctx.seed;
    }

    if (label.includes('crop') || label.includes('auto') || label.includes('mask') || label.includes('is_checked')) {
      return true;
    }

    if (label.includes('step')) {
      return 30;
    }

    if (label.includes('guidance') || label.includes('scale')) {
      return 2.5;
    }

    if (p.parameter_has_default) {
      return p.parameter_default;
    }

    return null;
  });
}

async function runSpace(Client, spaceName, preferredEndpoints, ctx) {
  console.log(`Connecting to ${spaceName}...`);
  const client = await Client.connect(spaceName, {
    hf_token: process.env.HF_TOKEN || undefined,
  });

  const api = await client.view_api();
  const namedKeys = Object.keys((api && api.named_endpoints) || {});
  const unnamedKeys = Object.keys((api && api.unnamed_endpoints) || {});
  console.log(`${spaceName} endpoints -> named: [${namedKeys.join(', ')}], unnamed: [${unnamedKeys.join(', ')}]`);

  const match = findTryOnEndpoint(api, preferredEndpoints);
  if (!match) {
    throw new Error(`No usable try-on API endpoint exposed on ${spaceName}`);
  }

  const args = buildArgs(match.info, ctx);
  console.log(`Calling ${spaceName} -> ${match.key} (${args.length} params)`);

  const result = await client.predict(match.key, args);
  const url = extractImageUrl(result.data);
  if (!url) {
    throw new Error(`${spaceName} ne result image return nahi ki.`);
  }
  return url;
}

app.get('/', (req, res) => {
  res.send('Virtual Try-On Server (Auto-Discovery Kolors + CatVTON + IDM-VTON) is Running!');
});

app.post('/try-on', async (req, res) => {
  try {
    const { humanImage, garmentImage, category, description, seed } = req.body;

    if (!humanImage || !garmentImage) {
      return res.status(400).json({ success: false, error: 'Dono photos zaroori hain.' });
    }

    const ctx = {
      humanBlob: await toBlob(humanImage),
      garmentBlob: await toBlob(garmentImage),
      clothType: mapClothType(category),
      description: description || 'A stylish full outfit',
      seed:
        typeof seed === 'number' && Number.isFinite(seed)
          ? Math.abs(Math.floor(seed)) % 100000
          : Math.floor(Math.random() * 100000),
    };

    const { Client } = await import('@gradio/client');

    const engines = [
      { name: 'Kwai-Kolors/Kolors-Virtual-Try-On', preferred: ['/tryon', '/submit', '/generate'] },
      { name: 'zhengchong/CatVTON', preferred: ['/submit_function', '/tryon'] },
      { name: 'yisol/IDM-VTON', preferred: ['/tryon'] },
    ];

    let rawUrl = null;
    let usedEngine = '';
    const errors = [];

    for (const eng of engines) {
      try {
        rawUrl = await runSpace(Client, eng.name, eng.preferred, ctx);
        usedEngine = eng.name;
        break;
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        console.error(`${eng.name} skipped/failed:`, msg);
        errors.push(`${eng.name}: ${msg}`);
      }
    }

    if (!rawUrl) {
      const combined = errors.join(' | ');
      if (combined.toLowerCase().includes('quota')) {
        throw new Error('Free Hugging Face GPU quota abhi full hai. Thodi der baad try karein.');
      }
      throw new Error(`Try-On fail hua: ${combined}`);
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
