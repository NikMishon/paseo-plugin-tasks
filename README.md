# Tasks for Paseo

**A local task tracker in Paseo: kanban board and grouped list, subtasks, comments, attachments, and one-click delegation to a coding agent that reports back to the same task.**

![Kanban board with a quick-create input per column and each card's agent status line](assets/screenshot-board.png)

![Grouped list view with agent status lines under task titles](assets/screenshot-list.png)

![Task detail with status and priority menus, delegation presets, sub-tasks, and worker threads](assets/screenshot-detail.png)

Ported from the `tasks` plugin in the [BB](https://github.com/get-bb/bb) monorepo (MIT) to Paseo's native screens, panels, composer pills, timeline renderers, and daemon RPC architecture.

## Install

```bash
paseo plugin add git:anh-chu/paseo-plugin-tasks
```

Or from npm:

```bash
paseo plugin add npm:paseo-plugin-tasks
```

Requires Paseo 0.11.2 or later, and Node 24 or later on the daemon host (the store uses the built-in `node:sqlite` module).

## Quick start

1. Open **Tasks** in the sidebar, or run `/tasks` in a workspace composer.
2. Pick **Seed Sample Projects & Tasks** from the command center, or create a project under **Projects & Labels** and add a task.
3. Open a task and dispatch it with a preset under **Delegate to Agent**.
4. The agent works in place or in a new worktree, comments on the task as it goes, and sets the status when it is done.

## Delegation

A preset bundles a provider and model, a thinking level, an optional fast service tier, a permission mode, the environment, and an optional check-in:

| Field | Values |
| --- | --- |
| Environment | `project-default` (run in the linked Paseo project) or `new-worktree` (branch a fresh git worktree from the project) |
| Permission mode | `accept-edits`, `auto`, or `full` |
| Service tier | normal or fast, when the provider supports it |
| Check-in | off, or a cron schedule (every hour, weekdays at 9:00, every day at 9:00, or any five-field cron from the CLI) |

A preset can list **fallback presets** (Manage → Presets → "Out of quota →", or `paseo-tasks preset update "<name>" --fallback "A, B"`). When a new agent is dispatched, Tasks reads Paseo's per-account provider usage and takes the first preset in the chain whose provider still has quota: a provider counts as out only when every signed-in account has a full 5-hour, weekly, or model window. Paseo reports only the account the CLI is signed in to, so when ZeroSub is installed its account list and usage cache (`$PASEO_HOME/zerosub`) stand in for the providers it manages, skipping disabled and signed-out accounts. A provider whose quota comes from a plugin usage source under another name (the glm-usage plugin reports a Z.AI provider as `glm`) names it in the preset's quota source (`--quota-source glm`). A provider without a usage source counts as having room, and when the whole chain is out the original preset runs. The dispatch comment names the presets that were passed over.

A preset with a check-in gives each agent it starts a Paseo heartbeat on that schedule, in the daemon host's time zone, asking it to follow the Check-ins section of its instructions. The heartbeat is removed when the task is done or canceled, or the session is detached, closed, or archived.

Dispatching builds a seed prompt containing the task, its description, sub-tasks, attachments, recent comments, the preset's own instructions, and anything you type in the dispatch box. The new agent session is attached to the task automatically.

**Send to** in the dispatch box lists the live sessions already attached to the task. Pick one to give it the preset's instructions as its next message instead of starting a new agent; it keeps its own context. From the CLI: `paseo-tasks delegate ABC-12 --preset "<name>" --session <agent id>`.

A project can start work on its own: under **Manage → Projects**, **Start tasks moved to Todo with** picks a preset. Moving a task into Todo, or accepting an idea into Todo, then delegates it with that preset, unless an agent already works on it. From the CLI: `paseo-tasks project update ABC --auto-start "<preset>"` (`off` turns it off).

Three presets ship with the plugin on first use: Codex with high thinking in a new worktree, Claude Sonnet in the default environment, and OpenCode with Gemini at high thinking. Edit them under **Agent Presets**.

## Worker report-back

Agents receive two ways to talk back to the tracker.

### `paseo-tasks` CLI

The plugin puts a `paseo-tasks` command on each agent's `PATH`, with `bb-tasks` and `bb` as aliases. Add `--json` to any command for machine-readable output.

```
status                                Show the installed Tasks plugin name and version
project create|list|show|update       Manage projects, prefixes, Paseo project links, and stages (--stages "A,B,C", "" turns off)
folder create|list|update|delete      Group projects into folders
create                                Create a task (--project, --title, --description, --priority, --due, --label, --parent, --attach)
context                               Show this folder's project, this session's tasks, and open tasks to pick from
propose [key-or-id]                   Suggest a task for the user to approve (--title, --description); with a key, a follow-up found on that task
list                                  List and filter tasks (--project, --status, --priority, --label, --active, --needs-you, --search, --sort, --limit, --cursor)
show <key-or-id>                      Show the task, sub-tasks, comments, attachments, and attached agents
update <key-or-id>                    Change status, priority, title, description, due date, parent, labels, or stage (--label replaces labels; --add-label/--remove-label adjust them; --stage <name>, none clears)
move <key-or-id>                      Move a task and its sub-tasks to another project
comment <key-or-id>                   Add a Markdown comment (--body or --body-file, optional --notify)
attachment add|get|list|remove        Manage task and comment attachments
preset list|show|create|update|delete Manage reusable agent execution presets (--check-in "<cron>", off clears; --fallback "A, B" presets used when the provider is out of quota, off clears; --quota-source <usage source> when it differs from the provider ID)
delegate <key>                        Start and attach a new agent from a preset
attach <key-or-id>                    Attach an agent session (--thread or $PASEO_AGENT_ID)
detach <key-or-id>                    Detach an agent session
threads <key>                         List agent sessions attached to a task
label create|list|delete              Manage project-scoped labels
seed-demo --yes                       Create sample folders, projects, labels, tasks, and comments
```

### `tasks` MCP server

The same operations are exposed as MCP tools: `tasks_projects`, `tasks_context`, `tasks_list`, `tasks_show`, `tasks_create`, `tasks_propose_idea`, `tasks_update`, `tasks_comment`, `tasks_delegate`, `tasks_attach`, and `tasks_detach`.

With the **Require evidence before agents move a task to In review or Done** setting on (off by default), CLI and MCP status changes to `in_review` or `done` require a task comment for the current work cycle, and agents are told to write one:

```md
**Evidence for `ABC-12`** — PASS WITH GAPS

**What ran**
Describe checks and results, or explain why none ran.

**What was not covered**
Describe gaps or blockers, or say none.
```

Choose one verdict: `PASS`, `PASS WITH GAPS`, `FAILED CHECK`, `NOTHING CHECKABLE`, or `BLOCKED`. Any verdict can enter review; `done` requires `PASS`, `PASS WITH GAPS`, or `NOTHING CHECKABLE`. Dispatching an agent or returning the card to an active state requires a new comment. This checks the comment's format; it does not verify its claims. The app's board and task controls remain available for manual changes. Setting `PASEO_TASKS_REQUIRE_EVIDENCE=0` in the daemon environment also turns the check off.

### Tracking without reminders

New sessions keep the board current on their own. At the start of real work (not quick questions) the agent runs `paseo-tasks context`, which shows the project linked to its folder, the tasks the session is attached to, and open tasks it could pick. If one matches, the agent attaches itself and sets it in progress. If none does, it suggests a task with `paseo-tasks propose --title "..."` and keeps working; the suggestion waits as an idea for you to approve, with the session already attached. Along the way it comments at milestones, and at the end it comments the result and moves the task to In review.

A folder that is not linked to any project sends its suggestions to a built-in **Unsorted** project. Approving one asks which project it belongs to and offers to send future work from that folder to the same project, which links the folder to it.

This applies to sessions created after the plugin is installed; existing sessions keep the instructions they started with.

### Ideas

When an agent finds follow-up work (a bug, a limitation, a next step), it proposes an idea with `paseo-tasks propose ABC-12 --title "..."` or `tasks_propose_idea`, rather than creating a task. The idea waits under **Needs you** and stays off the board. Open it and choose **Accept idea** to move it to the backlog, or **Dismiss** to cancel it. The task the agent was working on gets a comment that names the idea.

### Waiting on you, Stopped and On Hold

When an attached agent asks a question or a permission, the task view shows it at the top under **Waiting on you**: pick an option, add a comment, and Send, or Allow and Deny. The answer goes to the agent, and the task leaves Needs you.

A task In Progress whose agents, and the agents they started, have shown no activity for 10 minutes gets one message asking its agent to report or continue. If it stays quiet for another 10 minutes, it moves to Needs you as **Stopped**, with the agent's last message, a reply box, and **Put on hold**.

**On Hold** is a status for work that waits on someone else. On Hold tasks never show as Stopped.

### Paseo Playbooks

If the [Playbooks](https://paseo.sh/plugins/lerenn/playbooks) plugin is installed, a task whose attached agent manages a run, or whose key is one of a run's inputs, shows the run's current step and progress on its card, and a **View progress** link to the run's graph in the task view. Tasks reads Playbooks' run files and never changes them; without Playbooks, nothing changes.

### Task cards in replies

An agent that writes `::task{key="ABC-12"}` on its own line gets a live task card in place of that line. Clicking the card opens the task.

### Comment steering

A comment sent with **Notify agent** is delivered to the agent that last replied on the task, or to its most recently attached session, as updated context for the work in progress.

## Surfaces

| Surface | Where |
| --- | --- |
| Tasks screen | Sidebar item, `/tasks [TASK-KEY]`, command center |
| Needs you | Tasks screen navigation; across projects, grouped by reason: an agent waiting for approval, an agent that failed, work that stopped, In review, and ideas agents proposed |
| Workspace board panel | Workspace and explorer panels, command center |
| Agent task inspector | Agent panel, `/task-panel`, composer pill on a linked session |
| Composer pill | Beside the composer for each agent; shows the linked task key, or on a session with no task opens a picker to create a task from it or attach it to one |
| Sessions without a task | First board column on a project linked to a Paseo project, collapsed by default; adopt live sessions one at a time or all at once |
| Attachment picker | `@` and `+` pickers in the composer |
| Settings | **Settings → Plugins → Tasks** |

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| Inject paseo-tasks CLI and MCP server | on | Adds the helper script directory to an agent's `PATH` and registers the MCP server on new agents |
| Inject Tasks reporting instructions | on | Appends the tracking workflow and report-back contract to an agent's system prompt |
| Default view | Board | Board or grouped list when the screen opens |
| Show completed tasks on the board | on | Includes Done and Canceled columns |
| Require evidence before agents move a task to In review or Done | off | CLI and MCP moves to `in_review` or `done` need an evidence comment (see above) |
| Tell the parent task when a subtask's agent stops without reporting | off | When a subtask's agent ends a turn without commenting or changing the status, comments on the subtask and notifies the parent task's agent, once until that agent reports again |

## How it is built

- **Store**: one SQLite database at `$PASEO_HOME/plugin-data/tasks/tasks.db` (WAL), with migrations applied on load. Task keys are `PREFIX-NUMBER`; moving a task to another project keeps the old key as a working alias.
- **Bridge**: the plugin server serves a loopback HTTP endpoint with a random bearer token written to `$PASEO_HOME/plugin-data/tasks/bridge.json` (owner-only). It writes `paseo-tasks`, `bb-tasks`, `bb`, and `tasks-mcp.mjs` into `$PASEO_HOME/plugin-data/tasks/bin`. The CLI and MCP server refuse to run without the bridge, so the daemon is the single writer.
- **Daemon connection**: if no Paseo API context has been received yet, delegation and attachment use the installed `paseo` CLI to connect to the local daemon. The CLI must be on the daemon's `PATH`.
- **Agent wiring**: a `before` hook on agent creation injects the MCP server and the instructions; a `before` hook on session open prepends the bin directory to `PATH` and sets `BB_THREAD_ID` and `PASEO_TASK_KEY`.
- **Lifecycle**: `agent.created`, `agent.turn_started`, `agent.turn_ended`, `agent.closed`, and `agent.archived` update the tracked state of each attached session. Closing or failing writes a system comment on the task. With the setting on, when an agent on a sub-task ends a turn without commenting or changing the status, the sub-task gets a system comment and the parent task's agent is notified, once until that agent reports again. On load, sessions still shown as running are refreshed from Paseo.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install /path/to/paseo-plugin-tasks
paseo plugin reload tasks
```

The test suite covers the store and board moves with key aliases, cursor paging, delegation with lifecycle transitions and comment steering, the CLI and HTTP/MCP bridge, and the timeline directive transform.

## License

Apache-2.0. Ported from the `tasks` plugin in [get-bb/bb](https://github.com/get-bb/bb) (MIT).
