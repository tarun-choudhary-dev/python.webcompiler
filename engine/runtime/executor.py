"""Execute source in CPython without producing inspection artifacts.

Programs that call input() cannot run on the plain synchronous path: the
sandboxed worker has no stdin and the browser cannot block a worker while the
user types (SharedArrayBuffer is unavailable inside the opaque-origin sandbox).
For those programs the source is rewritten so every input() call awaits a host
round trip: input calls become `await __pylab_input__(...)`, functions that
(transitively) reach an input call become async, and the module body runs
inside an `async def __main__()`. Original statement nodes keep their line
numbers, so tracebacks and error lines still match the editor.
"""
import ast
import json
import linecache
import sys
import traceback

_INPUT_NAME = 'input'
_BRIDGE_NAME = '__pylab_input__'


def _pylab_make_executor():
    compile_source, execute, encode = compile, exec, json.dumps
    original_stdout, original_stderr, original_stdin = sys.stdout, sys.stderr, sys.stdin
    def run(source, filename, error_limit):
        result = {"error": "", "errorLine": 0, "errorKind": "", "diagnostic": ""}
        sys.stdout, sys.stderr, sys.stdin = original_stdout, original_stderr, original_stdin
        previous_source = linecache.cache.get(filename)
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
        try:
            code = compile_source(source, filename, 'exec', dont_inherit=True, optimize=0)
            namespace = {'__name__': '__main__', '__file__': filename, '__builtins__': __builtins__}
            execute(code, namespace, namespace)
        except BaseException as error:
            trace = error.__traceback__
            if trace is not None:
                trace = trace.tb_next
            result['error'] = _bounded_traceback(error, trace, error_limit)
            if isinstance(error, SyntaxError):
                result['errorKind'] = 'syntax'
                result['errorLine'] = error.lineno or 0
                result['diagnostic'] = _utf16_prefix(f"SYNTAX ERROR\n{error.__class__.__name__}: {error.msg} (line {error.lineno or '?'})", error_limit)[0]
            else:
                result['errorKind'] = 'runtime'
                cursor = trace
                while cursor is not None:
                    if cursor.tb_frame.f_code.co_filename == filename:
                        result['errorLine'] = cursor.tb_lineno
                    cursor = cursor.tb_next
        finally:
            if previous_source is None:
                linecache.cache.pop(filename, None)
            else:
                linecache.cache[filename] = previous_source
            sys.stdout, sys.stderr, sys.stdin = original_stdout, original_stderr, original_stdin
            original_stdout.flush()
            original_stderr.flush()
        return encode(result)

    return run


def _is_input_call(node):
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == _INPUT_NAME


def _calls_within(node, names):
    """Calls to any of `names` directly inside `node`, skipping nested scopes."""
    found = []
    def visit(current):
        for child in ast.iter_child_nodes(current):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                continue  # A nested scope runs later, on its own coloring.
            if isinstance(child, ast.Call) and isinstance(child.func, ast.Name) and child.func.id in names:
                found.append(child)
            visit(child)
    visit(node)
    return found


class _PylabInputTransformer:
    """Color every scope that can reach input() and rewrite it as async."""

    def __init__(self, filename):
        self.filename = filename
        self.colored = set()
        self.depth = 0  # >0 inside an async-capable scope, 0 at module/class level

    def transform(self, tree):
        definitions = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Lambda):
                for inner in ast.walk(node):
                    if _is_input_call(inner):
                        raise _input_syntax_error('input() is not supported inside a lambda', inner)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                definitions.setdefault(node.name, node)
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                for call in _calls_within(node, {_INPUT_NAME}):
                    raise _input_syntax_error('input() is not supported at class scope', call)
        self.colored = {
            name for name, definition in definitions.items()
            if _calls_within(definition, {_INPUT_NAME})
        }
        changed = True
        while changed:
            changed = False
            for name, definition in definitions.items():
                if name not in self.colored and _calls_within(definition, self.colored):
                    self.colored.add(name)
                    changed = True
        # The module body runs inside `async def __main__`, so it is async scope.
        return self._rewrite_children(tree, async_scope=True) or tree

    def _rewrite(self, node):
        if isinstance(node, ast.FunctionDef) and node.name in self.colored:
            node = ast.AsyncFunctionDef(
                name=node.name, args=node.args, body=node.body,
                decorator_list=node.decorator_list, returns=node.returns,
                type_comment=getattr(node, 'type_comment', None),
                type_params=getattr(node, 'type_params', []),
                lineno=node.lineno, col_offset=node.col_offset,
                end_lineno=node.end_lineno, end_col_offset=node.end_col_offset)
            self._rewrite_children(node, async_scope=True)
            return node
        if isinstance(node, (ast.AsyncFunctionDef,)):
            self._rewrite_children(node, async_scope=True)
            return node
        if isinstance(node, (ast.FunctionDef, ast.Lambda, ast.ClassDef)):
            self._rewrite_children(node, async_scope=False)
            return node
        if _is_input_call(node) and self.depth > 0:
            replacement = ast.Await(value=ast.Call(
                func=ast.Name(id=_BRIDGE_NAME, ctx=ast.Load()),
                args=node.args, keywords=node.keywords))
            node = ast.copy_location(replacement, node)
            self._rewrite_children(node, async_scope=True)
            return node
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in self.colored and self.depth > 0:
            self._rewrite_children(node, async_scope=self.depth > 0)
            return ast.copy_location(ast.Await(value=node), node)
        self._rewrite_children(node, async_scope=self.depth > 0)
        return node

    def _rewrite_children(self, node, async_scope):
        previous = self.depth
        self.depth = previous + 1 if async_scope else 0
        try:
            for child in ast.iter_child_nodes(node):
                replacement = self._rewrite(child)
                if replacement is not child:
                    _replace_child(node, child, replacement)
        finally:
            self.depth = previous


