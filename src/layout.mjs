// The dividers between the panels: drag (or use the arrow keys) to resize, double-click to reset.
// Sizes are percentages kept as CSS variables on the container, so the layout itself stays in the style sheet.

// handle: the divider element. axis: "x" (the divider moves left/right) or "y".
// The value is the size, in percent of the container, of the panel after the divider.
export function splitter(handle, container, { axis, variable, min, max, initial, onChange = () => {} }) {
  let value = initial;
  const apply = (next, done) => {
    value = Math.min(max, Math.max(min, next));
    container.style.setProperty(variable, value.toFixed(2));
    handle.setAttribute("aria-valuenow", String(Math.round(value)));
    onChange(value, done);
  };
  const fromPointer = (e) => {
    const box = container.getBoundingClientRect();
    return axis === "x" ? (box.right - e.clientX) / box.width * 100 : (box.bottom - e.clientY) / box.height * 100;
  };
  handle.setAttribute("aria-valuemin", String(min));
  handle.setAttribute("aria-valuemax", String(max));
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add(axis === "x" ? "resizing-x" : "resizing-y"); // keeps the cursor and stops text selection while dragging
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => { if (handle.hasPointerCapture(e.pointerId)) apply(fromPointer(e), false); });
  const end = (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing-x", "resizing-y");
    apply(value, true);
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => apply(initial, true));
  handle.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: axis === "x" ? 2 : 0, ArrowRight: axis === "x" ? -2 : 0, ArrowUp: axis === "y" ? 2 : 0, ArrowDown: axis === "y" ? -2 : 0 }[e.key];
    if (step) { apply(value + step, true); e.preventDefault(); }
  });
  apply(value, false);
  return { get value() { return value; }, set: (v) => apply(v, true) };
}
