# webcompiler

A premium browser front end for the PYLAB Python Engine (`ai-tarun/python`).
Python runs 100% client-side: CPython (Pyodide 0.29.3) executes in a
sandboxed iframe + Web Worker with a strict CSP. Nothing typed here leaves
the visitor's browser.

## What you get

- Pro code editor (CodeMirror 6): Python syntax highlighting, bracket
  matching, code folding, autocomplete, `Ctrl/Cmd + Enter` to run.
- Output console with live stdout/stderr streaming, exit codes and timing.
- Interactive `input()`: the engine pauses on each call, the prompt appears
  inline in the console with a cursor, and the program continues on Enter.
  Stop works while a program waits for input.
- Live analysis: after each run the engine also compiles the code and shows
  real tokens, the CPython AST (tree + dump), code objects, raw bytecode and
  full disassembly — the engine's signature feature.
- Curated packages (NumPy, pandas, Matplotlib, SciPy, SymPy, scikit-learn,
  NetworkX, BeautifulSoup4, Pillow) loadable from the Packages menu.
  Wheels install inside the sandbox. No pip, no PyPI.
- Dark and light (warm white) themes, switchable in the header.
  Dark is the default.
- Fully static: no build step, no backend.

## Files

```
index.html          the app shell
assets/app.css      all styles; every color is a CSS variable
assets/app.js       UI logic around the engine API
assets/editor.bundle.js   vendored CodeMirror (no CDN needed)
engine/             the PYLAB engine distribution (serve unchanged)
```

## Run locally

```
cd webcompiler
python3 -m http.server 8080
# open http://localhost:8080
```

## Deploy on Cloudflare Pages (free)

1. Pages -> Create -> "Direct upload" (or connect the Git repo).
2. Upload this folder as-is. Framework preset: None. Build command: none.
   Output directory: the folder root (where index.html is).
3. Add your custom domain (e.g. webcompiler.online) under Pages ->
   Custom domains.

Serve over HTTPS (Pages does this automatically) or localhost: the engine
verifies the Pyodide runtime by SHA-256 with WebCrypto, which browsers only
expose in secure contexts.

## Themes / colors

All colors live as CSS variables at the top of `assets/app.css`, grouped
under `:root[data-theme="dark"]` and `:root[data-theme="light"]`.
A new color combo is a swap of the `--accent-a`, `--accent-b`,
`--accent-grad`, `--bg` and `--orb-*` values in both blocks.
To change which theme is default, edit `data-theme="dark"` on the `<html>`
tag in `index.html` and the `let dark = ...` line in `assets/app.js`.

## Notes

- The engine downloads its pinned, hash-verified Pyodide runtime from
  cdn.jsdelivr.net on first load (about 12 MB, then cached by the browser).
- Each run has a 15-second watchdog; Stop restarts the interpreter fresh.
- Editor content persists in the visitor's own browser (localStorage).
