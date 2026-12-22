# Story Manager — design brief (v4.9)

A Tampermonkey userscript for MiniApps.ai. It keeps a **story state** for each chat, written by a
"keeper" AI (DeepSeek, `deepseek-chat`, OpenAI-compatible API) and pins it into the chat as one
message the story AI always sees. It must work for any story, run by itself while the user plays,
and never cut the pinned message to a size limit (see CLAUDE.md for the standing rules).

## 1. The state
One structured state per story, rebuilt at any time by replaying its history of changes.

- **Characters** (permanent ids; places, items, groups and creatures are entries too):
  - lasting: basics, appearance, personality, values, motivations, fears & insecurities, inner
    conflicts, communication style, usual reactions, skills, likes, dislikes, boundaries,
    backstory, how they have changed;
  - now: where, doing, feeling (with its cause), wants — one moment: a newer reply's values
    replace older ones;
  - **two-sided relationships**: each character's own view of each other (feelings, trust, what
    they think it is, what they intend), plus shared history and where they stand;
  - roles: the **main character (MC)** and the MC's **romantic interests** — suggested by the
    manager, confirmed or corrected by the user.
- **Groups**: members, dynamic, roles, agreements, tensions, plans. A group can own a thread or a
  secret; a group named among people stands for its members.
- **Threads**: goals, promises, appointments, mysteries. Status active · waiting · done · failed ·
  cancelled; a long-untouched open thread is shown as **dormant** (never closed for being quiet).
- **Secrets**: whose, what; who knows, suspects or wrongly believes (knowing is never undone).
- **World**: setting, rules, places, the current time.
- **Moments**: important events with their emotional weight (impact, consequence, resolution,
  lingering feelings).
- **Rules**: the user's permanent instructions.

## 2. How the keeper writes it
- The keeper answers with **changes**, not prose. With DeepSeek they come through a **strict tool
  format** (every field required, only allowed words); plain JSON is the fallback.
- Every change has the reply it comes from, an information type (event · intention · belief ·
  suspicion · hypothetical) and a certainty (explicit · inferred · uncertain).
