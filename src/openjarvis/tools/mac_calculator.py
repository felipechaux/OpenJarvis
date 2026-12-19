"""Approved arithmetic in Apple's Calculator. No shell input, clipboard or screenshots."""

from __future__ import annotations

import ctypes as ct
import re
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path

from openjarvis.core.types import ToolResult
from openjarvis.tools._stubs import turn_control

_APP = Path("/System/Applications/Calculator.app")
_NUMBER = r"[0-9]{1,12}(?:[.,][0-9]{1,8})?"
_OPERATION = re.compile(rf"({_NUMBER})\s*([+*/×÷−x-]|m[aá]s|menos|por|entre)\s*({_NUMBER})")
_OP = {"más": "+", "mas": "+", "menos": "-", "por": "*", "entre": "/",
       "×": "*", "x": "*", "÷": "/", "−": "-"}
_LABELS = {
    "+": ("add", "sumar", "más", "+"),
    "-": ("subtract", "restar", "−", "-"),
    "*": ("multiply", "multiplicar", "×"),
    "/": ("divide", "dividir", "÷"),
    "=": ("equals", "es igual a", "igual", "="),
    ".": ("decimal", "point", "coma", ".", ","),
    "AC": ("allclear", "all clear", "borrar todo", "ac"),
}
for _digit, _word in enumerate("zero one two three four five six seven eight nine".split()):
    _LABELS[str(_digit)] = (str(_digit), _word)


def expression(text: str) -> str | None:
    """Only a pair of nonnegative operands and one binary operator."""
    match = _OPERATION.fullmatch(text.strip().lower().rstrip("=").strip())
    if not match:
        return None
    a, op, b = match.groups()
    return f"{a} {_OP.get(op, op)} {b}".replace(",", ".")


def calculator_request(task: str) -> str | None:
    """Match only complete, explicit Calculator instructions in ordinary chat."""
    task = task.lower().strip().rstrip(".!?")
    app = r"(?:la )?(?:calculadora|calculator)(?: de (?:mac|apple|macos))?"
    front = re.fullmatch(
        rf"(?:(?:abre|usa|en|usar|abrir) ){app}[:,]? (?:y |para )?(.+)", task
    )
    back = re.fullmatch(rf"(.+?) (?:en|con|usando) {app}", task)
    match = front or back
    if not match:
        return None
    body = match[1]
    add = re.fullmatch(rf"(?:suma|sumar) ({_NUMBER}) y ({_NUMBER})", body)
    if add:
        return expression(f"{add[1]}+{add[2]}")
    return expression(re.sub(r"^(?:calcula|calcular|suma|sumar|haz|escribe) ", "", body))


class CalculatorError(RuntimeError):
    pass


def _check_cancelled():
    control = turn_control.get()
    if control and control.cancelled.is_set():
        raise CalculatorError("Operación cancelada.")


class _Accessibility:
    """Small, scoped binding to the AX APIs, absent from pyobjc-framework-Quartz."""

    def __init__(self, stack: ExitStack):
        self.stack = stack
        self.cf = ct.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self.ax = ct.CDLL(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )
        ptr = ct.c_void_p
        for lib, name, result, args in (
            (self.cf, "CFRelease", None, [ptr]),
            (self.cf, "CFStringCreateWithCString", ptr, [ptr, ct.c_char_p, ct.c_uint32]),
            (self.cf, "CFGetTypeID", ct.c_ulong, [ptr]),
            (self.cf, "CFStringGetTypeID", ct.c_ulong, []),
            (self.cf, "CFArrayGetTypeID", ct.c_ulong, []),
            (self.cf, "CFArrayGetCount", ct.c_long, [ptr]),
            (self.cf, "CFArrayGetValueAtIndex", ptr, [ptr, ct.c_long]),
            (self.cf, "CFStringGetCString", ct.c_bool, [ptr, ptr, ct.c_long, ct.c_uint32]),
            (self.ax, "AXUIElementCreateApplication", ptr, [ct.c_int]),
            (self.ax, "AXUIElementCopyAttributeValue", ct.c_int, [ptr, ptr, ct.POINTER(ptr)]),
            (self.ax, "AXUIElementPerformAction", ct.c_int, [ptr, ptr]),
        ):
            fn = getattr(lib, name)
            fn.restype, fn.argtypes = result, args
        self.names = {}

    def own(self, obj):
        if obj:
            self.stack.callback(self.cf.CFRelease, obj)
        return obj

    def name(self, key):
        if key not in self.names:
            self.names[key] = self.own(
                self.cf.CFStringCreateWithCString(None, key.encode(), 0x08000100)
            )
        return self.names[key]

    def attr(self, item, key):
        result = ct.c_void_p()
        if item and not self.ax.AXUIElementCopyAttributeValue(
            item, self.name(key), ct.byref(result)
        ):
            return self.own(result.value)
        return None

    def text(self, item, key):
        ref = self.attr(item, key)
        buf = ct.create_string_buffer(512)
        if (ref and self.cf.CFGetTypeID(ref) == self.cf.CFStringGetTypeID()
                and self.cf.CFStringGetCString(ref, buf, len(buf), 0x08000100)):
            return buf.value.decode()
        return ""

    def nodes(self, root):
        todo = [root]
        for _ in range(180):
            if not todo:
                break
            node = todo.pop()
            yield node
            children = self.attr(node, "AXChildren")
            if children and self.cf.CFGetTypeID(children) == self.cf.CFArrayGetTypeID():
                for i in range(min(80, self.cf.CFArrayGetCount(children))):
                    todo.append(self.cf.CFArrayGetValueAtIndex(children, i))

    def press(self, button):
        _check_cancelled()
        if self.ax.AXUIElementPerformAction(button, self.name("AXPress")):
            raise CalculatorError("Calculadora dejó de responder. Verifica la operación.")
        time.sleep(0.055)


