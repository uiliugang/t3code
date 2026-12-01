# Source control

This build includes GitHub, GitLab, and Meituan Code. TanStack Source remains behind its private-beta
feature flag. Linear and MEP ONES are issue trackers, not Git hosts. Other upstream hosting
integrations are not enabled by this build.

## Manage local branches and worktrees

In **Settings → Worktrees → Creation**, **New thread worktrees: main/master only** is on by
default. **Subagent and side chat worktrees: main/master only** is off by default, so a delegated
task or a side chat continued in an isolated worktree can start from a feature branch. Neither
setting affects checking out an existing branch or opening a side chat in its parent's worktree.

In **Settings → Worktrees → Cleanup**, **Automatically delete merged branches and worktrees**
controls both merged-branch and merged-worktree cleanup and is off by default. Enable it to remove
local resources after their commits reach `main` or `master`. It also removes worktrees whose pull
request is merged and whose commits are included in the default branch. Squash and rebase merges require a
merged pull request matching the local branch's current commit. T3 Code keeps project checkouts,
locked worktrees, uncommitted changes, and active work, and never deletes remote branches. Settings
can apply to an environment or an individual project. Removed managed worktrees can be recreated
when you continue their thread. A worktree branch with no commits of its own is not treated as
merged while an unarchived thread uses it; once that thread is archived or deleted, cleanup may
remove the branch even if its checkout is already gone, pruning the stale worktree registration
first. Branches with their own unmerged commits are never removed automatically.

After a pull request into `main` or `master` merges, T3 Code fetches its repository and fast-forwards
the matching existing local base branch, including when it is checked out in another worktree.
This also runs with automatic cleanup disabled. Local commits, uncommitted files, locked worktrees,
active work, and branches tracking a different repository or branch are kept as they are.

## Link issues to a branch

Push the branch, then use **Linked issues** in the repository details to add a GitHub Issue
or MEP ONES link. A branch can link one issue; unlink it before choosing another.
Descriptions stay collapsed until opened.
On mobile, open the repository overview. Unlinking keeps the issue and its status unchanged.

GitHub associations are saved in T3 Code for that environment's repository and branch;
they do not close issues when a pull request merges. Meituan Code associations are written
to MEP and can satisfy the repository's ONES requirement for pull requests. Install and
authenticate `ones2` on the server to read MEP descriptions or change these associations.

In **Settings → Appearance → Thread details**, choose whether linked issues appear,
whether they use a separate card, and whether descriptions start expanded. Mobile has
the same preferences under **Settings → Appearance → Linked issues**.

## Manage requirements

Open **Requirements board** to browse MEP ONES work items, GitHub Issues, and local tasks
together. Filter by source or project, filter external issues by assignee, and open details. **Settings → Issue management** automatically uses the
project's GitHub repository and discovers MEP spaces from the ten most recent Meituan Code pull
requests and their linked branches. Filter projects and environments, then select projects to
detect again, set a manual override, or restore automatic associations. Enter multiple MEP space
IDs separated by commas; choose the destination space when creating a work item. Discovery results,
including an empty result, are saved on the owning environment and reused after restarting.
Select projects and choose **Detect again** to update them; reopening settings or refreshing the
board's issues does not repeat discovery. Manual overrides take precedence over discovery;
**Restore automatic** returns to the cached associations. MEP uses the account configured for `ones2` on the selected server.

Create issues from the board and change their status in details. MEP creation fields depend on
the selected subtype. GitHub supports closing as completed or not planned and reopening. Branch
links follow the rules above. If a creation result is uncertain, check the original platform
before submitting again to avoid a duplicate.

Send a requirement link in a conversation to associate that work with the requirement. The agent
records the necessary pull requests and changed services, and confirms the delivery scope when
it is complete. Uncertain scope needs your confirmation. The board shows linked conversations,
pull requests, and release progress after the agent finishes its turn. You can unlink an incorrect
association without changing the original issue.

