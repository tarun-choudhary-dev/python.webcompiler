// webcompiler — premium front end for the PYLAB Python engine.
// The engine runs CPython in a sandboxed iframe + worker; this file only
// renders UI around its public API. No Python runs on the main thread.
import { PythonEngine } from '../engine/index.js';
import { createEditor } from './editor.bundle.js';

const $ = id => document.getElementById(id);
const els = {
  runBtn: $('runBtn'), runLabel: $('runLabel'), stopBtn: $('stopBtn'), analyzeToggle: $('analyzeToggle'),
  duration: $('duration'), output: $('output'), bootNote: $('bootNote'),
  themeToggle: $('themeToggle'), snippetSelect: $('snippetSelect'),
  packagesBtn: $('packagesBtn'), packagesPop: $('packagesPop'),
  packagesGrid: $('packagesGrid'), loadPackagesBtn: $('loadPackagesBtn'),
  packagesNote: $('packagesNote'), pkgSummary: $('pkgSummary'),
  cursorPos: $('cursorPos'), pyVersion: $('pyVersion'),
  tokensBody: $('tokensBody'), astPre: $('astPre'),
  bytecodePre: $('bytecodePre'), disasmPre: $('disasmPre'), codeObjects: $('codeObjects'),
  countTokens: $('countTokens'), countAst: $('countAst'), countBc: $('countBc'),
};

const SNIPPETS = {
  hello: `# Welcome to webcompiler
# Everything runs locally in your browser, in a sandboxed CPython.

name = "Python"
print(f"Hello, {name}!")

for i in range(1, 4):
    print("▸ line", i)
`,
  fizzbuzz: `for n in range(1, 21):
    if n % 15 == 0:
        print("FizzBuzz")
    elif n % 3 == 0:
        print("Fizz")
    elif n % 5 == 0:
        print("Buzz")
    else:
        print(n)
`,
  fib: `def fib(n):
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a

for i in range(12):
    print(f"fib({i}) = {fib(i)}")
`,
  sort: `import random

def bubble_sort(items):
    items = items[:]
    for i in range(len(items)):
        for j in range(len(items) - i - 1):
            if items[j] > items[j + 1]:
                items[j], items[j + 1] = items[j + 1], items[j]
    return items

data = random.sample(range(1, 100), 10)
print("before:", data)
print("after: ", bubble_sort(data))
`,
  numpy: `# Needs NumPy: Packages -> select NumPy -> Load selected
import numpy as np

m = np.arange(12).reshape(3, 4)
print(m)
print("mean of each row:", m.mean(axis=1))
print("determinant of m @ m.T:", round(np.linalg.det(m @ m.T), 3))
`,
  syntax: `def broken(:
    print("this never runs")
`,
  input: `i = int(input("enter number here:"))
for j in range(i):
    print(j)
`,
  guess: `import random

secret = random.randint(1, 100)
print("I'm thinking of a number between 1 and 100.")

while True:
    guess = int(input("your guess: "))
    if guess < secret:
        print("too low")
    elif guess > secret:
        print("too high")
    else:
        print("you got it!")
        break
`,
};

const DEFAULT_DOC = SNIPPETS.hello;

/* ---------------- theme ---------------- */
const rootEl = document.documentElement;
let dark = localStorage.getItem('wc-theme') !== 'light';
function applyTheme() {
  rootEl.dataset.theme = dark ? 'dark' : 'light';
  editor?.setDark(dark);
  localStorage.setItem('wc-theme', dark ? 'dark' : 'light');
}
els.themeToggle.addEventListener('click', () => { dark = !dark; applyTheme(); });

/* ---------------- editor ---------------- */
const editor = createEditor({
  parent: $('editor'),
  doc: localStorage.getItem('wc-doc') || DEFAULT_DOC,
  dark,
  onChange: text => localStorage.setItem('wc-doc', text),
  onCursor: ({ line, col }) => { els.cursorPos.textContent = `Ln ${line}, Col ${col}`; },
  onRun: () => runCode(),
});
applyTheme();

els.snippetSelect.addEventListener('change', () => {
  const key = els.snippetSelect.value;
  if (key && SNIPPETS[key]) editor.setDoc(SNIPPETS[key]);
  els.snippetSelect.value = '';
});

