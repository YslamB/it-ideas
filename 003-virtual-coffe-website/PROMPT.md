You are a senior front-end engineer and motion designer with strong SVG, CSS animation and micro-interaction skills. Build an MVP web page for a product called **"Brewnote"**, a playful site where people make a **virtual coffee** and send it to someone as a small gift ("I bought you a coffee ☕").

## Goal
The user builds their own cup of coffee step by step (cup, coffee type, milk, foam art, toppings, stickers, a message) and gets a shareable link. The person who opens the link sees the finished coffee "being served" with a nice animation and the sender's message. This is an MVP to demo the idea: no backend, no auth, no payments.

The MVP shows two things only:
1. **Create coffee** (the builder).
2. **Show result** (the served coffee card, which is also what the receiver sees).

## Deliverable
- **One self-contained `index.html` file.** All CSS and JS goes inline. It must work when opened directly in a browser (double-click, `file://`) and when hosted on any static host (GitHub Pages, Netlify). No build step.
- Vanilla JS in one inline `<script type="module">`. No React, Vue or other frameworks.
- External resources may only come from `cdn.jsdelivr.net`, `cdnjs.cloudflare.com` and Google Fonts, **pinned to an exact version**. This is the full allow-list:
  - `canvas-confetti` for the celebration.
  - `qrcode-generator` (or another QR library under ~20 KB) for the QR code.
  - GSAP 3 (optional) if you prefer it over the Web Animations API for timelines.
  - Google Fonts: a rounded display font ("Fredoka" or "Baloo 2"), a clean body font ("Nunito"), and a handwriting font ("Caveat" or "Patrick Hand").
- **The page must still work when a CDN fails** (offline, blocked network). Guard every library (`if (window.confetti)`) and fall back: CSS/WAAPI animations instead of GSAP, no confetti, QR hidden. Fonts fall back to system stacks.
- Everything visual (scene, cups, drinks, toppings, stickers, icons) is **hand-written inline SVG**. No image files, no emoji as the main graphics (emoji in text is fine).