Without a requirement link, use **Create issue** in the conversation's linked-issues area. The
agent prepares the issue from the conversation and associates it automatically. The project
uses GitHub Issues for a GitHub repository or MEP ONES for a Meituan Code repository. When there are several repositories or spaces on that platform, choose the destination. Without a recognized repository, the first saved platform is used; clear its manual binding before choosing a different one. Missing
required fields may need your input. Creating an issue starts an agent and can incur provider costs.

GitHub Issues close automatically after the confirmed scope's necessary pull requests all merge.
For MEP ONES, merging the necessary pull requests starts an agent to find or create MCM plan
drafts. This does not submit, approve, or execute a release. ONES completes after successful MCM
releases cover every changed service and deployment target for this delivery. MCM requires its
CLI, skill, and authentication on the owning environment. A workflow with an ambiguous completion
state needs your confirmation.

Delivery exceptions and synchronization failures remain visible for review. A rollback does not
automatically reopen an issue; confirm reopening in its delivery details. Use **Refresh delivery**
to retry synchronization. Older environments retain issue browsing without automatic tracking.
Use **New → Local work item** for [work without an external issue](task-board.md).

## Review turn changes

A turn's changed files and diff show only the turn's own work. When a turn pulls, merges, or
rebases, the files Git brought in are left out. A file stays in the list when the turn edited it,
committed it, or fixed a conflict in it. Use the branch comparison to review everything that changed
against your base branch. Restore still returns the complete saved workspace.

In a [project with several repositories](multi-repo-projects.md),
the Diff pane shows every repository the turn changed. Use the repository picker next to the source picker to narrow the diff to one of
them. Paths in the diff start at the thread's folder, so the same file name in two repositories
stays apart. This works when the project folder itself is not a Git repository; the branch
comparison and uncommitted changes read one repository at a time, chosen from the same picker.

The thread details panel lists each repository the thread has changed, most recent first, with its
branch and uncommitted changes. Expand one to commit, push, or open a pull request in that
repository; a pull request opened there, or already open for its branch when a turn ends, is linked
to the thread. **Other repositories...** adds any other repository of the project to the list until you
reload. In a worktree thread of a project with several repositories it adds a worktree of that
repository to the thread instead; see [Worktree threads](multi-repo-projects.md#worktree-threads). A
worktree thread of a single repository does not offer it.

On web and desktop, open the Diff pane source picker and choose **Commits** to review one local
commit at a time. The list shows the newest 100 commits in the branch comparison. A merge commit
shows its changes against its first parent.

A commit link from a supported code host opens in the Diff pane when the thread's repository has
that commit locally, on any branch. Otherwise a pull request commit link opens the pull request. Other
commit links follow your **Open links in** setting; on web, when that opens a new tab, T3 Code first
shows an **Open link** button. Command/Ctrl+Click always opens the link in your browser. Commit links follow the **Open pull requests in T3 Code**
setting in **Settings → Diffs**.

## Connect an account

Install Git and configure authentication on the machine running your T3 Code server. For a remote
environment, do this on the remote machine. After signing in, open **Settings → Source control & issues**
and choose **Rescan**.

### GitHub

T3 Code talks to GitHub's API directly and only needs a token. Any of these works, in this
order of precedence:

1. A token saved in **Settings → Source control & issues → GitHub**. It is kept in the server's secret
   store, and works without the GitHub CLI.
2. `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` with `GH_HOST` for GitHub Enterprise Server) in the
   server's environment.
