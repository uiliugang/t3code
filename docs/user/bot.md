# Bot

Bot (Beta) gives an environment a single persistent coordinator session that acts as your daily entry point. Talk to it like any other conversation: it triages requests, runs quick checks in background subagents, launches isolated worktree threads for larger tasks, supervises coding threads across projects, and babysits pull requests.

## Enable and configure Bot

1. Bot is on by default. You can enable, disable, or configure it directly in **Settings → Bot** (under **Agents & chat**; on headless hosts: `"botEnabled": false` in `~/.t3/userdata/settings.json`).
2. Core settings in **Settings → Bot**:
   - **Name and pet** — Rename `Bot` (defaulting to `哈基米` in Chinese UI, or any custom name) and pick its environment pet style (**Hakimi** by default, **Dewey**, **Pixel cat**, or any synced **custom pet**). You can also set a per-environment override (**This environment on this device**) or a global **This device** override to show different pets per client and per machine without changing the environment default.
   - **Custom pets & automatic cross-machine sync** — Upload a photo or Codex `8×9` / `8×11` sprite sheet in **Settings → Bot → Create from photo** (Web, Desktop, or Mobile) to build a 5-state static transparent WebP, pixel-art SVG, or animated sprite-sheet pet locally, edit saved pets to rename them, inspect all 5 visual states, or replace individual state frames, or invoke the built-in `/t3-bot-pet-creator` skill in Bot chat to turn an attached photo or sprite sheet into a custom pet via `t3 bot-pet`. Animated sprite-sheet pets animate on companion anchors with hover wave, click jump, and v2 cursor tracking while compact toolbar and tab icons stay static. Custom pet packs automatically sync across linked peers and connected clients using content-hash deduplication (with a synced machine count badge when multiple machines are connected), while Bot panels continue aggregating status and pending decisions from all connected machines regardless of which environment's pet is currently displayed.
   - **Entry position** — Choose where Bot stays visible on web and desktop: **Composer pet** (default), **Top bar capsule** (next to the thread details controls), or **Corner pet** (bottom-right of the chat canvas). The composer pet starts at the top right. Drag it anywhere in the chat and release to dock it along the composer's top edge. Press Esc to cancel. This client remembers the position separately for each environment.
   - **Model** — Keep **Automatic** to follow a ready default model on the environment, or pin a specific provider, model, and effort level for coordination.
   - **Supervision model** — Reuse Bot's model by default, or pick a lighter, faster model for background supervision and automated remediation.
   - **Supervision scope** — Choose **Only threads I @-mention** (default; this also covers threads Bot starts) or **Supervise all active threads**.
   - **Automatically fix issues before reporting** — Enabled by default; wakes background supervision only when a supervised thread needs recovery or follow-up. Tool and command permission approvals always require your confirmation.
   - **Custom instructions** — Optional coordination instructions synced into Bot's `AGENTS.md`.
   - **Memory** — Inspect, search, add, pin, pause, consolidate, or edit scoped structured memories and `MEMORY.md` directly in **Settings → Bot**.
   - **Bot details** — Choose which sections appear in the Bot chat right-hand details panel (**Supervised threads** and **Todos & deliveries** by default; **Subagents & lineage**, **Automations**, **Agent tasks**, and **Context & machine load** are optional). Right-click the panel to toggle items or drag sections to reorder.
3. **WeChat** sits directly on the same page. Additional options (**Semantic stall inspection**, **Pre-triage newly assigned issues**, and **Subagent and side chat history**) live under **Advanced** on the same page.

## Open Bot

- **Web and desktop** — Click your Bot entry point or press **`⌘.`** (**`Ctrl+.`**) from anywhere to open the **floating Bot panel** without leaving your active thread or losing composer drafts. On the desktop app, press **`⌘⇧⌥.`** (**`Ctrl+Alt+Shift+B`**) from any application to summon Bot, or click **Pop out companion window** in the floating panel to dock an always-on-top narrow companion window to the screen edge. Press **`⌘⇧.`** (**`Ctrl+Alt+Shift+.`**), run **Open Bot** from the command palette, or open **Brief** from the floating panel to visit `/bot`. Both surfaces aggregate pending decisions, supervised threads, and updates across all connected machines while routing each approval to its owning machine:
  - **Floating panel (`⌘.`) & Companion window** — Quick inline sign-off on approvals, agent questions, paused retries, and delivery checks, plus current-thread context awareness, multi-machine Brain & routines overview, and one-line task handoff.
  - **Daily Brief (`/bot`)** — Focused editorial overview of decisions needing your call, active supervised threads and deliveries, and multi-machine autonomy boundaries and scheduled routines, with a one-click switch to the full **Chat** conversation view and its configurable right-hand details panel.
- **Mobile** — Tap the dedicated **Bot** tab (labeled with your custom name) in the bottom navigation bar. Tap **Brief** in the header (or the pending summary bar) to open the **Daily Brief** sheet for inline multi-machine sign-off, active supervised threads, per-machine autonomy switches, and quick cross-machine task handoff, or open **Supervision** to filter and act on decisions across all connected machines directly. **Memory & instructions** and **Bot settings** live in the header menu. When Bot is enabled and pushes the total tab count past five slots, **Usage** moves from the main bar into the top of **Settings** by default (and remains customizable under **Settings → Appearance & layout → Navigation tabs**).

## How work and `@` mentions are routed

- **Quick requests** — Questions, codebase lookups, and one-off checks run in background subagents without cluttering your thread list.
- **Feature work and bug fixes** — Start new top-level worktree threads in the right project. Bot replies with a link to the thread so you can follow along or take over.
- **`@`-mentioning Bot from any thread** — Type `@` followed by your Bot's custom name (or `@bot`) in any coding thread's composer. Sending that message automatically adds the thread to Bot's supervised list and wakes Bot with the thread link and your message excerpt—even when global supervision is set to **Only threads I @-mention**.
- **Per-thread pause and resume** — Pause or resume supervision for an individual thread anytime from that thread's action menu.

## Scratch session, memory, and WeChat

Bot runs as a projectless session inside `<t3-home>/scratch/bot` (`~/.t3/userdata/scratch/bot` by default) and keeps durable preferences and active context in `MEMORY.md`, separate from your code repositories.

If [WeChat](./wechat.md) is paired on the environment, Bot appears at the top of the WeChat target thread list under your custom name and serves as the default target when no other thread is selected. WeChat is opt-in per environment: turn on **Enable WeChat connection** in **Settings → Bot → WeChat** to pair, bind, and configure WeChat inline; the Bot page header no longer carries a WeChat control.
