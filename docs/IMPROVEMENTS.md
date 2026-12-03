# Improvement backlog

Running list for the continuous improvement loop. One item per round: implement,
keep `npm run check`, `npm test` and `npm run build` green, then tick it off and
move it to the "Done" section with the commit and date.

Order is a guess at value, not a promise. Anything marked **verify** is a
suspicion that must be confirmed by playing the build before it is worked on.

## Next

1. **Resume a half-drawn line** (in progress) — a campaign level keeps the drawn
   path and elapsed time in localStorage, restores it on reopen, clears it on
   completion or restart.
2. **Startup weight** — the `index` chunk is ~404 kB; StartMenu pulls in the
   skyline, hero and motion layers. Lazy-load or defer the decorative layers and
   re-measure with `npm run check:bundle`.
3. **Mobile thumb reach** — check undo / restart / hint placement in a 390 px
   viewport with one hand; move primary controls into the bottom reach zone.
4. **Screen-reader finish** — announce the star count and the reasons on the win
   card, and return focus to a sensible element after each modal closes.
   **verify** with a real screen reader pass over `tests/e2e/a11y.spec.ts`.
5. **Offline fonts** — the dev console showed failed `woff2` requests
   (`ERR_CACHE_MISS`); confirm the service worker precaches the font files so a
   cold offline start keeps the intended typography. **verify**
6. **Board quality signal** — 16 campaign boards hit the solver's search budget
   (see GAME_DESIGN.md). Consider showing a difficulty rating on the level card
   instead of regenerating campaign layouts, which would break saved ghosts.
7. **Return loop** — a short "here is where you stopped" card on the main menu
   when a run is in progress, with one tap to continue.

## Done

- 2026-12-03 — baseline verified: `npm run check` clean, `npm test` green,
  `npm run build` + `npm run check:bundle` within budget (1.35 MB, largest
  chunk 0.40 MB).