3. [GitHub CLI](https://cli.github.com/) 2.81.0 or newer, signed in with `gh auth login`.

If `gh` is signed in to several accounts or hosts, expand **GitHub** in the same place to pick
the account each host uses or turn a host off. A saved token or `GH_TOKEN` takes precedence
over that choice; a host turned off stays off either way.

For GitHub Enterprise, sign in with `gh auth login --hostname YOUR_HOST`. T3 Code treats a
custom server name as GitHub once it has a credential for that host.

### Meituan Code

To send a PR link to reviewers, configure your application's Client ID and Client Secret under
**Settings → Meituan integration → DaXiang** on the environment that owns the PR. Enable Meituan integration first. The application
needs permission to look up employees and send DaXiang robot messages. Select current reviewers
in the PR summary, then choose **Send PR link**. Messages come from the application robot.
If delivery is reported as unknown, check DaXiang before sending again to avoid duplicates.

Install code-cli 0.1.27 or newer on your T3 Code server. In **Settings → Meituan integration → Source control**, choose **Sign in**. On a server or sandbox with MOA token exchange, expand the MOA settings and save the application's client ID and secret. Leave the client ID empty to use OIDC; T3 renews the saved login when commands run without opening a browser. If interactive sign-in is needed, the login button opens browser SSO on the server computer. With MOA configured, it tries MOA first and falls back to browser SSO. The saved MIS ID is only for DaXiang approval reminders, not authentication.

### GitLab

Install [GitLab CLI](https://gitlab.com/gitlab-org/cli), then sign in:

```bash
glab auth login
```

GitLab.com's `altssh.gitlab.com` SSH remote still opens merge requests on `gitlab.com`. A self-hosted
GitLab HTTP or HTTPS remote keeps its web port in merge request links.

### Meituan Code

Install Node.js 20 or newer and `code-cli` 0.1.27 or newer on the machine running T3 Code,
with access to the Meituan network:

```bash
npm install -g @ee/code-cli@latest --registry=http://r.npm.sankuai.com
code-cli auth login
code-cli auth status
```

Open **Settings → Source control** and rescan. T3 Code reuses the CLI's login for
`git.sankuai.com`; it does not require a separate token. An offline cached login shows as
unverified. Git clone and push still require your SSH key or Git credentials. SSH is the default transport.

Choose **Meituan Code** when cloning or publishing and enter `project/repository`.
Existing Meituan Git remotes and pull request links from `dev.sankuai.com` are recognized
automatically. When a repository requires an ONES work item, associate it with the source
branch before creating a PR. Existing source-to-target PRs are reused. New PRs do not request
reviews automatically. After creation, request reviews by selecting repository defaults or
entering MIS IDs separated by commas.

You can read PRs and diffs, post comments, approve or request changes, mark drafts ready,
close, reopen, and merge. Authors cannot approve or request changes on their own PRs.
Human review assignments can be resolved and reopened. Creating inline comments,
replying to review threads, reactions, editing PR text, and removing reviewers are not available
in this integration; use the Meituan Code website for those operations.

The CLI exposes review assignments rather than complete discussion and commit history, so
activity can be incomplete. It provides creation time but no last-update time, and listings
can read at most 1,000 PRs. Empty check results do not prove that CI passed; check the
Meituan Code website if the CLI cannot retrieve checks. Partial check failures stay pending in T3 Code.

### TanStack Source

TanStack Source is in private beta, so the server shows it only when its environment turns the flag
on: `export T3CODE_FEATURE_FLAGS=tanstack_source` in your shell profile, then restart T3 Code. Separate
several flags with commas. A value already set in the server's own environment, such as a service
definition, is used instead of the profile. Install its CLI and sign in:

```sh
curl -fsSL https://source.tanstack.com/install | sh
src auth login --web
```

Alternatively, open **Settings → Source control & issues**, expand **TanStack Source**, and enter a token
from `https://source.tanstack.com/settings/tokens`. A saved token is used before `SRC_TOKEN`, which is
used before the `src` login. With several `src` logins, pick the account there too.

Pull requests show the runs of TanStack Source CI with their logs, and update live while open. An
agent can open a private pull request on a public repository when you ask for one: its branch goes
to the repository's private companion and never to the repository itself. Issues
can be listed, filed, edited, commented on and closed. Reactions and picking reviewers or assignees
from a list are not available yet.

## Start, clone, or publish a project

To start from nothing, choose **New project** in the command palette (`Cmd/Ctrl+K`), or
**New project** under **Add Project** on any client, and type a name. T3 Code makes a Git
repository in `~/.t3/projects` (the `projects` folder of your T3 data directory) with a README,
an icon, and a first commit, then opens a new thread in it. Until the project has a thread, new
threads work in its folder, even when your default is a new worktree. The folder is named after the project,
like `pinball-stats` for "Pinball Stats". Turn on **Create private repository on GitHub** to also
publish it. If Git has no name or email on that machine, the project is created without the
first commit.

Use **Add Project** in the command palette (`Cmd/Ctrl+K`) to clone a repository. Choose a hosting
provider or paste a Git URL, then choose where to save it. Only GitHub is listed at first. To list
another provider here and in **Publish Repository**, turn on its switch under
**Settings → Source control & issues**. A branch or file page copied from GitHub or
GitLab also works: T3 Code clones that repository's default branch.
On other hosts, paste the repository's clone URL. The project opens right away while the
clone runs in the background: you can write your first prompt, and sending waits until the files
are in place. A toast tracks progress and lets you cancel; if the clone fails, retry it from the
toast or from the banner above the composer. When the host refuses the machine's SSH key, T3 Code
clones over HTTPS with Git's credentials for that host instead, and the project's remote uses the
HTTPS URL.

To lay clones out like [ghq](https://github.com/x-motemen/ghq), turn on **Clone into host folders**
under **Settings → Threads** (or **Source control** on mobile). Clones then default to
`<host>/<owner>/<repo>` under **Add project starts in**, so set that to `~/ghq` to share ghq's
folders. You can still change the destination before cloning.

For a local Git repository without a remote, **Publish Repository** creates a hosted repository,
adds it as `origin`, and pushes your commits. If there are no commits yet, it creates the remote;
make your first commit before pushing.

## Create a pull request

Use a thread's Git actions to commit, push, and create a pull request. T3 Code can generate commit
messages, review titles, and descriptions from your changes. Descriptions also draw on the work in
the thread, including the checks it ran.

An existing fork PR can appear beside the branch even if you pushed without setting an upstream.
If its badge is missing because several remotes hold that branch, set the branch's upstream to
the intended remote with `git branch --set-upstream-to=<remote>/<branch>`.

Choose how commit messages and pull request titles and descriptions are written in
**Settings → Source control & issues → Commits & pull requests**. **Repository conventions** uses the
project's instructions and recent commit subjects. **Custom instructions** applies your own
instructions to commits and pull requests.

## Review and merge

Open **Pull requests** to review changes and comments, request reviewers, check out a branch,
or merge. You can edit review titles and descriptions and your own comments where the host allows it.
Where you can edit a description, you can also tick its checkboxes from the Summary tab
(the Overview tab on mobile).
GitLab calls these merge requests.

A merge or review applies to the commits you opened the pull request on. When someone pushes
meanwhile, the web and desktop apps offer **Load new commits**; until you do, a merge or review is refused and your
review draft is kept. Merging from a thread's pull request row, or from the list, lands the head that
row had when you confirmed.

Save a filter setup with **Views → Save current view** on the Pull Requests page. For example, choose
**Reviewing** (**Your review** on mobile) and save it as "PRs Requesting My Review". Choose a saved view to restore its search,
filters, sort order, and server/project scope. After changing filters, use **Update saved view** to
keep the changes, or save another view. You can also rename or delete views from the same menu.
Saved views stay in the browser or app where you created them and do not sync across devices.

A link to part of a pull request opens that part: a comment or review is marked in the activity, a
changed-line link opens the file at those lines, a checks link opens the checks, and a commit link
opens that commit's changes. On web and desktop, hovering a comment or commit link previews it.

On mobile, **Pull requests** lists reviews across your connected environments. Open a review
to read its description, activity, commits, and changed files. Line comments stay as drafts
until you submit the review. **Work on PR** opens a chat with the review attached; sending
the first message prepares a worktree from the review's branch.

Previously loaded lists, review details, guides, and diff pages remain readable on mobile
without a connection, including after restarting the app. Saved content refreshes when the
environment reconnects; submitting changes requires a connection.

Enable **Remove agent credits when merging** in Settings → Source control & issues to remove recognized
agent co-author and generated-by lines from GitHub merge and squash commit messages. Human
co-authors stay credited. The setting is off by default and projects can override it. It also
applies to auto-merge, but not merge queues or native stack merges. Original commits keep their
messages, so merge and rebase can still retain agent credits in those commits.

On web and desktop, hold **Shift** in the GitHub pull request list for quick actions.
To close several, press **Close**, drag across the rows in the same group, and release.
Press **Escape** before releasing to cancel. Failed closes stay in the list so you can retry them.

GitHub and GitLab support auto-merge while checks are outstanding. GitHub also
supports approving waiting fork workflows and opening a revert pull request for a merged change.

Pull request sharing is off by default. In Settings → Environments → Pull request sharing (Pull
request routing under Environments on mobile), choose **Read PRs** or **Read and act** for each
environment you trust to share its source control access.
Enable both the original environment and the environment answering its requests on this client.
**Read and act** can use broader permissions than the original environment's credential;
only enable it for environments you control and trust. Changing a saved endpoint or removing an
environment clears its permission.

Review details, linked PR status, and permitted review actions can then use another connected
environment signed in to the same account on the same host. Each needs a project on that host.
A connected local environment is preferred for actions and can answer slow or failed reads.
Browsers and mobile clients need a paired environment to use its GitHub credentials.
Credentials stay on their machines. Previously verified credentials remain usable for routing
for ten minutes during a GitHub outage; new credentials must be verified first. An action with
an uncertain result is never automatically retried elsewhere. Listings, diffs, and checkout or
PR creation from Git actions continue to use the project's environment.

### Review guides

Review guides are in beta. Turn on **Review guides** in Settings → Source control & issues to add the
**Guide** tab to pull requests on that server. On mobile, move between stops with **Next**
and the back button; a stale guide offers a rewrite and hides excerpts that no longer match
the current change.

The **Guide** tab gives you a tour of a pull request without reading it line by line: stops
through the change in reading order. Each stop points at the lines worth reading, and a stop marked
**Look closely** has a call only a maintainer can make. Mechanical changes such as renames and
snapshots are grouped at the end, and every changed file appears somewhere on the tour.
Conversations already resolved in review are left out. For a pull request in a stack, the guide
covers that layer only, and may point out what a lower layer introduced or what a higher one uses.

Choose **Write guide** to have the review guide model from Settings → Source control & issues read the
change in a temporary checkout; without one set, the source control writer model is used. Nothing
in the checkout is changed, and a large pull request takes a few minutes; you can go elsewhere in
the app. On web, you are told when the guide is ready; on mobile, return to the guide to check
its progress. Claude and Codex can write guides. Claude writes them with your user settings, but
tool approvals in those settings do not apply: it reads files and runs `git diff`, `git log` and
`git show`, nothing else. The guide is
kept for everyone using this server. To write it again, for example after a push or after changing
the model or instructions, choose **Rewrite guide** from the pull request's **⋯** menu.

On web, while reading a stop, select lines in an excerpt to add a comment to your review or ask an agent
about them; comments wait with the ones from the **Code** tab until you send the review. Choose a
suggested question, or **Ask about this stop**, to open a thread that already knows which stop you
are on. **Finish review** on the last stop opens the review with everything you collected.

Agents can write guides too: ask one to prepare guides for a set of pull requests, and it starts
them for you. Each is read through the project whose checkout has that repository.

To shape guides to your taste, write **Review guide instructions** in Settings → Source control & issues,
such as what to show first or what to skip; projects can override them. They change emphasis and
ordering, not the guide's layout or which files it covers.

### Mark files as viewed

Tick a file off in the **Code** tab once you have read it and it collapses; the toolbar keeps a
running count. A tick belongs to the pull request rather than to a commit, so scoping the tab to a
single commit keeps them. A file pushed to after you cleared it comes back marked **Changed**.

On GitHub these are GitHub's own viewed marks, so a review carries between T3 Code and github.com
in either direction. GitLab exposes no record
T3 Code can read, so the server you are connected to keeps them instead: they follow you across the
apps connected to that server, but the host's own site will not show them, and the count reads **viewed in T3 Code**.

On mobile, open a changed file and mark it viewed from its header. Viewed files collapse,
and their marks follow the same rules as on web and desktop.

## Troubleshooting

- **Not authenticated:** run the provider's login command on the server, then rescan.
- **GitHub sign-in cannot be verified:** update GitHub CLI to at least 2.81.0, or save a token in Settings → Source control & issues.
- **Push fails despite a connected account:** check the Git remote's credentials. SSH and HTTPS
  remotes can require separate setup from the hosting provider's API access.
- **Fork PR badge missing:** check whether the branch has an upstream. Set one only if it is the
  intended tracking branch: `git branch --set-upstream-to=<remote>/<branch>`.
- **A review cannot load:** open it on the host website while resolving connectivity, permissions,
  or rate limits.

## Linked pull requests

A thread can hold several pull requests, including reviews from another repository on the same host.
Use **Link pull request** in the command palette or **Linked items** panel, or right-click a
pull request link in the conversation. Creating a pull request from Git actions links it automatically,
and so does an agent creating one with `gh pr create` or `glab mr create`. Agents can link other
pull requests with the `link_pull_request` tool.

Agents can also read, open, update, reply on, and merge pull requests in the thread's repository
through T3 Code's own tools, which use the same sign-in as the Pull requests page. An agent merges
only the commit it last read: if someone pushed since, the merge is refused. On github.com an
agent can also land a GitHub stack in one merge, like **Merge stack** below.

Use **Link pull request to thread** in the command palette to keep a pull request with the thread. From a review
on the Pull requests page, **Link to thread** lets you search for an active thread. The review header
also lists the threads that link to it, including archived threads, so you can return to their context.

Thread badges show a stack's layer count or the current review number with a count of additional
links. Clicking a badge with more than one review opens the **Linked items** panel. On mobile, the Git overview lists linked reviews and their stacks; tap a review to open it.
Linking and unlinking are available in the web and desktop clients.

The **Linked items** panel lists every review and groups stacks. Unlink a review from its
row menu. An unlinked stack layer stays out of later syncs. Open linked reviews refresh on the server;
closed reviews refresh periodically so reopening one on the host is detected. Merged reviews refresh
when requested. Settling a thread refreshes its open and closed reviews once; after that they stop refreshing until you unsettle it. With **Auto-settle merged threads** enabled, a thread can settle after every linked
review is terminal. An open or unsynced link keeps it active.

Ask the agent to watch, monitor, or babysit a pull request and it calls `watch_pull_request`. While
the thread is active, the server checks the pull request every two minutes and wakes the agent when a
check fails or waits for a maintainer's approval, the required checks pass, the other checks finish after a failure, someone else comments or reviews, or the branch starts to
conflict. On github.com it also wakes the agent, with GitHub's reason, when the merge queue drops
the pull request without merging it. Threads in a project that watch the same pull request share one check. On GitHub, a check
first asks whether anything changed and reads the pull request only when it did, which keeps
watching inside GitHub's rate limit. Comments from your own account do not wake it. When the pull
request merges or closes, watching ends, and the agent is woken once unless it merged or closed the
pull request itself with the host's CLI. A reopened pull request needs a new watch. Watching also ends after 10 wakes in a row that bring only comments, after 8
failed reads in a row, or when you press Stop on the thread. A rate limit only pauses watching.
Settling or archiving a thread also ends all its watches. Unsettle the thread before starting a new
watch. Watching a pull request again does not repeat check or conflict news its last
watch already reported; unlinking the pull request clears that. Subagents cannot watch pull requests; the thread that delegated to them does. To start or stop
it yourself, use the row menu in the **Linked items** panel. In the thread details card, a
watched pull request shows an eye; click it to stop watching.

A watched thread counts as working while the pull request still has checks running, so it stays in
the **Working** section, including after the agent pushes a fix. Once every check has finished,
including review bots that report as checks, the thread returns to your inbox: what happens next is
up to a person. That includes a workflow waiting for a maintainer to approve it, which runs only
once someone does. If you ask the agent to act on the pull request itself, such as merging it once
a teammate approves, the thread stays in **Working** until the pull request merges or closes. The
watch stays on and still wakes the agent on new comments, failed checks or conflicts, and a watched
thread never auto-settles.

Cross-repository links use a project on the same host.

## Issues

Open **Requirements board** for GitHub and GitLab issues, bound Linear teams, MEP ONES spaces,
and local work items. Save a view to reuse its filters. Opening an issue does not make it a
delivery target.

The Issues page lists project issues by tracker account. Open it from the sidebar's utility row or with
**Open issues** in the command palette. Filter by open or closed, by your involvement
(assigned, opened by you, mentioning you), and by tracker. Under **Projects**, uncheck the
projects you do not want to see; the list remembers them, and a project you add later shows.
The search box asks the tracker itself where it can search. Press **Load more** at the end of a group to read further back.
The **Views** menu saves and restores a search, filter, and sort setup, as it does for pull
requests.

To list Linear issues beside a project's, connect Linear with an API key under
Settings → Issue management → Issue trackers, then pick one or more teams for that project there. Pick
another team at any time to add it; uncheck every team to unbind the project. Each team's
issues appear in the Linear group of the issue list, sorted with the rest by last update, and
each can be loaded further on its own. Agents file new issues in the first team picked unless you name another bound team. To
connect another Linear workspace or user, add another account in the same place; each project
reads its teams through the account you picked them under. An exact Linear issue URL from a
connected workspace can be opened read-only without a binding. Changes still require the project
to own that issue scope.

With Meituan requirements enabled, expand MEP ONES in Issue management to see the environment’s ONES account and maintain its `ones2` and optional `mcm` tools. Under Project issue sources, edit a project’s MEP space IDs or restore automatic discovery. Use the ONES form to create a work item with its space's required fields. When two spaces share an issue number, use its full URL to identify the work item.

Select an issue to open it beside the list: description, comments, state changes, linked pull
requests, labels, assignees, and reactions. Linked pull requests open in the same panel. You can
comment, edit the title and description, change labels and assignees, react, and move it to
another state when the tracker and your account allow it. Where a GitHub repository has issue
statuses (Backlog, Todo, In progress, and so on), those are the states you move between, as a
Linear team's workflow states are; elsewhere you close or reopen, with a close reason where the
tracker records one. An issue read through a project that does not own its repository is shown read-only.

An issue can be kept with a thread the way a pull request can: open it beside the thread (issue
links in the conversation open there) and use **Link to this thread** in its header; **Unlink**
undoes it. Click the issue badge in the thread sidebar to see its issues and pull requests in
**Linked items**. Select an issue there to open it beside the thread. Agents link the issues they
work on with the `link_issue` tool.

Writing to a tracker over a remote connection requires the `source-control:write` scope.

## GitHub stacks

The Pull requests page shows each PR's position in its GitHub stack. Open the stack badge in a
review to navigate its layers. **Merge stack** submits the selected pull request and every unmerged
layer below it to GitHub together, respecting branch rules and merge queues. The confirmation shows
the scope and merge strategy. GitHub rebases the remaining stack after merging.

**Rebase stack** updates remote branches from bottom to top without changing your local checkout.
It can rewrite history and restart checks. If a layer fails, earlier updates remain; resolve that
layer before retrying. GitHub may require manual conflict resolution after a lower layer is amended,
even when its changes look independent. Stack actions require an environment that supports them.