def _display(ax, window):
    for node in ax.nodes(window):
        identifier = ax.text(node, "AXIdentifier")
        if identifier.startswith("StandardInputView"):
            if ";value:" in identifier:
                return identifier.split(";value:", 1)[1].strip()
            for child in ax.nodes(node):
                value = ax.text(child, "AXValue")
                if value:
                    return value.strip()
    return ""


def _calculate(formula: str) -> str:
    from AppKit import NSRunningApplication

    from openjarvis.tools.computer_mcp import _require_input_permission

    _check_cancelled()
    _require_input_permission()
    subprocess.run(["/usr/bin/open", str(_APP)], check=True, timeout=5, capture_output=True)
    for _ in range(25):
        _check_cancelled()
        apps = NSRunningApplication.runningApplicationsWithBundleIdentifier_(
            "com.apple.calculator"
        )
        actual = next((app for app in apps if app.bundleURL()
                       and Path(str(app.bundleURL().path())).resolve() == _APP.resolve()), None)
        if actual:
            with ExitStack() as stack:
                ax = _Accessibility(stack)
                root = ax.own(ax.ax.AXUIElementCreateApplication(actual.processIdentifier()))
                window = ax.attr(root, "AXFocusedWindow") or ax.attr(root, "AXMainWindow")
                if window:
                    buttons = {}
                    for node in ax.nodes(window):
                        if ax.text(node, "AXRole") != "AXButton":
                            continue
                        for attr in ("AXIdentifier", "AXDescription", "AXTitle"):
                            label = ax.text(node, attr).strip().casefold()
                            if label:
                                buttons[label] = node
                    if buttons:
                        return _press_formula(ax, window, buttons, formula)
        time.sleep(0.1)
    raise CalculatorError("No pude acceder al teclado de Calculadora. Revisa Accesibilidad.")


def _press_formula(ax, window, buttons, formula):
    sequence = ["AC", *formula.replace(" ", ""), "="]
    targets = []
    for symbol in sequence:
        target = next((buttons[k] for k in _LABELS[symbol] if k in buttons), None)
        if not target:
            raise CalculatorError("Cambia Calculadora al modo básico y vuelve a intentarlo.")
        targets.append(target)
    for target in targets[:-1]:
        ax.press(target)
    before = _display(ax, window)
    ax.press(targets[-1])
    for _ in range(8):
        _check_cancelled()
        result = _display(ax, window)
        if result != before and re.fullmatch(r"[−-]?[0-9][0-9.,’' \u00a0\u202f]*", result):
            return result
        time.sleep(0.08)
    raise CalculatorError("No pude comprobar el resultado en Calculadora. Revisa su pantalla.")


def calculate(value: str) -> ToolResult:
    formula = expression(value)
    if not formula:
        return ToolResult("calculator", "Pide una operación simple, por ejemplo 17 + 25.", False)
    try:
        result = _calculate(formula)
    except (OSError, RuntimeError, subprocess.SubprocessError, ImportError) as exc:
        if isinstance(exc, CalculatorError):
            detail = str(exc)
        elif "Accessibility" in str(exc):
            detail = "Falta Accesibilidad para esta copia de OpenJarvis. Revísala en Privacidad y seguridad."
        else:
            detail = "No pude controlar Calculadora en este Mac."
        return ToolResult("calculator", detail, False)
    return ToolResult("calculator", f"Calculadora muestra {result}.", True)
