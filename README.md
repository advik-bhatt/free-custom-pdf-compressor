# Free Custom File Compressor

I got tired of all the paid apps out there.

A free, **100% in-browser** file compressor. Pick any file, type the size you want,
and it compresses locally on your device. **Nothing is uploaded** — there's no server,
no account, and no file-size limit beyond your own device's memory.

🔗 Live: deployed on Vercel (static site).

## What it does

| File type | Behaviour |
|-----------|-----------|
| **Images** (JPEG, PNG, WebP, GIF, BMP, AVIF…) | Re-encoded — and resized if necessary — to hit the **exact target size** you enter. Lossy: quality is traded down to reach small targets. Output as JPEG or WebP. |
| **PDFs** | Each page is rendered with [PDF.js](https://mozilla.github.io/pdf.js/) and re-compressed to approach your target, then reassembled with [jsPDF](https://github.com/parallax/jsPDF). Best for scan/image-heavy PDFs. Pages become images, so **text is no longer selectable**. |
| **Anything else** | Compressed losslessly with **gzip** (the browser's native `CompressionStream`). No data is lost, but an arbitrary target **cannot** be guaranteed — a file only shrinks as far as its redundancy allows. Already-compressed files (zip, mp4, docx…) may barely change. |

### An honest note on "compress anything to any size"

True *lossless* compression to an arbitrary size is mathematically impossible — you
can't reliably shrink already-random or already-compressed data. This tool is honest
about that:

- **Media (images, PDFs)** can hit a custom target because compression is *lossy* —
  it discards visual detail to meet your size.
- **Everything else** gets the best *lossless* gzip pass and tells you the real result.

## How it works

Everything runs client-side using standard web APIs:

- **Canvas `toBlob`** — re-encodes images at varying quality; a binary search finds the
  highest quality that fits your byte budget, scaling the image down only if needed.
- **PDF.js + jsPDF** (vendored under [`vendor/`](vendor/), no CDN) — rasterize and rebuild PDFs.
- **`CompressionStream('gzip')`** — streaming lossless compression for any file.

No build step, no framework, no dependencies to install — just static files.

## Project structure

```
index.html        # markup
styles.css        # styling (light + dark)
app.js            # compression engine + UI (ES module)
vendor/
  pdfjs/          # pdfjs-dist 4.10.38 (legacy build) — pdf.min.mjs + pdf.worker.min.mjs
  jspdf/          # jspdf 2.5.2 — jspdf.es.min.js
vercel.json       # security + caching headers
```

## Deploy

It's a static site, so deployment is trivial:

1. Push to GitHub.
2. Import the repo in [Vercel](https://vercel.com/new) — framework preset **Other**,
   no build command, output directory `.` (repo root).

Or with the CLI:

```bash
npm i -g vercel
vercel --prod
```

## Privacy

Your files are read and processed entirely in your browser. No bytes are ever sent
anywhere.

## License

MIT
