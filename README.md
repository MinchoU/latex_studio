# LaTeX Studio

A local, Overleaf-style LaTeX editor that runs on your own machine, with Claude Code built in.

- **Editor + live PDF**: CodeMirror 6 editor, pdf.js viewer, compile on save (`latexmk`, pdfLaTeX / XeLaTeX / LuaLaTeX), error list with jump-to-line.
- **SyncTeX both ways**: double-click the PDF to jump to the source, double-click a word in the editor to find it in the PDF.
- **PDF memos**: highlight text in the PDF and attach notes. Memos follow the text when the document reflows, and Claude can read and resolve them.
- **Claude Code integration**: chat with Claude about the project and let it edit files directly. You can run several sessions in parallel, review before/after diffs and undo per session. Select text and press ⌘K to rewrite just that part. You can also inspect the exact prompt sent.
- **Version history**: automatic snapshots around every Claude turn, after your own edits, and on commit. They are kept in a separate local git store and never touch your repository. Compare any two points word by word and restore one file or everything.
- **Projects from anywhere**: clone from GitHub or Overleaf (git), create a new project, or browse to any local folder. Commit + pull + push with one button.
- **Built-in viewer** for images and PDF figures in the project.
- **English / 한국어** UI (⚙ Settings).
- Optional **native macOS app** (a small WKWebView shell) so it lives in the Dock like a normal app.

## Requirements

- Node.js 20+
- A TeX distribution with `latexmk` (MacTeX, TeX Live, MiKTeX)
- For the Claude features: [Claude Code](https://claude.com/claude-code), installed and signed in (`npm install -g @anthropic-ai/claude-code`, then `claude auth login`). A Claude subscription (Pro/Max) or an API key works. The editor works without it.
- git (for clone/sync and version history)

## Quick start

```bash
git clone <this repo> ~/latex-studio
cd ~/latex-studio
npm install
npm start            # builds the client and serves http://127.0.0.1:5050
```

Open http://127.0.0.1:5050. Before the first request, the Claude pane on the right shows which Claude account and plan will be used and asks you to confirm.

### Windows

Works with [MiKTeX](https://miktex.org) (or TeX Live), [Git for Windows](https://git-scm.com) and the native Claude Code installer (`~\.local\bin\claude.exe`). The default MiKTeX and Git install folders are found even if they are not on `PATH`.

- Compiling does not use `latexmk` on Windows (it needs Perl, and Windows 11 Smart App Control blocks Strawberry Perl's unsigned DLLs). The server runs the engine itself: engine → bibtex / biber / makeindex when needed → reruns until cross-references settle.
- In MiKTeX, enable installing missing packages on the fly (MiKTeX Console → Settings, or `initexmf --set-config-value [MPM]AutoInstall=1`). The first compile of a document that needs new packages can take a while.
- A GitHub/Overleaf token entered when cloning is stored in Windows Credential Manager (`credential.helper=manager`).

### macOS app (optional)

```bash
mac/build.sh         # needs Xcode Command Line Tools; installs ~/Applications/LaTeX Studio.app
```

The app starts the server if it isn't running (from `~/latex-studio`, or `$LATEX_STUDIO_DIR`) and shows it in its own window. Quitting the app leaves the server running so Claude sessions are not interrupted. Use **Restart server** in the app menu after updating.

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `PORT` | `5050` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Keep it on loopback (see Security) |
| `LS_ROOT` | `~/latex-projects` | Where new and cloned projects go. Any other folder can be opened too |
| `LS_ALLOWED_HOSTS` | (empty) | Extra `Host` names to accept, comma-separated (e.g. when using a reverse proxy) |

Per-user state lives in `~/.latex-studio/`: settings, recent projects, chat transcripts and version history. Per-project files are `.latexstudio.json` (main file, engine), `.latexstudio-notes.json` (PDF memos) and `.ls-build/` (build output, git-excluded).

## Claude permissions

In **⚙ Settings → Claude permissions**:

- **Edit files only** (default): Claude can read and edit files. Shell commands are refused (`--permission-mode acceptEdits`).
- **Full access**: Claude can also run shell commands without asking (`--dangerously-skip-permissions`). Use it only with projects you trust.

Requests run through your local Claude Code login. With a subscription they count toward its usage limits. With an API key they are billed per token. If you are signed in with a subscription, a stray `ANTHROPIC_API_KEY` in the environment is ignored.

## Security

The server can run Claude Code on your machine, so it accepts requests only from itself:

- It binds to `127.0.0.1` by default.
- It rejects requests whose `Host` header is not a loopback name, which blocks DNS rebinding.
- It rejects cross-site requests and WebSocket connections from other origins.

Do not expose it to a network without adding authentication.

## Project layout

```
server.js        Express + WebSocket server: files, compile, SyncTeX, git, Claude sessions, version history
src/main.js      client (bundled by esbuild into public/bundle.js)
src/i18n.js      UI strings (English / Korean)
public/          index.html, style.css, build output
mac/             native macOS shell (Objective-C, WKWebView)
```

## License

MIT