def _replace_child(parent, old, new):
    for field in parent._fields:
        value = getattr(parent, field, None)
        if value is old:
            setattr(parent, field, new)
            return
        if isinstance(value, list):
            for index, item in enumerate(value):
                if item is old:
                    value[index] = new
                    return


def _input_syntax_error(message, node):
    error = SyntaxError(message)
    error.lineno = getattr(node, 'lineno', 1)
    error.offset = getattr(node, 'col_offset', 0) + 1
    return error


def _pylab_compile_async(source, filename):
    tree = ast.parse(source, filename)
    tree = _PylabInputTransformer(filename).transform(tree)
    wrapper = ast.AsyncFunctionDef(
        name='__main__',
        args=ast.arguments(posonlyargs=[], args=[], vararg=None, kwonlyargs=[],
                           kw_defaults=[], kwarg=None, defaults=[]),
        body=tree.body or [ast.Pass(lineno=1, col_offset=0)],
        decorator_list=[], returns=None, type_params=[],
        lineno=1, col_offset=0)
    module = ast.Module(body=[wrapper], type_ignores=[])
    ast.fix_missing_locations(module)
    return compile(module, filename, 'exec', dont_inherit=True, optimize=0)


def _pylab_uses_input(source, filename):
    try:
        tree = ast.parse(source, filename)
    except BaseException:
        return False  # Invalid source follows the sync path, which reports the error.
    return any(_is_input_call(node) for node in ast.walk(tree))


def _pylab_make_async_executor():
    encode = json.dumps
    original_stdout, original_stderr, original_stdin = sys.stdout, sys.stderr, sys.stdin

    async def run(source, filename, error_limit, js_input):
        async def pylab_input(prompt=''):
            return await js_input(str(prompt))
        result = {"error": "", "errorLine": 0, "errorKind": "", "diagnostic": ""}
        sys.stdout, sys.stderr, sys.stdin = original_stdout, original_stderr, original_stdin
        previous_source = linecache.cache.get(filename)
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
        try:
            code = _pylab_compile_async(source, filename)
            namespace = {'__name__': '__main__', '__file__': filename, '__builtins__': __builtins__,
                         _BRIDGE_NAME: pylab_input}
            exec(code, namespace, namespace)
            await namespace['__main__']()
        except BaseException as error:
            trace = error.__traceback__
            if trace is not None:
                trace = trace.tb_next
            result['error'] = _bounded_traceback(error, trace, error_limit)
            if isinstance(error, SyntaxError):
                result['errorKind'] = 'syntax'
                result['errorLine'] = error.lineno or 0
                result['diagnostic'] = _utf16_prefix(f"SYNTAX ERROR\n{error.__class__.__name__}: {error.msg} (line {error.lineno or '?'})", error_limit)[0]
            else:
                result['errorKind'] = 'runtime'
                cursor = trace
                while cursor is not None:
                    if cursor.tb_frame.f_code.co_filename == filename:
                        result['errorLine'] = cursor.tb_lineno
                    cursor = cursor.tb_next
        finally:
            if previous_source is None:
                linecache.cache.pop(filename, None)
            else:
                linecache.cache[filename] = previous_source
            sys.stdout, sys.stderr, sys.stdin = original_stdout, original_stderr, original_stdin
            original_stdout.flush()
            original_stderr.flush()
        return encode(result)

    return run


def _utf16_prefix(value, limit):
    used = 0
    for index, character in enumerate(value):
        width = 2 if ord(character) > 0xffff else 1
        if used + width > limit:
            return value[:index], used
        used += width
    return value, used


def _bounded_traceback(error, trace, limit):
    parts, remaining = [], limit
    formatted = traceback.TracebackException(type(error), error, trace, limit=20)
    for part in formatted.format():
        if remaining <= 0:
            break
        piece, units = _utf16_prefix(part, remaining)
        parts.append(piece)
        remaining -= units
    return ''.join(parts)


_pylab_execute = _pylab_make_executor()
_pylab_execute_async = _pylab_make_async_executor()
