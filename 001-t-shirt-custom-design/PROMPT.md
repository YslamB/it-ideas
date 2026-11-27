You are a senior front-end engineer with strong Three.js and SVG skills. Build an MVP web page for a product called **"Threadly"**, a community-driven marketplace for custom-designed t-shirts.

## Goal
The main feature is a **t-shirt designer**. The user sees a t-shirt, uploads their own image or logo, and places it on the shirt. The result should look like a real printed shirt, not a flat sticker on a drawing. This is an MVP to demo the idea: no backend, no auth, no payments.

## Deliverable
- **One self-contained `index.html` file.** All CSS and JS goes inline. It must work when opened directly in a browser (double-click), with no build step.
- External libraries may only come from a CDN (`cdn.jsdelivr.net` or `cdnjs.cloudflare.com`), loaded through an `<script type="importmap">`.
- Use **Three.js** (latest r16x+) with `OrbitControls`, `SVGLoader` and `DecalGeometry` from `three/addons/`. No other frameworks (no React or Vue). Use vanilla JS ES modules.

## Page layout
1. **Header:** logo text, nav (Explore, Create, Sell), a fake "Sign in" button.
2. **Hero / Designer section** (the main part, above the fold):
   - Left: the large **shirt viewport**.
   - Right: the **control panel**.
3. **Community gallery:** a grid of 8–12 sample "community designs" (fake data: design title, creator name, price, likes). Draw each design as an inline SVG (geometric logos, text badges, simple illustrations) on a small shirt preview. Clicking a card's "Try it on" loads that design into the designer.
4. **Footer:** simple links.

## Shirt viewport: two modes, toggle between them

### Mode A: 2D SVG (default, must always work)
- Draw the t-shirt as a **hand-written inline SVG**: a classic crew-neck tee silhouette with body, sleeves, collar rib, and seam lines.
- Make it look realistic with SVG only:
  - Fill the shirt with the selected color.
  - Add a **fabric shading overlay**: soft gradients for folds under the arms and sides, and a darker collar/inner neck. Use `mix-blend-mode: multiply` or SVG filters.
  - Add a subtle **fabric texture** with `feTurbulence` noise.
- Show the user's design inside a **clipPath print area** on the chest (front) or back. Apply a light `feDisplacementMap` and a multiply blend so the design follows the fabric folds like a real print.
- The design must be **draggable, scalable and rotatable** with on-canvas handles (mouse and touch). Keep it constrained to the print area. Show a dashed print-area outline while dragging.

### Mode B: 3D (Three.js)
- **Without an external model file:** take the same t-shirt SVG outline path, load it with `SVGLoader`, and build the 3D shirt with `ExtrudeGeometry`. Use a generous `bevelSize`/`bevelThickness` and enough bevel segments that it looks soft and pillowy. Center it and scale it sensibly.
- **Material:** `MeshStandardMaterial` with high roughness for a fabric look and the selected shirt color. Optionally add a procedural canvas noise texture as a bump/normal map for cotton texture.
- **Design on the shirt:** render the user's image onto the front face with `DecalGeometry` (preferred), or use a `CanvasTexture` that composites shirt color and design. Moving, scaling or rotating the design in the panel updates the decal live.
- **Optional:** let the user upload their own `.glb` t-shirt model (`GLTFLoader`). When they do, project the decal onto that mesh instead.
- **Scene:** soft studio lighting (hemisphere + key + rim light), a subtle ground shadow, `OrbitControls` with damping and limited zoom/polar angle, and a slow auto-rotate that stops on user interaction.
- Use `devicePixelRatio`, handle window resize, and dispose old geometries/textures when the design changes.

## Control panel
- **Upload design:** drag-and-drop zone plus file input. Accept PNG, JPG, SVG and WEBP. Read files locally (FileReader / object URL), never upload them anywhere.
- **Shirt color:** 8 swatches (white, black, heather grey, navy, red, forest green, sand, pastel pink) plus a custom color picker.
- **Placement:** Front / Back toggle, and presets (Center chest, Left chest pocket, Full front, Upper back).
- **Transform sliders:** scale, rotation, X/Y offset. Keep them in sync with the on-canvas handles.
- **Print style:** opacity, plus a "Print look" toggle (Normal vs. Vintage/faded, which lowers contrast and adds a slight texture).
- **Add text:** text input, a few Google Fonts, color, and curved-text option. The text becomes a second design layer.
- **Buttons:** 2D/3D toggle, "Reset", "Download mockup (PNG)" (export the current 2D SVG or the 3D canvas), and "Publish to marketplace" (fake: adds the design as a new card at the top of the gallery with a toast message).
- **Price preview:** base price plus a small markup slider ("Your earnings: $X per sale").

## Design & UX
- Modern, clean e-commerce look: light theme by default with a dark-mode toggle (CSS variables), rounded cards, soft shadows, and one accent color.
- Fully **responsive**. On mobile, the viewport stacks on top and the panel goes below.
- Smooth transitions when changing shirt color or switching modes.
- Accessibility: labeled inputs, keyboard-focusable controls, alt text.
- Ship a **default demo design** (an inline SVG logo) so the shirt never looks empty on first load.

## Code quality
- Organize the JS into clear sections or modules inside the file: `state`, `svgRenderer`, `threeRenderer`, `controls`, `gallery`, `utils`.
- Keep a single `state` object as the source of truth (color, side, layers[], transform, mode). Both renderers read from it.
- If WebGL is unavailable or the 3D setup fails, fall back to 2D mode gracefully and show a small notice.
- Comment the non-obvious parts: decal projection, SVG displacement and blending.

## Output
Return the complete `index.html` in one code block, then a short list of what is implemented and what could come next. For the "next" list, suggest things like a real backend, Stripe, a print-on-demand API (Printful/Printify), user accounts, a cloth-simulated 3D model, and AR try-on.
