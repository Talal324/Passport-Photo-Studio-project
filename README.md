# Passport Photo Studio

Free, private passport / ID photo maker. Everything runs in your browser — no uploads, no server, no API key.

## Features
- **AI background remover** (ONNX model, self-hosted in `vendor/`): Best (88 MB) / Fast (44 MB) / Quick offline mode. Edge softness + edge trim sliders.
- **Always centred**: photo auto-centres; arrow pad (▲ ▼ ◀ ▶ ◎) with press-and-hold, drag, pinch/scroll zoom, arrow keys, Auto-centre subject.
- **Auto-fit head** (sizes the head to ~72% of the frame and centres it), hold-to-compare with the original, settings remembered between visits.
- Works offline after the first visit (service worker caches the app and AI model); installable as an app on phones.
- Straighten, rotate 90°, flip, brightness / contrast / colour, face guide + grid.
- Sizes: 35×45, 2×2 in, 33×48, 40×60, 30×40, 35×35, 50×70 mm, custom.
- Print sheet on A4 / Letter / 4×6 / 5×7 / A5, always centred (last row too), layout shift arrows, auto columns, "Fill the page", cut guides.
- Export: PNG/JPG (with max-KB limit for online forms), sheet PNG, sheet PDF, print.

## Run locally
The AI model needs HTTP (not `file://`):
```
python3 -m http.server 8000   # then open http://localhost:8000
```
## Deploy (GitHub Pages)
Push to `main`; the included workflow publishes the site. In the repo: Settings → Pages → Source: **GitHub Actions**.

## Licence note
Background removal uses `@imgly/background-removal` (AGPL-3.0) and its models; keep the source public or obtain a commercial licence from IMG.LY. Check official photo rules of your authority before submitting.