/* ---------------- engine ---------------- */
const engine = new PythonEngine({
  onStatus: state => renderStatus(state),
  onStdout: chunk => appendOutput(chunk, 'out-stdout'),
  onStderr: chunk => appendOutput(chunk, 'out-stderr'),
  onError: error => appendOutput(`\n[engine] ${error.message}\n`, 'out-warn'),
  onInputRequest: ({ prompt }) => beginConsoleInput(prompt),
});

/* ---------------- live console input (input() support) ----------------
   When the program calls input(), the engine pauses and asks for one line.
   The prompt prints inline in the console with a text field right after it,
   so the typed value lands exactly where a terminal would echo it. */
let inputActive = null;

function beginConsoleInput(prompt) {
  if (prompt) appendOutput(prompt, 'out-stdout');
  const wrap = document.createElement('span');
  wrap.className = 'console-input';
  const field = document.createElement('input');
  field.className = 'console-stdin';
  field.type = 'text';
  field.spellcheck = false;
  field.autocomplete = 'off';
  field.setAttribute('aria-label', 'Program input');
  field.style.width = '2ch';
  field.addEventListener('input', () => {
    field.style.width = Math.max(2, field.value.length + 1) + 'ch';
  });
  field.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitConsoleInput(field.value);
    }
  });
  wrap.appendChild(field);
  els.output.appendChild(wrap);
  inputActive = { wrap, field };
  els.output.scrollTop = els.output.scrollHeight;
  field.focus();
}

function commitConsoleInput(value) {
  if (!inputActive) return;
  const { wrap } = inputActive;
  inputActive = null;
  const echo = document.createElement('span');
  echo.className = 'out-stdin';
  echo.textContent = value + '\n';
  wrap.replaceWith(echo);
  els.output.scrollTop = els.output.scrollHeight;
  engine.provideInput(value);
}

function endConsoleInput() {
  // The run finished or was stopped while a line was still waiting: keep
  // whatever was typed as the echoed text so the console reads naturally.
  if (!inputActive) return;
  const { wrap, field } = inputActive;
  inputActive = null;
  const echo = document.createElement('span');
  echo.className = 'out-stdin';
  echo.textContent = field.value;
  wrap.replaceWith(echo);
}

let busy = false;
let ready = false;

function renderStatus(state) {
  // No separate status indicator: the Run button itself carries the state.
  // It only becomes clickable once the whole engine is loaded in the browser.
  ready = state.status === 'ready';
  const loading = ['initializing', 'idle', 'stopped'].includes(state.status);
  const failed = state.status === 'unavailable' || state.status === 'disposed';
  els.runBtn.classList.toggle('loading', loading);
  els.runBtn.querySelector('.btn-spinner').hidden = !loading;
  els.runLabel.textContent = loading ? 'Loading…' : failed ? 'Failed' : 'Run';
  els.runBtn.disabled = !ready || busy;
}

function setBusy(next) {
  busy = next;
  els.runBtn.disabled = !ready || busy;
  els.stopBtn.disabled = !busy;
}

function appendOutput(text, cls) {
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  els.output.appendChild(span);
  els.output.scrollTop = els.output.scrollHeight;
}

function clearOutput() { els.output.textContent = ''; }

function showPane(name) {
  document.querySelectorAll('.ptab').forEach(b => b.classList.toggle('active', b.dataset.pane === name));
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === `pane-${name}`));
}
document.querySelectorAll('.ptab').forEach(b => b.addEventListener('click', () => showPane(b.dataset.pane)));

function setEmpty(paneName, isEmpty, message) {
  const pane = $(`pane-${paneName}`);
  pane.dataset.empty = String(isEmpty);
  if (message !== undefined) pane.querySelector('.pane-empty').innerHTML = message;
}

async function boot() {
  try {
    const info = await engine.initialize();
    els.bootNote.style.display = 'none';
    els.pyVersion.textContent = `CPython ${info.pythonVersion}`;
    appendOutput(`# engine ready — Python ${info.pythonVersion} on Pyodide ${info.version}\n`, 'out-meta');
    appendOutput('# press Run or Ctrl+Enter\n\n', 'out-meta');
    renderPackages();
  } catch (error) {
    els.bootNote.querySelector('p').innerHTML =
      `<strong>Engine failed to start</strong><br/>${escapeHtml(error.message)}<br/>` +
      'The runtime downloads from cdn.jsdelivr.net — check your connection and reload.';
    els.bootNote.querySelector('.spinner').style.display = 'none';
    els.runBtn.classList.remove('loading');
    els.runBtn.querySelector('.btn-spinner').hidden = true;
    els.runLabel.textContent = 'Failed';
  }
}

