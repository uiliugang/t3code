# First Mate

First Mate (Beta) gives an environment a single always-on coordinator thread that acts as your daily entry point. Talk to it like any other thread: it triages requests, runs quick checks in background subagents, launches isolated worktree threads for larger tasks, supervises active threads across projects, and babysits pull requests.

## Enable First Mate

Turn on **Settings → Labs → First Mate**, under the **Beta** section, on the environment that should do the coordinating. On mobile, the same switch lives under **Settings → Maintenance → First Mate (Beta)**. Two options appear once it is on, both enabled by default: **Supervise all active threads** and **Automatically fix issues before reporting**. On headless hosts, set `"firstMateEnabled": true` in `~/.t3/userdata/settings.json`.

Then open First Mate from the top of the sidebar, from the command palette (**Open First Mate**), or from the pinned **First Mate** banner at the top of the **Threads** list on mobile. Each environment has one First Mate, and it stays in place while your other threads come and go.

## How work is routed

- **Quick requests**—questions, codebase lookups, and one-off checks—run in background subagents without cluttering your thread list.
- **Feature work and bug fixes** start new top-level worktree threads in the right project. First Mate replies with a link to the thread, so you can open it beside First Mate and follow along or take over.

First Mate chooses the project and worktree for you; redirect it in the conversation if it picks the wrong one.

## Supervision and automatic fixes

By default, First Mate watches the active top-level threads on the environment and the pull requests they open (**Supervise all active threads**).

- Pause or resume supervision for one thread from that thread's action menu: **Pause First Mate supervision** and **Resume First Mate supervision**.
- Turn global supervision off in **Settings → Labs** so First Mate only watches threads it starts, or threads you ask it to watch.
- **Automatically fix issues before reporting** (on by default) makes First Mate wake the coding thread to fix failing CI checks, merge conflicts, or clear review feedback first. It reports back when checks pass or when it needs you.
- With **Supervise all active threads** on, First Mate also looks beyond the threads in your list. It discovers your open authored pull requests across projects and watches them even when they weren't opened from an active thread, and it checks in on threads that have stalled for a long time instead of waiting for your input.
- Tool and command permission approvals are never granted for you. When an agent needs approval, First Mate notifies you with a link so you can approve it yourself.

## Memory and WeChat

First Mate keeps durable preferences and project notes in `MEMORY.md` inside `<t3-home>/first-mate` (`~/.t3/userdata/first-mate` by default). This is separate from your code repositories, so what it remembers survives across threads and worktrees.

If [WeChat](./wechat.md) is paired on an environment with First Mate enabled, incoming WeChat tasks are sent to First Mate by default when no specific thread is selected. Select a thread in T3 Code to route them there instead.
