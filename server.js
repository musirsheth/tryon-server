const express = require('express');
const cors = require('cors');
const Replicate = require('replicate');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

const replicate = new Replicate({
  auth: process.env.REPLICATE_API_TOKEN,
});

app.get('/', (req, res) => {
  res.send('Virtual Try-On Server is Running!');
});

app.post('/try-on', async (req, res) => {
  try {
    const { humanImage, garmentImage, category, description } = req.body;

    if (!humanImage || !garmentImage) {
      return res.status(400).json({ success: false, error: 'Dono photos zaroori hain.' });
    }

    const output = await replicate.run(
      "cuuupid/idm-vton:0513734a452173b8173e907e3a59d19a36266e55b48528559432bd21c7d7e985",
      {
        input: {
          human_img: humanImage,
          garm_img: garmentImage,
          garment_des: description || "A stylish outfit",
          category: category || "dresses",
          steps: 30,
          crop: false
        }
      }
    );

    let resultUrl = Array.isArray(output) ? output[0] : output;
    if (resultUrl && typeof resultUrl.url === 'function') {
      const u = resultUrl.url();
      resultUrl = typeof u === 'string' ? u : u.href;
    } else {
      resultUrl = String(resultUrl);
    }

    res.json({ success: true, resultUrl });
  } catch (error) {
    console.error('Try-On Error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
