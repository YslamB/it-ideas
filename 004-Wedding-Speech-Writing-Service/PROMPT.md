You are a senior front-end engineer and product designer with strong copywriting, typography and UX skills. Build an MVP web page for a product called **"Toastwell"**, a professional wedding speech writing service. Toastwell writes speeches for the **best man, maid of honor, father of the bride, and the couple**, and offers **one-on-one coaching sessions** so the speaker can deliver the speech with confidence.

## Goal
A nervous speaker lands on the site, sees that the service is warm and trustworthy, answers a short guided questionnaire about the couple, gets a **draft speech** built from their answers, practices it in a **rehearsal studio**, and then books a package with a professional writer and coaching sessions. This is an MVP to demo the idea: no backend, no auth, no real payments, no AI API calls.

The MVP shows four things:
1. **Landing page** (what the service is, speech types, packages, coaching).
2. **Speech Builder** (guided questionnaire → draft speech).
3. **Rehearsal Studio** (teleprompter, timer, voice recording, delivery tips).
4. **Booking** (pick a package and coaching slots → request summary).

## Deliverable
- **One self-contained `index.html` file.** All CSS and JS goes inline. It must work when opened directly in a browser (double-click), with no build step.
- Vanilla JS (ES modules are fine). No React, Vue or other frameworks.
- External libraries may only come from a CDN (`cdn.jsdelivr.net` or `cdnjs.cloudflare.com`). Keep them minimal. Allowed and useful: Google Fonts, `canvas-confetti` for the booking success moment, and `jsPDF` for exporting the speech. Icons and illustrations (rings, champagne glasses, microphone, florals) are **hand-written inline SVG**. No external image files.
- Simple hash routing between views: `#/`, `#/builder`, `#/studio`, `#/book`. Back/forward buttons must work.

## Persistence without a backend
- Keep one `state` object (questionnaire answers, generated draft, edits, chosen package, selected coaching slots) and save it to `localStorage` on every change, wrapped in `try/catch`. The site must still work if storage is blocked.
- On load, if a saved draft exists, show a small "Continue your speech" banner on the landing page.
- Version the saved data (`v: 1`) so future changes don't break old drafts.
- A "Start over" button clears the state after a confirm dialog.

## View 1: Landing page

### Sections
1. **Hero:** headline like "Speeches they'll remember. Delivered with confidence." with a sub-line about professional writers and coaching. Two buttons: "Start my speech (free draft)" → builder, and "See packages" → scrolls to pricing. Decorative inline-SVG florals and two clinking champagne glasses with a small sparkle animation.
2. **Who we write for:** four cards: **Best Man**, **Maid of Honor**, **Father of the Bride**, **The Couple** (joint speech / vows-style thank you). Each card has an icon, the typical length (for example "3–5 min"), the tone it usually needs, and a "Start this speech" button that opens the builder with that role preselected.
3. **How it works:** 4 steps with a connecting line: Tell us your stories → We write your draft → Revise together → Coaching & rehearsal.
4. **Packages (pricing):** three tiers shown as cards, with the middle one highlighted as "Most popular":
   - **Essentials:** professionally written speech, 1 revision, delivered in 7 days.
   - **Signature:** speech + 3 revisions + **2 coaching sessions** (video call), delivered in 5 days.
   - **Showstopper:** unlimited revisions + **4 coaching sessions** + a final dress rehearsal + rush delivery (72 h).
   Use clear placeholder prices, and a toggle to add extras (rush delivery, a second speech, a printed keepsake card).
