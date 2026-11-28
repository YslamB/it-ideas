<div align="center">

# 💡 IT Ideas

**Small product ideas, built as working MVPs.**

Each folder is one idea: a `PROMPT.md` that describes the product, plus a working prototype you can open and try.

![HTML](https://img.shields.io/badge/HTML5-E34F26?logo=html5&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
![Three.js](https://img.shields.io/badge/Three.js-000000?logo=threedotjs&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome_Extension-4285F4?logo=googlechrome&logoColor=white)
![No build](https://img.shields.io/badge/build_step-none-brightgreen)

</div>

---

## 📦 Projects

| # | Project | What it is | Type |
|:-:|---|---|---|
| 001 | [👕 Threadly](001-t-shirt-custom-design/) | Design your own t-shirt in 2D and 3D | Web page |
| 002 | [🌐 OpenSites](002-open-sites-extension/) | See which Google results are blocked before you click | Chrome extension |
| 003 | [☕ Brewnote](003-virtual-coffe-website/) | Build a virtual coffee and send it to a friend | Web page |

---

### 001 · 👕 Threadly: custom t-shirt designer

> *A community marketplace for custom-designed t-shirts.*

Upload your own image or logo, place it on a shirt, and see it as a realistic print instead of a flat sticker on a drawing.

- **2D mode:** a hand-drawn SVG tee with fabric shading, folds and seams. The design blends into the cloth.
- **3D mode:** a soft, extruded Three.js shirt you can rotate. The design is projected onto it as a decal.
- **Controls:** shirt color, design position, scale and rotation, all updated live.
- **Community gallery:** sample designs with a "Try it on" button that loads them into the designer.

**Run it:** open [`001-t-shirt-custom-design/index.html`](001-t-shirt-custom-design/index.html) in a browser.

---

### 002 · 🌐 OpenSites: blocked-site checker for Google

> *Know which links will open before you click them.*

In countries where many websites are blocked, you often click a search result only to find that it doesn't load. OpenSites checks each result's domain in the background and puts a status icon next to it:

- ✅ **Reachable:** the site responds, so it will open.
- ❌ **Blocked or down:** no response, or the request was redirected to an ISP block page.

Browsers can't send real pings, so the extension sends a lightweight HTTP `HEAD` request with a timeout and caches the results. It runs only on Google search pages and has a small settings popup.

**Run it:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick [`002-open-sites-extension/opensites/`](002-open-sites-extension/opensites/). The [extension README](002-open-sites-extension/opensites/README.md) has more detail.

---

### 003 · ☕ Brewnote: send someone a virtual coffee

> *"I bought you a coffee ☕", as a small, playful gift.*

Build a cup of coffee step by step, then share it as a link. The person who opens the link watches the coffee being served with an animation, then reads your message.

- **Builder:** choose the cup, coffee type, milk, foam art, toppings and stickers, then add a personal message.
- **Shareable link:** the whole coffee is compressed into the URL, so there's no backend. A QR code is generated too.
- **Receiver view:** a serving animation, confetti, and the finished coffee card.
- **Hand-drawn SVG:** every cup, drink and sticker is inline SVG, and the page still works if the CDN libraries fail to load.

**Run it:** open [`003-virtual-coffe-website/index.html`](003-virtual-coffe-website/index.html) in a browser.

---

## 🧭 How this repo works

```
it-ideas/
├── 001-t-shirt-custom-design/   PROMPT.md + index.html
├── 002-open-sites-extension/    PROMPT.md + opensites/ (unpacked extension)
└── 003-virtual-coffe-website/   PROMPT.md + index.html
```

- **`PROMPT.md`** is the product brief: the goal, features, constraints and acceptance checks.
- **The prototype** is plain HTML, CSS and JavaScript. It needs no build step, no npm and no backend.

---

## 🤝 Contributing

This repo is **public and open to everyone**. If you see a way to make any of these ideas better, go for it!

- 🐛 **Found a bug or have an idea?** [Open an issue](https://github.com/YslamB/it-ideas/issues).
- 🔧 **Want to improve something?** Fork the repo and [send a pull request](https://github.com/YslamB/it-ideas/pulls).
- 💡 **Have a new idea?** Add it as a new numbered folder with a `PROMPT.md` and a prototype.
- ⭐ **Like it?** A star helps other people find the repo.

All contributions are welcome, small or big: fixes, new features, design polish, docs, translations.

## 📬 Contact

Questions, feedback or collaboration ideas? Feel free to reach out:

- GitHub: [@YslamB](https://github.com/YslamB)

<div align="center">

*One idea at a time.* ✨

</div>