async function runCode() {
  if (!ready || busy) {
    if (!ready) appendOutput('# engine is still starting, one moment…\n', 'out-meta');
    return;
  }
  const source = editor.getDoc();
  clearOutput();
  els.duration.textContent = '';
  setBusy(true);
  showPane('output');
  const started = performance.now();
  try {
    const result = await engine.run({ source, filename: 'main.py' });
    if (result.status === 'failed') {
      appendOutput(`\n✗ ${result.error}${result.errorLine ? `  (line ${result.errorLine})` : ''}\n`, 'out-err');
    } else {
      appendOutput(`\n✓ exit ${result.exitCode} · ${Math.round(result.durationMs)} ms\n`, 'out-ok');
    }
    els.duration.textContent = `${Math.round(performance.now() - started)} ms`;
    if (els.analyzeToggle.checked) await analyze(source);
  } catch (error) {
    appendOutput(`\n[engine] ${error.message}\n`, 'out-warn');
  } finally {
    endConsoleInput();
    setBusy(false);
  }
}

els.runBtn.addEventListener('click', runCode);

els.stopBtn.addEventListener('click', async () => {
  endConsoleInput();
  appendOutput('\n# stopping — the engine restarts with a fresh interpreter…\n', 'out-meta');
  try { await engine.cancel(); } catch { /* engine reports through onError */ }
});

/* ---------------- analysis (tokens / AST / bytecode / disassembly) ---------------- */
async function analyze(source) {
  try {
    const result = await engine.inspect({ source, filename: 'main.py' });
    renderInspection(result);
  } catch (error) {
    appendOutput(`[analysis] ${error.message}\n`, 'out-warn');
  }
}

function renderInspection(result) {
  const insp = result.inspection || {};

  // Tokens
  const tokens = insp.tokens || [];
  els.countTokens.textContent = tokens.length ? String(tokens.length) : '';
  if (tokens.length) {
    els.tokensBody.replaceChildren(...tokens.map((tok, i) => {
      const tr = document.createElement('tr');
      const cells = [
        String(i + 1),
        tok.type,
        tok.value,
        `${tok.line}:${tok.column}`,
      ];
      tr.replaceChildren(...cells.map((text, ci) => {
        const td = document.createElement('td');
        td.textContent = text;
        if (ci === 1) td.className = 'tok-type';
        if (ci === 2) { td.className = 'tok-val'; td.title = text; }
        return td;
      }));
      return tr;
    }));
    $('pane-tokens').querySelector('.table-wrap').hidden = false;
    setEmpty('tokens', false);
    if (insp.tokensTruncated) setEmpty('tokens', false);
  } else {
    setEmpty('tokens', true, insp.tokenError ? escapeHtml(insp.tokenError) : 'No tokens.');
    $('pane-tokens').querySelector('.table-wrap').hidden = true;
  }

  // AST
  const astError = insp.ast?.error;
  const astText = astMode === 'dump' ? (insp.ast?.dump || '') : (insp.ast?.tree || insp.ast?.dump || '');
  const nodeCount = (insp.ast?.nodes || []).length;
  els.countAst.textContent = nodeCount ? String(nodeCount) : '';
  if (astError) {
    setEmpty('ast', true, escapeHtml(astError).replaceAll('\n', '<br/>'));
    els.astPre.hidden = true;
  } else if (astText) {
    els.astPre.textContent = astText;
    els.astPre.hidden = false;
    setEmpty('ast', false);
  } else {
    setEmpty('ast', true, 'No AST produced.');
    els.astPre.hidden = true;
  }
  $('pane-ast').querySelector('.ast-toolbar').hidden = !(astText || insp.ast?.dump);

  // Bytecode + code objects
  const codeObjects = insp.codeObjects || [];
  els.countBc.textContent = codeObjects.length ? String(codeObjects.length) : '';
  els.codeObjects.replaceChildren(...codeObjects.map(co => {
    const chip = document.createElement('span');
    chip.className = 'co-chip';
    const b = document.createElement('b');
    b.textContent = co.name || '<module>';
    chip.appendChild(b);
    chip.appendChild(document.createTextNode(
      ` · line ${co.firstLine} · args ${co.argcount} · locals ${co.nlocals} · stack ${co.stacksize} · ${co.bytecodeLength}B`));
    return chip;
  }));
  if (insp.compileError) {
    setEmpty('bytecode', true, escapeHtml(insp.compileError).replaceAll('\n', '<br/>'));
    els.bytecodePre.hidden = true;
  } else if (insp.bytecode) {
    els.bytecodePre.textContent = insp.bytecode;
    els.bytecodePre.hidden = false;
    setEmpty('bytecode', false);
  } else {
    setEmpty('bytecode', true, 'No bytecode produced.');
    els.bytecodePre.hidden = true;
  }

  // Disassembly
  if (insp.compileError) {
    setEmpty('disasm', true, escapeHtml(insp.compileError).replaceAll('\n', '<br/>'));
    els.disasmPre.hidden = true;
  } else if (insp.disassembly) {
    els.disasmPre.textContent = insp.disassembly;
    els.disasmPre.hidden = false;
    setEmpty('disasm', false);
  } else {
    setEmpty('disasm', true, 'No disassembly produced.');
    els.disasmPre.hidden = true;
  }
}

