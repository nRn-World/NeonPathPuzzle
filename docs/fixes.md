# Fixes

- Fixed `cross-env` missing by running `npm install`.
- Fixed `i18n.ts` duplicate Swedish keys and missing English `resumeCard*`/`idleNudge*` keys; added `duelOffline` across EN/SV/ES/TR.
- Fixed mobile toast covering top header (`ToastViewport` moved to `bottom-20` on mobile) and reduced `TOAST_REMOVE_DELAY` to 4000ms + 3500ms duration.
- Fixed duplicate Undo/Restart/Hint buttons on mobile by hiding header copies below `sm` (`hidden sm:inline-flex` in `Header.tsx`).
- Fixed `PLAY ONLINE` dead-end by gating button on `leaderboardEnabled()` in `MenuHero.tsx` and showing `duelOffline` + Back button in `Duel.tsx`.
- Fixed `GameCanvas.tsx` keyboard arrows/undo not working without manual focus by adding a safe `window` `keydown` listener.
- Constrained `ThemeSelector.tsx` popover height (`max-h-[min(70vh,...)]`) for cleaner scrolling.