- **Checks** before anything is applied: ids must exist; only an event closes a thread, adds a
  moment or makes someone know a secret; closing and knowing need a quote really in that reply;
  hypotheticals are not recorded; a trait the keeper only inferred counts once a second reply
  shows it; plans of different people never merge (one group containing the other's people does);
  the same answer twice changes nothing; one request's changes apply together or not at all.
- **Lenient reading** (safety net behind the strict format): the keeper's own words for kinds,
  fields and statuses; names instead of ids; missing reply numbers from the quote; things made
  before they are used; someone mentioned for the first time becomes a character.
- **Your edits win**: a correction gives way only to something newer; a lock never; rules, marks
  and MC set by the user are never changed by the keeper. Your edits survive rewinds.

## 3. Reading the story
- Each AI reply (with the user's message before it) is read once it is no longer among the newest
  *hold back* replies (default 3; 1 suggested). One request per reply in play; a rebuild reads up to
  20 replies or ~60,000 characters per request, saved after each.
- The request: the instructions, the state as the keeper sees it (ids, what is true now), the
  replies. The answer: changes and a one-line note per reply.
- **Chapters** every 5 replies, written from the replies themselves, in a second slot alongside;
  older chapters get a short version. A failed chapter is retried at the next update.
- **Review** every 25 replies: the original text of those replies against the whole state — adds
  what was missed, merges duplicates, updates what is out of date.
- **Roles**: after a rebuild and with each review, a suggestion of the MC and romantic interests.
- **Portraits** of the main characters, from the state (and the user's Must remember), rewritten
  when they have changed a lot.
- **The cast** from the user's first message, once per story.
- **Rewinds**: a deleted, edited, redone or continued reply that was already read rolls the state
  back to before it (locally, no request) and the replies from there are read again.
- MiniApps' *keep going* extends the same reply; it is read as one reply.

## 4. The pinned message (no size limit)
Must remember · Rules · Now (everyone's latest state, with its reply) · Open threads (active,
waiting, dormant) · What could happen next · Who knows what · Characters (portrait, lines, views)
· Groups · World · Story moments · History by chapter.

## 5. Making things happen
- **What could happen next** (automatic, every 10 replies; off · gentle · lively): ideas from the
  state — someone missing for a while who would come looking, something due, an old thread, and in
  lively mode consequences, complications, off-screen life, surprises. Ideas, never state.
- **Meanwhile** tab (on request): what everyone in the current scene would do next, and what the 3
  romantic interests longest without a proper scene are doing right now, plus one thing that could
  break in — to copy into the next message. Nothing recorded.

## 6. Panel
Story (Must remember, Rules, the state as text, last update's report) · Characters (each line:
correct, lock, remove; add; rename; merge; ⭐ MC; 💕 romantic interest) · Threads (done, cancelled,
open again, reword, lock) · Chapters · Changes (every update, review and edit, with undo) ·
Meanwhile. Import a story (.txt/.md) from a chat or from a bot's own page; Continue in a new chat.
The old Classic/Facts code stays in the file but is hidden and does not run for State stories.

## 7. Not done / later
- **Done (v4.22.0):** a simple yes/no near the top of the panel — "On GitHub: ✓ Yes" when the story as it is now (fully built) is saved there, "✗ No" when it is not (still updating, changes waiting to upload, the last sync failed, or sync is off), with the reason in a few words.
- A warning (with the request count) before re-reading many replies after an edit far back.
- Editing secrets, groups, world facts and moments by hand (they can be undone, not typed into).
- Requests-per-update in diagnostics.
- Counting chapters / reviews / ideas by amount of text instead of number of replies (matters with
  heavy use of *keep going*).

## Reference files (built in v4.24.0; grew out of the shelved "MC of a webnovel" idea below)
- Import types per file: Background, Rules, Background & rules, Reference storyline; "written by me" marks the user's own plans/AU (they come before the original).
- Background → only what is true when the story begins (historical facts, starting facts; undiscovered truths as secrets with their current knowers), all at reply 0, run prefix "ref" (kept through rebuilds and rewinds). Later developments → future events in the outline. Rules → the user's rules.
- Reference storyline → arcs and detailed events (what, where/when, who, why, needs, reveals, then), never counted as happened. Statuses: coming, in progress, happened, happened differently, deferred, won't happen; any order.
- After each chunk of replies: one check of the relevant events only (in progress, current + next arc, the user's plans, deferred or other open events the replies touch), at most 30.
- Pinned: "Ahead in the reference storyline" (finished arcs brief with counts, leftover open events, current and next arc in full, later arcs as previews) and "The user's own plans" (in full, priority). Steering: awareness only / adaptive (default) / strong. The story always wins over the reference.
- Rewind takes back marks from dropped replies; rebuild resets the checks' marks; the user's marks stay. Diagnostics: files, parts, facts, rules, outline counts, position, checks.

## Shelved idea: playing the MC of an existing webnovel (now covered by reference files)
- The user gives an outline of the novel's plot (arcs and main events in order: their own notes or a pasted wiki summary; never the novel's text) and which character they replace (the MC mark).
- After each update the keeper marks each outline event: happened ✓, changed ✎, skipped ✗, coming ○ (one small extra check per update).
- Pinned message gets a "Canon" section near Coming up: the current arc, the next 2–3 events, and what the user has changed so far. Instruction: steer towards the next canon events, adapted to what is different now; consequences follow the user's changes, not the book; far off-script, the outline becomes a loose guide.
- Canon characters can be set up from the outline; a Canon tab shows the whole outline with each event's mark (tap to mark by hand). Diagnostics: events per mark, current arc, last check.
- Open questions for the user: how closely to follow (close vs loose); whether long-ignored events are dropped or wait; whether they want help turning a long wiki page into the outline.
