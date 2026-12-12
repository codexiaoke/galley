<p align="center">
  <img src="docs/assets/galley-icon.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Galley</h1>

<p align="center">Maintain knowledge and write the blog with your agent, then present any article as slides.</p>

<p align="center">
  <a href="https://github.com/codexiaoke/galley/actions/workflows/image.yml"><img src="https://img.shields.io/github/actions/workflow/status/codexiaoke/galley/image.yml?branch=main&label=build" alt="Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
  <a href="https://github.com/codexiaoke/galley/pkgs/container/galley"><img src="https://img.shields.io/badge/ghcr.io-galley-0b7285.svg" alt="Container image"></a>
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

**Knowledge, articles and presentations, in one project.**

Galley is a blog with an [MCP](https://modelcontextprotocol.io) endpoint. Add that endpoint to Claude
Code, Codex, or any other MCP client you already use, and the agent can read what the site knows, draft
an article and submit it. By default, you open the admin, read the draft, and approve it or send it back.
You can also grant an agent permission to publish directly. That permission is per agent, off by
default and revocable at any time.
Anything published that way is marked as unreviewed in the admin.

Any published article can also be opened as a presentation: full-screen slides, one section per page,
with the animations on each page stepping in one at a time.

The blog needs no writing-model API key: writing comes from the agent you connect.

## What runs where

| Component | Location | Responsibilities | Deployment entry |
|---|---|---|---|
| Galley blog | Server Docker; local source for development | Public articles, knowledge, review, presentations and blog MCP | [`./deploy.sh`](deploy.sh) |
| Codex / another agent | Your client | Connects to the blog MCP to read knowledge, write articles and submit them for review | [Connect an agent](#connect-an-agent) |

```mermaid
flowchart LR
  A[Codex / Agent] -->|Blog MCP| B[Online blog: knowledge, articles, review]
  O[Owner] -->|Review in admin| B
  B --> C[Readers: articles and presentations]
```

<p align="center">
  <img src="docs/assets/screenshot-article.jpg" width="800" alt="An article with its table of contents">
</p>

## Why it is built this way

- **Articles are assembled from knowledge, not typed once and forgotten.** Facts, concepts, code, data,
  and your own opinions and experiences live as *knowledge blocks*. An article is written in its own
  words and marks which passage rests on which block.
- **Change a block and every article that leans on it gets fixed.** Updating a block finds every passage
  citing it, asks the agent to rewrite those passages, and collects the result into one card for you.
- **Publishing is enforced by the program, not by the agent's good behaviour.** The MCP surface has no
  publish tool until you grant one agent that permission explicitly, and never an unpublish or
  permission-changing one. The default is that approval is the only way in.
- **Writing is not tied to a model vendor.** Skills are served over MCP, so a connected agent can learn
  the site's workflow.
- **Your data stays a file.** SQLite plus an images folder. Back it up by downloading one archive.

## How it works

**1. Connect the agent you already use.** Add an agent on the admin's MCP page, which hands you an access
key and a ready-made config snippet, and paste it into Claude Code, Codex or whatever else speaks MCP.
One-time setup.

**2. Tell it to write.** In your usual chat: *"Write a post about why SQLite is enough for a personal
site."* The agent reads the site's skills to learn the house rules, searches what the blog already knows,
writes the article in Galley's markup, and submits it for review. Nothing is live yet.

**3. Read it and decide.** The admin shows a rendered preview, a word-level diff against what is online,
and lets you comment on any sentence. **Approve** and it goes live; **send it back** with notes and the
agent revises.

**4. It keeps the facts honest.** Articles cite knowledge blocks rather than repeating facts inline. When
a block changes later, every article resting on it comes back as a revision task instead of quietly
rotting.

Want it to run on its own? There is an inbox you can drop thoughts and links into, a topic pool, and a
to-do list the agent reads on a schedule — so a nightly run has something to do without you asking. That
part is optional; day to day, talking to your agent is the whole workflow.

<p align="center">
  <img src="docs/assets/screenshot-review.jpg" width="800" alt="Reviewing a change set in the admin">
</p>

## What you get

**Writing and knowledge**

- Six kinds of knowledge block (fact, concept, code, data, opinion, experience), full-text search,
  near-duplicate detection, source links, staleness tracking, version-pinned citations.
- Change sets with inline review comments, rejection rounds, and an audit trail of every decision.
- MCP tools with per-agent access keys, call logs and switches for optional tools.
- Agents can upload their own images, within limits: bytes only (never a URL to fetch), format checked by
  content, and a cap on how many unused images one agent may leave behind.
- Skills served on demand for overview, the site's own voice, writing, markup, knowledge blocks and materials, with version
  history for owner edits.

**Articles that do more than hold text**

- Content components include callouts, charts, timelines, pull quotes, stat tiles, step-by-step code, flow diagrams,
  tabs, before/after comparisons, collapsible sections, quizzes, and more.
- Code blocks with syntax highlighting, filenames and highlighted lines; a table of contents; footnotes;
  image lightboxes; LaTeX via KaTeX; Mermaid diagrams validated at save time.
- **Built-in algorithm animations** (sorting, search, mazes, graphs, trees, dynamic programming) that
  readers can play, step through and scrub, with switchable inputs and side-by-side races.
- **Code-driven animations**: write JavaScript in the article, run it in a QuickJS sandbox on the server,
  and the animation follows what the code actually did.
- **Runnable code blocks**: readers press Run and the code executes in a sandboxed worker in their own
  browser — no network, no DOM, with time and memory limits.

<p align="center">
  <img src="docs/assets/screenshot-algorithm.jpg" width="800" alt="An algorithm animation playing inside an article">
</p>

**Presentations**

- Any article turns into a full-screen slide deck: arrow keys step through code animations before turning
  the page, with page-turn transitions, build-up steps, autoplay, adjustable speed, and landscape or
  portrait layout.
- Scene, algorithm, flow and step-by-step code animations and 3D scenes play inside the slides as well.
- Export the deck to PDF, one slide per page.
- `/posts/<slug>/present.json` hands the slide breakdown to other programs — index, title and the
  page's own Markdown.

<p align="center">
  <img src="docs/assets/screenshot-present.jpg" width="800" alt="Presentation mode with the control bar">
</p>

**For readers**

- Three built-in themes (Book, Plain, Engineer), each with a dark variant, switched from the admin.
- Terms defined in the knowledge base get a hover definition the first time they appear.
- Related posts at the end of each article, ranked by the concepts two articles share and labelled
  with which ones.
- A site-wide knowledge graph, public revision history per article, series with previous/next links,
  share card images rendered server-side, RSS, sitemap, structured data, and full-text search.
- Visitor stats with no cookies and no third party: the visitor mark is salted per day and cannot be
  traced back after midnight.

**Running the site**

- Daily automatic backups kept on the server, plus a one-click full archive and restore.
- Email notification when something is waiting for you (standard SMTP, no provider lock-in).
- A guest book, an operations log you can make public, and reader analytics the agent can read to pick
  better topics.

## Quick start

### Deploy the online blog

You need Docker on the server. Nothing else.

```bash
git clone https://github.com/codexiaoke/galley.git && cd galley
```

```bash
./deploy.sh
```

The script asks for a port, an optional domain, and an admin password, writes them to `.env`, pulls the
image, starts it and waits until it is healthy. Give it a domain and it also runs Caddy for automatic
HTTPS. Images are built by GitHub Actions for both x86 and ARM, so the server only downloads — a 2-core
box is plenty.

See [docs/deployment.md](docs/deployment.md) for offline installs, building on your own machine and
shipping to the server, environment variables and day-to-day commands.

### Develop the blog locally

Node.js 22 and pnpm.

```bash
pnpm install && cp .env.example .env.local
```

Set `GALLEY_ADMIN_PASSWORD` (8 characters or more) in `.env.local`, then:

```bash
pnpm dev
```

The site is on [http://localhost:3000](http://localhost:3000), the admin on `/admin`, the MCP endpoint on `/mcp`. Run
`pnpm seed:demo` if you want a few example articles to look at.

## Connect an agent

Any MCP client works — Claude Code and Codex are the two this is tested against. Add an agent on the
admin's **MCP** page: it shows an access key once, along with a config snippet already filled in with
your site's address. Or from the command line:

```bash
pnpm agent:create Codex
```

Put the key in `GALLEY_TOKEN`. In **Codex**, add to `~/.codex/config.toml`:

```toml
[mcp_servers.galley]
url = "https://your-site/mcp"
bearer_token_env_var = "GALLEY_TOKEN"
default_tools_approval_mode = "approve"
```

In **Claude Code**, add to `~/.claude.json`:

```json
{ "mcpServers": { "galley": { "type": "http", "url": "https://your-site/mcp",
  "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

Then just talk to it: *"Have a look at my blog and suggest three posts I could write."* On its first call
the agent is pointed at the site's `overview` skill, which tells it how this blog is run — you do not
have to explain anything.

The last Codex setting controls client-side tool confirmation. The blog independently checks Agent
permissions: by default an agent submits for review. Owners can grant direct publication of that
agent's change sets. An agent cannot change its own permissions, approve other authors' work,
unpublish content or read the guest book.

There is also a plugin that skips the manual setup: download one pre-filled with your site's address from
the admin, or use the generic one in [integrations/codex](integrations/codex).

## Documentation

| Document | What is in it |
|---|---|
| [docs/requirements.md](docs/requirements.md) | What the product is and every feature's current state |
| [docs/design-knowledge-blocks.md](docs/design-knowledge-blocks.md) | Knowledge blocks, citations and change sets |
| [docs/deployment.md](docs/deployment.md) | Online blog deployment, HTTPS, updates and environment variables |
| [Codex plugin](integrations/codex/README.md) | Installing the plugin and connecting it to the blog |
| [AGENTS.md](AGENTS.md) | Conventions for anyone — human or agent — writing code here |

The requirements and design documents are written in Chinese.

## Project layout

| Path | What lives there |
|---|---|
| `src/core` | Data model, markup, and every business rule. No Next.js imports |
| `src/mcp` | The MCP server; each tool is a thin shell over core |
| `src/app` | Public site, admin, and the MCP endpoint |
| `src/render` | Turning article markup into pages |
| `skills` | Skills served to agents |
| `drizzle` | Database migrations |
| `integrations/codex` | Codex plugin and entry skills |
| `docker-compose.yml` / `deploy.sh` | Online blog deployment |

Permission rules live only in `src/core`. The admin and MCP call the same functions and pass a different
identity, so there is one place where "who may do what" is decided.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Galley is a personal-scale
project by design. There is no blog runtime plugin system or theme marketplace; the bundled Codex
plugin is for the Agent client. Fork the project when you need to customize the product.

| Command | What it does |
|---|---|
| `pnpm dev` | Start the dev server |
| `pnpm test` | Run the tests |
| `pnpm typecheck` | Type check |
| `pnpm lint` | Lint |
| `pnpm build` | Production build |
| `pnpm db:generate` | Generate a migration after changing the schema |

## License

[MIT](LICENSE)
