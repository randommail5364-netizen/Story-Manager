# Story Manager — working rules from the user

- **No arbitrary size limits on the pinned memory message.** Never add a character/token cap that cuts or shrinks it, and never send a smaller version than the full memory. Reduce size only by removing what is genuinely redundant or out of date (duplicates, finished goals, old states), never by a fixed limit.
- Explain and ask before building anything; bug fixes for reported breakage are fine.
- Fixes must work for any story, never just one (no story names or story-specific rules in the code; `test/neutral.test.js` checks this).
- **No band-aid fixes.** Find and fix the root cause, so the fix holds for any and all stories, not just the export being looked at. A workaround (tolerating bad input, guessing a missing value) is only a safety net behind a real fix, never instead of one, and say plainly which is which.
- Do not run the browser test suite (`test/e2e.test.js`); release after the unit, genre and real-story tests.
- Keep exported test stories (`test/data/`) out of git.
- **Keep Diagnostics complete.** Every new feature or setting adds what is needed to check it to Diagnostics (counts, status, which device, which version, timing, what was refused and why) — as much information as helps find problems, never story text.
- **Spot-check every export with the story.** Whenever the user sends an "Export with the story" file, besides what they asked:
  - run the whole-file checks (refusals and their causes, things in the story never recorded, threads that should have closed, duplicates, gaps);
  - read **every 20th reply** (20, 40, 60, …) and **the last 20 replies** closely against what the manager recorded from them;
  - check **everything the manager made and uses** against the story: the pinned message, "Now", threads, secrets (who knows), characters and views, MC and romantic-interest marks, groups, world, moments, chapters, portraits, ideas;
  - report briefly what was missed, wrong or fine.