let astMode = 'tree';
document.querySelectorAll('.mini-btn[data-ast]').forEach(btn => {
  btn.addEventListener('click', () => {
    astMode = btn.dataset.ast;
    document.querySelectorAll('.mini-btn[data-ast]').forEach(b => b.classList.toggle('active', b === btn));
    if (lastInspection) renderInspection(lastInspection);
  });
});
let lastInspection = null;
const origRender = renderInspection;
renderInspection = result => { lastInspection = result; origRender(result); };

/* ---------------- packages ---------------- */
let pkgEls = new Map();

function renderPackages() {
  const list = engine.getAvailablePackages();
  els.packagesGrid.replaceChildren(...list.map(pkg => {
    const label = document.createElement('label');
    label.className = 'pkg';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = pkg.id;
    box.checked = pkg.status === 'loaded';
    box.disabled = pkg.status === 'loaded' || pkg.status === 'loading';
    const name = document.createElement('span');
    name.textContent = pkg.label;
    const state = document.createElement('span');
    state.className = `pkg-state ${pkg.status}`;
    state.textContent = pkg.status === 'loaded' ? 'READY' : pkg.status === 'loading' ? 'LOADING' : pkg.status === 'error' ? 'FAILED' : '';
    label.replaceChildren(box, name, state);
    pkgEls.set(pkg.id, { box, state });
    return label;
  }));
  const loaded = list.filter(p => p.status === 'loaded').map(p => p.label);
  els.pkgSummary.textContent = loaded.length ? `loaded: ${loaded.join(', ')}` : 'no packages loaded';
}

els.packagesBtn.addEventListener('click', () => {
  const opening = els.packagesPop.hidden;
  els.packagesPop.hidden = !opening;
  els.packagesBtn.setAttribute('aria-expanded', String(opening));
});
document.addEventListener('click', event => {
  if (!els.packagesPop.hidden &&
      !els.packagesPop.contains(event.target) &&
      !els.packagesBtn.contains(event.target)) {
    els.packagesPop.hidden = true;
    els.packagesBtn.setAttribute('aria-expanded', 'false');
  }
});

els.loadPackagesBtn.addEventListener('click', async () => {
  if (!ready || busy) { els.packagesNote.textContent = ready ? 'Engine busy.' : 'Engine is still starting.'; return; }
  const ids = [...pkgEls.entries()].filter(([, el]) => el.box.checked && !el.box.disabled).map(([id]) => id);
  if (!ids.length) { els.packagesNote.textContent = 'Nothing new selected.'; return; }
  els.packagesNote.textContent = 'Downloading wheels…';
  setBusy(true);
  renderPackages();
  try {
    const result = await engine.loadPackages(ids);
    renderPackages();
    const failed = result.packages.filter(p => !p.loaded);
    els.packagesNote.textContent = failed.length
      ? `Failed: ${failed.map(p => p.id).join(', ')}`
      : 'All selected packages are ready.';
  } catch (error) {
    els.packagesNote.textContent = error.message;
    renderPackages();
  } finally {
    setBusy(false);
  }
});

/* ---------------- helpers ---------------- */
function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

boot();
