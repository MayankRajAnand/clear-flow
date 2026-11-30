# Clear Flow: Code Flow Visualizer for Copilot, Claude Code & Codex

**Turn AI code explanations into interactive, source-verified flow diagrams and step-by-step walkthroughs inside VS Code — 100% local, zero extra AI tokens.**

When you ask **GitHub Copilot Chat**, **Claude Code**, or **OpenAI Codex** how a feature or subsystem works, you get back a wall of multi-paragraph prose. You still have to open every file, locate every function, verify whether the AI hallucinated a symbol, and mentally reconstruct the call graph.

**Clear Flow** sits natively beside your AI coding agent and turns every answer into a **clickable, left-to-right horizontal architecture & call-flow diagram** verified against VS Code's live Language Server (LSP) in under a second.

---

## Why Clear Flow?

| Capability | Plain AI Chat / Native Mermaid | Static Call-Hierarchy Tools | Paid SaaS AI Diagrammers | **Clear Flow** |
| :--- | :--- | :--- | :--- | :--- |
| **Source-Verified Symbols & Edges** | No (100% unverified LLM text) | Yes (LSP) | No (unverified cloud LLM) | **Yes — Every card & solid arrow is LSP-verified** |
| **Flags Missing / Hallucinated Code** | No | N/A | No | **Yes — Red `Unresolved reference` badge** |
| **Plain-English Narrative on Cards** | No | No (raw AST dump of 50+ nodes) | Yes | **Yes — Curated to your question's anchor symbols** |
| **Bridges Uncited Helper Functions** | No | Manual expansion | No | **Yes — Auto-bridges 1–4 hops (`calls via h1 → h2`)** |
| **Interactive Step-by-Step Walkthrough** | No | No | Static slides | **Yes — 1-Node + 1-Edge Spotlight with pinned controls** |
| **Multi-Turn Follow-Up Merging** | Lost in scrollback | Overwrites view | Separate diagrams | **Yes — Automatically links related follow-up questions** |
| **Extra Token Cost / API Keys Required** | Extra prompt tokens | $0 | $19–$50/mo subscription | **$0 — Zero extra LLM calls, 100% local** |

---

## Key Features

### 1. Universal Multi-Agent Support (Copilot + Claude Code + Codex)
Works seamlessly with your existing AI coding workflow:
- **GitHub Copilot Chat** (VS Code Agent mode)
- **Claude Code** (VS Code extension & CLI)
- **OpenAI Codex** (VS Code extension & CLI)