## Sharing without a backend
- **Encoding** (comment it in the code): `state` → compact JSON with short keys that stores only option indexes, numbers and the user's text (never SVG markup or anything that can be derived) → `CompressionStream('deflate-raw')` → base64url → `#c=<data>`. Decode is the exact reverse. If `CompressionStream` is missing, store plain base64url JSON and mark it with a different prefix character so the decoder knows.
- Catalog lists that the link refers to by index are **append-only** (never reorder or delete entries), and the data carries `v: 1`, so old links keep working.
- **Length budget:** the whole hash must stay under **2,000 characters** (so it survives chat apps and fits in a QR code). Message ≤ 140 characters, names ≤ 24. Round every number: sticker positions to whole scene units, rotation to whole degrees, scale to 2 decimals.
- **Treat the hash as untrusted input.** Validate every field: unknown index → default, numbers clamped to their range, arrays capped (≤ 8 stickers, drawing point budget), strings trimmed to their max length, unknown keys ignored.
- On load and on `hashchange`: if the hash has `c=`, decode it and open the **Result view in receiver mode**. Otherwise open the **Create view**. If decoding or validation fails (broken or old link), show a friendly "This coffee spilled ☕💦" screen with a "Make your own" button. Never leave a blank page or throw to the console.
- The share link is the current page URL without its hash, plus `#c=…`. (Don't use `location.origin`: it is the string `"null"` on `file://`.) When the page runs from `file://`, still build the link but show a small note in the share panel: "Links only work for other people once this page is hosted (e.g. GitHub Pages)."
- Don't write `#c=` into the sender's address bar (a reload would turn them into the receiver). Autosave the builder draft to `localStorage` (inside try/catch) so a refresh doesn't lose work.

## The renderer (read this before you draw anything)
- One `renderCoffee(state, options)` function builds the whole scene as an SVG string with a **fixed viewBox** (for example `0 0 400 400`). The builder preview, the result card, the option thumbnails and the PNG export all use it. Options cover things like theme, liquid level, hide stickers and a unique **id prefix**: several inline SVGs live on the same page, so every `clipPath`, gradient and filter id must be unique per instance.
- Draw the cup in a **slight top-down 3/4 view** so the top of the drink is a visible ellipse. Foam, latte art, powders and drawings are made in a flat circle and then squashed onto that ellipse (scaleY ≈ 0.25–0.35) and clipped to the rim.
- Layer order, bottom to top (comment the clip paths): wall and table → cup shadow → saucer → back of the cup interior → liquid body (clipped to the cup interior) → drink surface (clipped to the rim ellipse) → art, powders, drizzle → things that stick up (whipped cream, marshmallows, ice, straw, cinnamon stick) → front wall of the cup with shading and rim highlight → stickers → steam.
- **Transparent cups** (latte glass, tall iced glass) show the drink's layers through the glass (espresso / milk / foam bands) and their condensation. **Opaque cups** (ceramic mug, paper cup, espresso cup, kawaii mug) only show the drink's surface through the opening.
- The paper to-go cup is shown **without its lid** in the builder so the art stays visible.
- The **liquid level** is one number from 0 to 1. It positions the liquid body and the surface ellipse (which gets narrower in tapered cups). Pouring and sipping both animate this one value, using transforms only.

## View 1: Create coffee (builder)

### Layout
- **Header:** logo (a small animated steaming cup), the tagline "Send a coffee, warm a heart", a theme toggle and a sound toggle (sound off by default).
- **Left / top:** a large **live cup preview** on a cozy café table scene (wood or marble surface, a wall behind it, soft shadow, a little steam).
- **Right / bottom:** a **step-by-step panel** with a progress bar and Back / Next buttons. The user can also jump to any step by clicking its tab. The last step's Next button becomes "Brew it ☕".

### Steps
1. **Cup:** 6 cup styles (classic ceramic mug, latte glass, paper to-go cup with a sleeve, tiny espresso cup with a saucer, tall glass for iced coffee, cute "kawaii" mug with a face). Plus a cup color picker with 8 pastel swatches. On glass cups the color goes to an accent (for example the straw or a colored base) instead of the glass itself. Cup thumbnails are drawn by the renderer in the current color.
2. **Coffee:** Espresso, Americano, Cappuccino, Latte, Mocha, Matcha latte, Iced coffee, Hot chocolate. Each drink is data: its colors, its layer recipe (bottom to top, for example espresso + milk + foam), whether it has foam (needed for latte art), its default milk and whether it is iced. Choosing a drink applies its default milk. Iced coffee shows ice cubes, a straw and condensation drops, and has no steam. Any cup can hold any drink.
3. **Milk & sweetness:** milk type (none, regular, oat, almond) changes the milk and foam colors a little. A sugar slider (0–5 cubes): each added cube drops into the cup with a little splash.
4. **Latte art:** choose a pattern (heart, rosetta/leaf, tulip, swan, smiley, none). Patterns are white foam on light-brown crema, like real latte art. Also offer **draw your own**: a large circular foam canvas where the user paints with a brown "chocolate" brush (pointer events, `touch-action: none`, Undo, Clear). Store strokes as points on a 0–63 grid, simplified with Ramer–Douglas–Peucker, with a total budget of ~300 points, and show an "ink left" meter when it runs out.
   - Drinks without foam (espresso, americano, iced coffee) or with milk "none" can't show art: show a hint with a one-click "Make it a latte" button instead of silently doing nothing.
   - If whipped cream is selected, show the hint "Whipped cream will cover your art".
5. **Toppings:** cinnamon dust, cocoa powder, whipped cream, marshmallows, caramel drizzle, sprinkles, a cookie (on the saucer, or on the table when the cup has no saucer) and a cinnamon stick (leaning out of the cup). Several can be selected at once. Each one animates in when added: powder falls from above, cream swirls up with a springy scale, the drizzle draws itself with `stroke-dashoffset`, marshmallows drop and bob.
6. **Stickers:** a tray of **16+ cute inline-SVG stickers** (hearts, stars, sparkles, a cat, a sun, a cloud, a croissant, "you got this", "thank you", "good morning", a rainbow, a bear, a flower, a coffee bean, a rocket, a crown).
   - Adding: drag from the tray onto the scene with a mouse, or **tap a sticker to add it** at a free spot (on touch screens a drag would fight the panel's scrolling, so tap-to-add is the main way there).
   - Placed stickers can be moved, scaled, rotated and deleted. Selecting one shows a frame with one corner handle (drag: distance changes scale, angle changes rotation) and a delete button. Two-finger pinch on a selected sticker also scales and rotates it.
   - Store each sticker as `{id, x, y, scale, rotation}` in **scene viewBox units**, so it lands in exactly the same place at every screen size, in the result and in the PNG. Convert pointer positions with `svg.getScreenCTM().inverse()`.
   - Keyboard: Tab focuses placed stickers, arrow keys move (Shift = bigger steps), `+` / `-` scale, `[` / `]` rotate, Delete removes, Esc deselects.
   - Stickers have a white die-cut border and a soft drop shadow (an SVG filter with `feMorphology` dilate works well), a small "peel and stick" squish when placed, and a wiggle on hover. Maximum 8 stickers (show "5 / 8").
7. **Message:** "To" name, "From" name, a short message (140 characters, live counter), and a mood (cozy, cheer up, thank you, happy birthday, good morning, sorry; default cozy). The mood changes the scene's wall and window, the accent color and the Result celebration a little.

### Builder behavior
- The preview updates **live and with animation** on every change: liquid pours in from a stream when the drink changes, foam rises and the art fades in, the cup does a little squash-and-bounce when swapped.
- Steam: 2–3 soft wavy SVG paths that rise and fade in a loop (hidden for iced drinks).
- A **"Surprise me 🎲"** button makes a random good-looking coffee. It changes only the visuals (not To/From/message) and follows simple rules: art only on foamy drinks, 1–3 toppings, 2–3 stickers placed on nice, non-overlapping spots.
- A **"Start over"** action restores the default coffee.
- **"Brew it ☕"** goes to the Result view in sender mode with a pouring animation.

## View 2: Show result

Two modes, same screen:
- **Sender mode** (right after "Brew it"): the coffee is poured, then the finished card is shown with the share tools.
- **Receiver mode** (opened from a link): the serving animation runs first, then the finished card.

### Serving animation (receiver)
1. A closed **paper bag** labeled "For {To} ☕" sits on the café table with a gentle idle wobble and a "Tap to open" hint. It is a real `<button>`, so Enter and Space work too. A bag works for every cup style; a lid would not.
2. After the tap, one sequence of about 3–4 seconds plays: the bag opens and drops away, the cup rises out of it, steam starts, the stickers pop onto the scene one by one with a springy scale, the message card slides up like a handwritten note with the text typed out letter by letter in the handwriting font, and a short confetti or heart burst plays based on the mood.
3. A "Skip" button, a click anywhere or Esc during the sequence jumps straight to the final state.
4. With reduced motion: no wobble, the sequence becomes a short fade, the full text shows at once, no confetti.

### Result screen content
- The finished coffee (same renderer as the builder) in a nicely framed "café card" with the drink name built from the choices: [milk if oat/almond] [main flavor topping] [drink] [with a {art}], for example "Oat Caramel Latte with a heart".
- "From {From} to {To}" plus the message. Empty names fall back to "a friend" and "you".
- A small **"coffee receipt"** ticket (dashed border, zig-zag torn edge, monospace font) listing the choices in a fun way: "1 × Cappuccino, 2 × sugar, extra love: ∞, price: free (it's virtual)". The order number comes from a hash of the encoded data, and the date is the day the sender brewed it (stored in the link as a day number).
- **Sip:** the receiver can click or tap the cup (and there is also a "Sip" button for keyboard users). Each sip lowers the liquid level by a fifth with a little tilt and a "slurp~" bubble. When it's empty, show "Thank you for the coffee!" with a small heart burst and a "Refill" button. Sips are not saved in the link.
- A **"Send a coffee back ☕"** button opens the builder with the default coffee, To and From swapped, an empty message, and the hash cleared.

### Share tools (sender mode)
- **Copy link** button (Clipboard API with a fallback for when it is blocked, and a "Copied!" toast).
- **Native share** with `navigator.share`, shown only when it is available.
- Quick share links: WhatsApp, Telegram, X, Email (prefilled text + link, everything URL-encoded).
- **Download as image (PNG):** build a standalone card SVG with the renderer (scene + drink name + From/To + message), draw it on a canvas at 2× and export it with `toBlob`.
  - No `<foreignObject>` and no external references, or the canvas gets tainted or blank. Load the SVG into the image as a `data:` URL.
  - SVG text does not wrap, so break the message into lines yourself.
  - Web fonts don't load inside an SVG image. Fetch the Google Fonts CSS with the `text=` parameter (only the needed glyphs), inline the font files as base64 `@font-face` rules, and fall back to system fonts if that fails.
- A **QR code** of the link, styled to match the page. Hide it with a short note if the link is too long.
- **"Preview as receiver"** opens the link in a new tab, so the sender can see what their friend will see.
- **"Edit coffee"** goes back to the builder with the state kept.

## Design & UX
- Warm, cozy, cute style: cream / latte / mocha / caramel palette with one pastel accent (the mood can shift it). Rounded shapes, soft shadows, and a light paper grain texture (`feTurbulence`) on the background. Render the grain once as a static background image; never animate SVG filters.
- Fonts: the rounded display font for headings, the body font for UI, the handwriting font for messages.
- **Animations everywhere, but smooth:** animate only `transform` and `opacity` (plus `stroke-dashoffset` for drawn lines), aim for 60fps, use springy easing for UI pops and slow easing for liquids. When you animate an SVG element with CSS or WAAPI, put the animation on an inner wrapper `<g>`, because a CSS transform replaces the element's own `transform` attribute. Use `transform-box: fill-box` for sensible transform origins. Add small idle animations (steam, sticker wiggle on hover, the kawaii mug's face blinking).
- Respect `prefers-reduced-motion`: shorten or turn off big animations and keep the result readable.
- Light theme by default, following `prefers-color-scheme`, with a manual "night café" dark theme toggle (CSS variables). The theme is the viewer's own preference: remember it in `localStorage` and never put it in the link. The scene has its own night colors (darker wall, night sky in the window).
- Optional sounds (pop, pour, slurp) made with the Web Audio API, no audio files, **off by default**.
- Fully **responsive** and mobile-first. Below ~820px the preview sits on top (around 40% of the screen height) and the step panel becomes a bottom sheet that scrolls inside itself and never covers the cup. Use `dvh` units and safe-area insets, make touch targets at least 44px, and set `touch-action: none` on the scene so sticker dragging works well on touch.
- Accessibility:
  - The step tabs follow the ARIA tabs pattern (arrow keys move between tabs).
  - Options are real radio buttons and checkboxes (visually restyled), so keyboard navigation works natively.
  - Visible focus rings and AA contrast.
  - The scene SVG has `role="img"` and an `aria-label` that describes the coffee and updates with it.
  - A polite `aria-live` region announces changes ("Cup: latte glass").
- Ship a **nice default coffee** (latte in a pastel mug, heart art, two stickers) so the preview never looks empty.

## Code quality
- Organize the JS into clear sections inside the file: `utils`, `catalog` (cups, drinks, milks, arts, toppings, stickers and moods as data + SVG), `state`, `renderer` (builds the scene SVG from state), `builder` (steps UI), `stickers` (drag/scale/rotate), `share` (encode/decode, copy, share, PNG export, QR), `result` (serving animation, sip interaction), `app` (routing and startup).
- Keep a single `state` object as the source of truth. The same `renderer` draws the builder preview, the result card and the PNG export.
- Sanitize the user's text when you render it: use `textContent`, never `innerHTML` with user input, because it comes from the URL. When user text goes into an SVG string (the PNG export), XML-escape it.
- Comment the non-obvious parts: the URL encoding, the liquid/foam layering and clip paths, and the sticker transform math.

## Priorities
If you have to cut scope, cut from the bottom of this list, and never ship stubs: every visible control must work. No `TODO`s and no "rest of the code here" placeholders.
1. **Must:** the renderer, all 7 builder steps, encode/decode with receiver mode and the spilled screen, the result card with receipt and sip, copy link, responsive layout, reduced motion.
2. **Should:** the serving animation, sticker handles and pinch, draw-your-own art, topping animations, PNG export.
3. **Could:** QR code, sounds, dark-theme polish, the mood decorations in the scene.

## Acceptance checks (verify these before you finish)
- Opening the file with no hash shows the default coffee on the table. It never looks empty.
- Build a coffee → "Brew it" → "Copy link" → open the link in a new tab: the receiver sees the same cup, drink, art, drawing, toppings, sticker positions and message after the serving animation.
- Changing one character in the hash shows the spilled screen with no console errors.
- A link whose message is `<img src=x onerror=alert(1)>` shows that text as plain text.
- A coffee with 8 stickers, a full drawing and a 140-character message produces a hash under 2,000 characters.
- At 375px width: no horizontal scroll, the bottom sheet doesn't cover the cup, and tap-to-add and touch dragging of stickers both work.
- With `prefers-reduced-motion: reduce`: no confetti, no big motion, everything readable.
- Keyboard only: you can go through every step, place and move a sticker, and press "Brew it".
- The downloaded PNG shows the scene, the stickers and the message. It is not blank and doesn't throw a tainted-canvas error.
- With the CDNs blocked, the builder, sharing and the result still work.

## Output
- If you can write files, write `index.html` next to this prompt. Otherwise return the complete file in one code block. Never truncate it.
- Then give a short list of what is implemented, known limits (for example: links made from `file://` don't open for other people), and what could come next. For the "next" list, suggest things like a backend with short links, a "coffee wall" of public coffees, sending by email or SMS, real tipping ("buy me a real coffee" with Stripe), more sticker packs, animated GIF/video export, and a group "coffee round" for teams.