5. **Coaching:** what happens in a session (pacing, pauses, eye contact, handling nerves, mic technique, timing the laughs), session length (45 min), and a short "meet the coaches" row with 3 placeholder coach profiles (initials avatar, specialty). Mark them clearly as sample profiles.
6. **Sample excerpts:** a tabbed block with a short sample opening for each role, so visitors can feel the quality of the writing.
7. **Testimonials:** 3 quote cards, clearly labeled as placeholder content.
8. **FAQ:** an accordion (Is it really my speech? How long should it be? What if I'm terrified of public speaking? Is my information private? What if the wedding is next week?).
9. **Footer:** small links and a final call to action.

## View 2: Speech Builder

### Layout
- **Left / top:** the questionnaire as a step-by-step panel with a progress bar, Back / Next buttons, and clickable step tabs.
- **Right / bottom:** a **live speech preview** styled like an elegant card or paper sheet, which updates as the user answers.

### Steps
1. **Your role:** Best Man, Maid of Honor, Father of the Bride, The Couple. The rest of the questions adapt to the role (for example "How long have you known the groom?" for the best man, "Tell us about the day she was born" for the father of the bride, "Who do you want to thank?" for the couple).
2. **The basics:** speaker name, couple's names, partner names, wedding date, venue (optional), how the speaker knows the couple.
3. **Tone:** pick one or mix with sliders: Heartfelt ↔ Funny, Short ↔ Detailed, Formal ↔ Casual. Show a one-line example of the chosen tone.
4. **Your stories:** 2–3 guided prompts with helper hints ("A moment that shows who they really are", "The first time you met their partner", "A funny but safe story"). Include a small **"Is this story wedding-safe?" checklist** (no exes, nothing embarrassing for the grandparents, no inside jokes only 3 people get).
5. **The couple:** 3 words that describe them, how they met, what makes them work together, a wish for their future.
6. **Thank-yous & toast:** people to thank (for the couple and father of the bride roles), and the closing toast line.
7. **Length:** target duration (2, 3, 5 or 7 minutes). Show the target word count using about **130 words per minute**.

### Draft generation (no AI, template-based)
- Build the draft from a **library of hand-written templates** per role and tone, with clear sections: **Opening / introduction → Who I am → Story → The couple → Thank-yous (if relevant) → Toast**.
- Each section has 2–3 variants per tone so the result doesn't feel robotic. A **"Rewrite this section 🔄"** button swaps to another variant.
- Fill the user's answers into the templates and fix grammar for names and pronouns (let the user pick pronouns for each partner; never guess from names).
- Show **word count**, **estimated speaking time**, and a color bar for how close it is to the target length.
- The draft is **editable in place** (contenteditable or textarea per section). Edits are saved. Highlight placeholders the user still needs to fill, like `[add a detail here]`.
- Add a short **writer's notes** sidebar with tips for that role ("Keep the roast to 30 seconds", "End by raising your glass and naming the couple").
- Buttons: "Practice this speech" → Studio, "Download PDF", "Copy text", and "Get it professionally written" → Booking with the role prefilled.

## View 3: Rehearsal Studio
- **Teleprompter mode:** large, readable text that scrolls smoothly. Controls for speed, font size, mirror mode, and play / pause (space bar). Pause markers (`/`) and emphasis (`*word*`) from the draft are shown as visual cues.
- **Timer:** a big elapsed-time clock with the target duration as a ring that fills up. It turns amber near the target and red when over.
- **Practice by section:** jump to any section and time it separately. Show a small table of time per section after a run.
- **Voice recording:** record with `MediaRecorder` (ask for mic permission, handle denial gracefully), then play the recording back in the page. Recordings stay in memory only and are never uploaded.
- **Delivery tips panel:** a rotating checklist (breathe before you start, look up at the end of each sentence, pause after the joke, hold the glass in your other hand, slow down at the toast).
- **Confidence check:** after a run, the user rates how it felt (1–5). Keep a small history of runs (time, rating) in local storage and show progress as a simple sparkline.
- A clear call to action: "Want a real coach to help? Book a coaching session →".

## View 4: Booking
- **Choose a package** (same three tiers as the landing page, with the extras toggles). Show a running total.
- **Pick coaching slots:** a simple calendar for the next 3 weeks with available 45-minute time slots (generated in JS, shown in the user's local time zone). The number of slots the user can pick matches the package. Block days after the wedding date.
- **Your details:** name, email, phone (optional), role, wedding date, and an optional "anything we should know?" field. Validate the inputs with clear, friendly error messages.
- **Attach the draft:** a checkbox to include the builder draft with the request.
- **Summary & confirm:** a clean order summary. "Send request" does **not** charge anything. It shows a success screen ("Your writer will reach out within 24 hours"), a small confetti burst, and an `.ics` download for the chosen coaching sessions.
- Show a clear MVP note: "Demo only: no payment is taken and no data is sent."

## Design & UX
- **Elegant, warm, wedding style:** ivory / cream background, champagne gold accents, deep ink text, with soft sage or blush as a secondary color. Thin gold dividers, generous white space, soft shadows, rounded corners.
- **Fonts:** a refined serif for headings (for example "Cormorant Garamond" or "Playfair Display"), a clean sans-serif for body text (for example "Inter" or "DM Sans"), and a large, very readable font for the teleprompter.
- **Tone of voice:** calm, encouraging and human. The audience is often nervous. Use microcopy like "You've got this" and "Most great speeches start messy."
- **Subtle animations:** fade/slide-in on scroll, gentle hover lifts on cards, sparkle on the champagne glasses, smooth transitions between builder steps. Use transforms and opacity only. Respect `prefers-reduced-motion`.
- Light theme by default with an optional dark "evening reception" theme (CSS variables).
- Fully **responsive** and mobile-first: on phones, the builder preview becomes a collapsible "Preview" sheet, and the teleprompter fills the screen.
- **Accessibility:** semantic HTML, labeled form controls, full keyboard navigation (steps, accordion, calendar, teleprompter shortcuts), visible focus rings, good color contrast (the gold must still pass on text), `aria-live` for the timer and toasts.
- Ship a **nice default example** (a best man speech for "Alex & Jordan") so the builder preview and the studio never look empty.

## Code quality
- Organize the JS into clear sections inside the file: `state`, `storage`, `router`, `catalog` (roles, questions, packages, coaches, tips), `templates` (speech sections per role and tone), `generator` (fills templates, word count, timing), `builder` (questionnaire UI and live preview), `studio` (teleprompter, timer, recorder, run history), `booking` (packages, calendar, form validation, `.ics` export), `export` (PDF, copy), `utils`.
- Keep a single `state` object as the source of truth. The builder, studio and booking all read from it.
- Sanitize all user text when you render it (use `textContent`, never `innerHTML` with user input).
- Comment the non-obvious parts: the template filling and pronoun handling, the words-per-minute timing math, the teleprompter scroll loop (`requestAnimationFrame`), and the `.ics` generation.

## Output
Return the complete `index.html` in one code block, then a short list of what is implemented and what could come next. For the "next" list, suggest things like a real backend with writer accounts and a client dashboard, AI-assisted first drafts reviewed by human writers, Stripe payments, live video coaching (WebRTC or a Zoom/Calendly integration), AI feedback on recorded rehearsals (pace, filler words, volume), shared drafts so the couple or family can comment, more speech types (mother of the bride, groomsman, rehearsal dinner, vow writing), and multi-language speeches.