On workspace open, Clear Flow configures lightweight local turn-capture hooks (`.github/hooks/clear-flow.json`, `.claude/settings.local.json`, `.codex/hooks.json`) and automatically hides them in `.git/info/exclude` so your `git status` stays **100% clean**. See [Agent Setup](#agent-setup) for the one extra step Claude Code and Codex need.

### 2. LSP-Verified Code Evidence Ladder
Clear Flow never takes an AI agent's word for how two functions connect. It queries VS Code's active language servers (`DocumentSymbol`, `CallHierarchy`, `Implementation`, `Reference`, and `Definition` providers) and labels every connection with real code evidence:
- **`calls`** *(solid arrow)* — Direct function or method call verified by Call Hierarchy. Clicking the pill opens the exact call-site line in your editor.
- **`calls via helperA → helperB`** *(solid arrow)* — Automatically bridges 1 to 4 intermediate workspace helper functions that the AI didn't explicitly cite.
- **`implements`** *(solid arrow)* — Connects an `interface` or abstract contract to its concrete class/method implementation.
- **`instantiates` / `uses` / `registers callback`** *(solid arrow)* — Verified runtime value reference inside the caller's declaration span (automatically excluding pure TypeScript `interface` and `.d.ts` type imports so type contracts never get false runtime arrows).
- **Unlabeled dotted arrow (`gap`)** — Shown only as a fallback when consecutive flow steps cross an unresolvable boundary (such as a JS-to-C++ IPC bridge, HTTP boundary, or dynamic event bus).
- **`Unresolved reference` badge** — Immediately flags any cited file or symbol that does not exist in your workspace.

### 3. Interactive Step-by-Step Guided Walkthrough (`▶ Step-by-Step Walkthrough`)
Click **▶ Step-by-Step Walkthrough** in the header (or click any **`Step N`** badge on a card) to tour the execution flow one hop at a time:
- **Single-Hop Spotlight:** Highlights **1 active target card + 1 primary incoming edge + its immediate caller card**, with an animated directional current flowing along the active connection.
- **Pinned Top-Right `◀ Prev` / `Next ▶` Controls:** Fixed button coordinates in the top-right corner of the Walkthrough Spotlight Card let you step through an entire 20-step architecture flow without moving your mouse a single pixel.
- **Big Picture Mental Model:** Surfaces the section's high-level architectural summary right inside the spotlight banner.
- **Guaranteed In-Viewport Camera Framing:** Automatically frames both caller and target together when close, or centers directly on the active card at crisp zoom during wide cross-canvas jumps.

### 4. Semantic Card Badges & Unified Horizontal DAG Layout
- **Semantic Symbol Badges:** Color-coded pills mapped from `vscode.SymbolKind` (`interface`, `class`, `fn`, `method`, `const`), with dashed contract borders distinguishing interfaces from runtime classes.
- **Architectural Layer Pills:** Displays the repository/module layer (`interface/`, `applets/`, `framework/`) on every card.
- **Sugiyama Left-to-Right DAG Layout:** Global cycle-free rank assignment with backward rank tightening and elevation-sorted orthogonal routing ensures directed edges flow cleanly left-to-right with zero overlapping cards or edge labels.

### 5. Multi-Turn Session Evolution (`Q1 → Q2`) & Multi-Tab Isolation
- **Related Follow-Ups Merge Automatically:** Ask `Q1` (*"How does applet initialization work?"*), then ask a related follow-up `Q2` (*"How does error recovery work during init?"*). Clear Flow automatically merges `Q1 · Q2` into the active diagram tab and shows how `Q2` connects to `Q1`.
- **Unrelated Questions Open in a New Tab:** Switch topics (or include `"new graph"` / `"fresh graph"` in your prompt) and Clear Flow opens a separate native VS Code editor tab (`Graph: <question>`), preserving your earlier diagrams.
- **Exact Walkthrough Labels:** `Answering:` shows the captured question. Card topic headers preserve the answer's section headings (or the question for an untitled introduction), and `Connected from` names the linked source symbol, never an invented question or part number.

### 6. 1-Hop Context-Curated "Explain with AI" & 1-Click Verified Mermaid Export
- **✦ Explain with AI (`⋯` or Right-Click):** Right-click any card or connection arrow and choose **✦ Explain with AI**. Clear Flow pre-fills your chat input with the symbol's exact `file:line` span, summary bullets, and its **1-hop incoming and outgoing connections** in the graph.
- **1-Click `Copy Mermaid`:** Deterministically exports the LSP-verified graph (complete with step numbers, symbol kinds, `file:line`, and verified edge labels) as a `flowchart LR` Mermaid code block ready to paste into GitHub PRs, Notion, or Markdown docs.

---

## Quick Start

1. **Open a Git repository folder** in VS Code and trust the workspace.
2. When prompted (*"Enable Clear Flow in …?"*), click **Enable** (or run **`Clear Flow: Enable AI Agent Hooks for Workspace`** from the Command Palette `Cmd+Shift+P` / `Ctrl+Shift+P`).
3. Do the one-time step for your agent in [Agent Setup](#agent-setup).
4. Open **GitHub Copilot Chat** (in **Agent** mode), **Claude Code**, or **OpenAI Codex** and ask how any feature, request flow, or module works.
5. When the answer finishes, click **Visualize Code Flow** in the notification toast — or click the **Visualize Code Flow** hierarchy icon in the top-right of the Chat panel title bar.
6. **Explore your code flow:**
   - **Click** any symbol title, `file:line` subtitle, bullet citation, folded helper call, or solid edge label to jump straight to that line in the editor. Long edge labels open in a scrollable detail view, where source-linked labels remain clickable.
   - **Click `▶ Step-by-Step Walkthrough`** to step through the execution order (`Step 1` → `Step 2` → …).
   - **Right-click** any card or edge pill to **✦ Explain with AI** or copy its Markdown summary.
   - **Click `Copy Mermaid`** in the header to export a verified Mermaid flowchart for your PR or documentation.

---

## Agent Setup

Clear Flow captures answers through each agent's official hooks. Questions asked before setup are not captured.

| Agent | One-time step |
| :--- | :--- |
| **GitHub Copilot** | None. Clear Flow turns on VS Code's `chat.useHooks` setting for you. |
| **Claude Code** | Start a **new** Claude Code chat after enabling. Claude Code loads hooks when a session starts. |
| **OpenAI Codex** | Approve the hooks once per repository with the Codex CLI (steps below). |

### Approving the Codex hooks

Codex runs a repository's `.codex/hooks.json` only after you review and approve it. The Codex VS Code extension has no approval screen yet, so use the Codex CLI once. It shares its settings with the VS Code extension.

1. Install the CLI if `codex --version` fails: `npm install -g @openai/codex` or `brew install --cask codex`.
2. Open a terminal at the repository root and run `codex`. Sign in and trust the folder if asked.
3. Type `/hooks` and approve the two hooks labeled **Clear Flow: capture turn** (`UserPromptSubmit` and `Stop`). Exit with `Ctrl+C`.
4. Start a new Codex chat in VS Code.

Clicking the Clear Flow icon in the Codex panel shows these steps until the first Codex answer is captured.

Clear Flow never edits Codex's approvals (`~/.codex/config.toml`) itself. Its hooks always run the same fixed command, so updating Clear Flow does not ask you to approve them again. Codex asks again only if the command changes, for example after moving or reinstalling VS Code.

### Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| The Clear Flow window says **Enable Clear Flow Hooks** | Click **Enable Agent Hooks**. Hooks need a trusted workspace whose folder is the root of a Git repository. |
| Codex answers never appear | Approve the hooks with `/hooks` as above, then start a new Codex chat. |
| Claude Code answers never appear | Start a new Claude Code chat so it reloads `.claude/settings.local.json`. |
| Copilot answers never appear | Update VS Code and Copilot Chat, make sure `chat.useHooks` is enabled (your organization can turn it off), and use Agent mode. |

### Removing hooks

- **`Clear Flow: Remove AI Agent Hooks & Local Data`** removes only Clear Flow's entries from the three hook files (your own hooks stay), its `.git/info/exclude` lines, and its captured flows.
- **Uninstalling the extension** does the same for every repository Clear Flow set up.
- Approvals you gave inside Codex stay in Codex's own settings; manage them with `/hooks`. Nothing runs without Clear Flow's hook entries.
- **Reinstalling** asks for your consent again before writing any hook. If the hook command is unchanged, Codex treats it as already approved.

---

## Commands

Open the Command Palette (`Cmd+Shift+P` on macOS / `Ctrl+Shift+P` on Windows & Linux):

| Command | Title | Description |
| :--- | :--- | :--- |
| `clearFlow.openFlow` | **Clear Flow: Visualize Code Flow** | Opens the interactive flow diagram for the latest captured AI explanation (also available as a button in the Chat panel title bar). |
| `clearFlow.selectTurn` | **Clear Flow: Select Captured Flow...** | Browse and open any of the last 100 captured Q&A turns in the current workspace. |
| `clearFlow.setupHooks` | **Clear Flow: Enable AI Agent Hooks for Workspace (Copilot, Claude, Codex)** | Configures local lifecycle hooks for GitHub Copilot, Claude Code, and OpenAI Codex and adds them to `.git/info/exclude`. |
| `clearFlow.cleanupHooks` | **Clear Flow: Remove AI Agent Hooks & Local Data** | Removes Clear Flow's hook entries, exclude lines, and captured flows from this workspace (see [Removing hooks](#removing-hooks)). |

---

## Extension Settings

Configure Clear Flow under **Settings (`Cmd+,` / `Ctrl+,`) → Extensions → Clear Flow** (or in `.vscode/settings.json` / User `settings.json`):

| Setting | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `clearFlow.agents` | `string[]` | `["copilot", "claude", "codex"]` | Which AI coding agents to configure local turn-capture hooks for in this workspace. |
| `clearFlow.layers` | `object` | `{}` | Optional custom architectural layer names mapped by repository name and relative path prefix (longest matching prefix wins). |
| `clearFlow.extraRoots` | `string[]` | `[]` | Additional absolute repository or parent directory paths outside the current workspace that Clear Flow is trusted to analyze, verify with LSP, and open on click. |

### Why & When to Use `clearFlow.layers` (Custom Architectural Layer Pills)

Every card displays an **architectural layer badge** and a **layer-matched color accent** so you can visually see when execution crosses subsystem boundaries.
- **Default behavior (zero config):** Clear Flow automatically labels cards by language family (e.g., `JS/TS` vs. `C/C++`) or, inside a single-language repo, by top-level folder when cards split cleanly into 2–4 directories.
- **Why configure `clearFlow.layers`:** In a large single-language codebase with **5+ sibling folders** (`components/`, `controllers/`, `providers/`, `hooks/`, `store/`, `utils/`) or deep monorepo paths (`packages/app-shell/src/internal/bridge/`), automatic folder grouping either hides pills to avoid clutter or shows raw directory names. `clearFlow.layers` lets you map path prefixes to clean architectural tiers (**longest prefix wins**, so `"src/web/bridge/"` overrides `"src/web/"`).

### Why & When to Use `clearFlow.extraRoots` (Cross-Repository Flows)

- **Default behavior (sandboxed to open folder):** For security, Clear Flow ignores file links, skips LSP helper traversal, and blocks click-to-open for any file outside your currently open VS Code workspace folder(s).
- **Why configure `clearFlow.extraRoots`:** If you open **one repo** in VS Code (e.g., `desktop-app`), while Copilot, Claude Code, or Codex traces a flow into **sibling repositories on disk** (such as a `shared-ui` package or `core-service` repo), adding those repo paths—or their shared parent directory—to `clearFlow.extraRoots` lets Clear Flow render cards from all repos in one diagram, verify cross-repo calls via LSP, badge each card with its repo name, and jump to any file on click. *(Not needed if all repos are already open together in a VS Code Multi-Root Workspace.)*

### Example `settings.json`

```json
{
  "clearFlow.layers": {
    "desktop-app": {
      "src/web/": "Web UI",
      "src/web/bridge/": "IPC Bridge",
      "src/native/": "Native Core (C++)"
    },
    "shared-ui": {
      "src/components/": "Design System",
      "src/state/": "Shared Store"
    }
  },
  "clearFlow.extraRoots": [
    "/Users/alex/work/shared-ui",
    "/Users/alex/work/core-service"
  ]
}
```

---

## Requirements & Language Support

- **VS Code** `1.90.0` or newer
- **Active VS Code Language Extension** for the languages in your repository so Call Hierarchy, Implementations, and References can be verified:

<details>
<summary><strong>Supported languages &amp; recommended VS Code extensions</strong></summary>

Clear Flow works with any language that has an active VS Code Language Server providing Document Symbols, Call Hierarchy, Implementations, and/or References:

| Language | Recommended VS Code Extension |
| :--- | :--- |
| **TypeScript / JavaScript** | Built-in to VS Code (zero setup) |
| **HTML / CSS / SCSS / Less** | Built-in to VS Code *(Symbols &amp; References)* |
| **Python** | Python (`ms-python.python` + Pylance) |
| **C / C++** | C/C++ (`ms-vscode.cpptools`) or `clangd` |
| **Rust** | `rust-analyzer` (`rust-lang.rust-analyzer`) |
| **Go** | Go (`golang.go` / `gopls`) |
| **Java** | Language Support for Java (`redhat.java`) |
| **Vue / Svelte / Astro** | Vue - Official (`Vue.volar`), Svelte (`svelte.svelte-vscode`), Astro (`astro-build.astro-vscode`) |
| **C#** | C# Dev Kit (`ms-dotnettools.csdevkit`) or C# (`ms-dotnettools.csharp`) |
| **Kotlin / Scala** | Kotlin (`fwcd.kotlin`), Scala (Metals) (`scalameta.metals`) |
| **Swift / Objective-C** | Swift (`sswg.swift-lang`), C/C++ (`ms-vscode.cpptools`) or `clangd` |
| **Dart** | Dart (`Dart-Code.dart-code`) |
| **Ruby / PHP / Lua** | Ruby LSP (`Shopify.ruby-lsp`), PHP Intelephense (`bmewburn.vscode-intelephense-client`), Lua (`sumneko.lua`) |
| **Elixir / Erlang / Haskell / Clojure** | ElixirLS (`JakeBecker.elixir-ls`), Erlang LS (`erlang-ls.erlang-ls`), Haskell (`haskell.haskell`), Calva (`betterthantomorrow.calva`) |
| **Zig / R / Julia** | Zig (`ziglang.vscode-zig`), R (`REditorSupport.r`), Julia (`julialang.language-julia`) |
| **Shell / PowerShell** | Bash IDE (`mads-hartmann.bash-ide-vscode`), PowerShell (`ms-vscode.PowerShell`) |
| **SQL / GraphQL / Protobuf / Terraform** | SQLTools (`mtxr.sqltools`), GraphQL (`GraphQL.vscode-graphql`), Protobuf (`zxh404.vscode-proto3`), HashiCorp Terraform (`hashicorp.terraform`) |

**Quick self-check:** Open a source file in your language and right-click a function name. If **Show Call Hierarchy** and **Find All References** appear in the context menu, Clear Flow can verify edges for that language.

</details>

> **Tip:** Even if a language has no active language server installed, Clear Flow still builds cards from the AI answer's file links, attaches sentence bullets, and connects consecutive steps with dotted `gap` arrows.

---

## Privacy & Security

- **100% Local Execution:** Clear Flow makes **zero external network requests**, uses **zero extra LLM tokens**, and requires **no API keys or cloud accounts**.
- **Workspace Storage Isolation:** Captured turn logs and cached graphs are stored locally in VS Code's per-workspace storage directory (`workspaceStorage/<id>/clear-flow/`) and automatically capped at the 100 most recent turns.
- **Clean Git Status:** Generated hook configurations are automatically excluded via `.git/info/exclude` (including support for git worktrees and submodules) so they never pollute your commits or pull requests.

---

## License

Copyright © 2026 Mayank Raj Anand. All rights reserved. See the `LICENSE` file included with this extension for details.
