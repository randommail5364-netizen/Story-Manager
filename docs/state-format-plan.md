# The "State" memory format — plan

A third memory format next to Classic and Facts, switched per story (one full rebuild; the
Facts data stays, so switching back works). Chapters, auto-manage, sync, import, Continue in a
new chat, Diagnostics and export stay as they are. **The pinned message has no size limit**: it
stays smaller only because finished or outdated things are closed, made dormant or replaced.

## 1. The state
- **Characters** (permanent IDs, names can change):
  - lasting: basics, appearance, personality & voice, values, motivations & ambitions, fears &
    insecurities, internal conflicts, communication style (how they talk, joke, show
    affection), recurring patterns (how they usually react), skills, likes / dislikes /
    boundaries, backstory;
  - now: where, doing, emotional state and its cause, current wants and plans;
  - development: how and why they changed.
  - A lasting trait from the keeper needs evidence from **two different replies** before it
    counts (one odd reaction is a moment, not a personality).
- **Relationships, directional**: each character's own view of each other (feelings, trust,
  what they think it is, what they intend), plus shared history and where things stand.
- **Groups** (optional): members and roles, dynamic, agreements, tensions, shared plans.
- **Threads**: goals, promises, appointments, mysteries. Status **active · dormant · waiting ·
  done · failed · cancelled**. Nothing closes because it was not mentioned; long-unmentioned
  threads become dormant and stay listed. Level major / minor / routine, steps, opened / closed
  reply, how it ended.
- **Secrets**: whose, what; who knows, suspects, or believes something false (since which reply, how).
- **World**: setting, rules, places, date and time.
- **Story moments**: event, who, level, and optionally emotional impact, lasting consequence,
  resolution, lingering feelings.
- **Rules**: your permanent instructions the story must respect.

## 2. Changes
The keeper answers with changes (JSON). Each has the reply it comes from, a quote where it
closes something or reveals a secret, an **information type** (event · intention · belief ·
suspicion · hypothetical) and a **certainty** (explicit · inferred · uncertain).
- Only an *explicit or inferred event* closes a thread, adds a moment or makes someone know a secret.
- "Maybe we should cancel the wedding" is a suggestion; the wedding stays open.

## 3. Rules before applying
Target IDs exist; the reply is within what was read; closes need a quote really in that reply;
merges only of the same kind and never two people's separate goals; repeated changes are ignored
(idempotent); accepted changes of one request apply together or not at all; refused ones are
listed with why.

**Your edits**: a *correction* (default) fixes the memory but later story events may change it
again; a *locked* item cannot be changed by the keeper; a *rule* is a permanent instruction.

## 4. History and rewinds
Every accepted change is kept in order; the state is the result of replaying them. A rewind
(you change reply 8, the old 9–15 are gone) replays the changes from before reply 8 —
locally, no keeper requests. An edit in the middle that keeps later replies re-reads those
replies (shown with the number of requests first).

## 5. Rebuild and writing on
- Rebuild: chapters kept or rewritten; the state built in order, chunk size from the text
  (state + chunk must fit what DeepSeek reads; the changes what it can write); progress saved
  after every chunk; a final review.
- Each final reply: one request (state + reply in; changes + a short reply summary out).
- Every 5 replies a chapter. Every 25 replies, and after big events, a review that may also
  **add what was missed**, with evidence from the original replies it is given.
- Main characters' portraits are written from the state.

## 6. Pinned message (built from the state)
Must remember · Rules · Now · Open threads (active, waiting, dormant) · Who knows what ·
Characters (main and in-scene in full) · Groups · World · Recent moments · History.

## 7. Diagnostics
Pinned message tokens, state tokens (keeper input), how full the keeper's context is, growth
per 100 replies, requests and size per update. The keeper's view of the state is built by one
function, so loading only part of the state can be added later without a redesign.

## 8. Testing
- No keeper: applying, rules, idempotency, rewinds, user edits (Phase 1).
- Scenarios: suggestion vs event, dormant promise, secret spreading / suspected / false belief,
  one-sided feelings, rewind, duplicate merge, place not a person.
- Real story: rebuild as State and compare with Facts (open threads, contradictions,
  duplicates, wrong closures, size), and compare the storyteller's replies with each.

## 9. Order
1. Phase 1: state, changes, rules, history and rewinds, user edits; tests. No keeper.
2. Phase 2: keeper prompts, rebuild, pinned message from the state.
3. Phase 3: ongoing updates, review pass, portraits, diagnostics.
4. Try it on the main story; compare with Facts.
5. Phase 4: panel views and hand-editing.
6. Decide on the default.

Later and separate, only if wanted: a story director (where things could go, time and
appointments, repetition, forgotten characters). It never writes into the memory as fact.
