// The key screen's picture: this HTML file, drawn to scale. Every cell is the same number of bytes, in the order in
// which they stand in the file, coloured by the part they belong to; the denser the data at that place, the fuller the
// colour (the build measures it: how far each stretch of the unpacked part could be compressed). The cells fill in as
// the browser reads the file.
//
// This is a script of its own that runs right after the page's markup and before the embedded parts, so that the
// picture is there from the first paint. It also puts the chosen theme on the page, before anything is painted.
(() => {
  const root = document.documentElement;
  // Light or dark: as chosen here before (kept with the panel sizes, src/store.mjs), else as the system is set
  try {
    const { theme } = JSON.parse(localStorage.getItem("unkernel-cc:layout") ?? "{}");
    if (theme === "light" || theme === "dark") root.dataset.theme = theme;
  } catch { /* no storage: the system's */ }

  const box = document.getElementById("map"), canvas = document.getElementById("map-cells"), labels = document.getElementById("map-labels");
  const parts = JSON.parse(document.getElementById("map-data").textContent); // [{ id, name, about, size, density: "0123..." }]
  const total = parts.reduce((n, part) => n + part.size, 0);
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const FILL_MS = 1100; // how long the whole file takes at least, however fast it is read
  const RAMP = [.56, .74, .88, 1]; // a cell's colour, by density
  let cols = 0, rows = 0, step = 0, cells = [], drawn = 0, front = 0, last = 0, frame = 0, everything = false;
  const arrived = new Set();

  // Lay the parts out: the cells of each, and a label at the start of its first full row.
  function layout() {
    const { width, height } = box.getBoundingClientRect();
    if (!width || !height) return;
    const scale = Math.min(devicePixelRatio || 1, 2);
    step = Math.max(11, Math.round(Math.sqrt(width * height / 2600)));
    cols = Math.ceil(width / step); rows = Math.ceil(height / step);
    canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
    canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
    canvas.getContext("2d").setTransform(scale, 0, 0, scale, 0, 0);
    const count = cols * rows;
    cells = [];
    let sum = 0;
    const starts = parts.map((part) => {
      const from = Math.round(sum / total * count); sum += part.size;
      const to = Math.round(sum / total * count);
      for (let i = from; i < to; i++) cells.push([part.id, Number(part.density[Math.floor((i - from) / (to - from) * part.density.length)] ?? 3)]);
      return from;
    });
    // Each label starts in the first row that is all its part's. Where the one above is still in the way (the first
    // parts are small), it goes beside that, or below it when there is no room.
    let free = 1, right = 0;
    for (const [i, el] of [...labels.children].entries()) {
      el.hidden = false;
      let row = Math.max(1, Math.ceil(starts[i] / cols)), left = step * 2;
      if (row < free) { if (right + step + el.offsetWidth < width - step) left = right + step; else row = free; }
      el.style.top = `${row * step}px`; el.style.left = `${left}px`;
      right = Math.ceil((left + el.offsetWidth) / step) * step;
      free = Math.max(free, row + Math.ceil((el.offsetHeight + step * .5) / step));
    }
    draw(true);
  }
  function draw(again) {
    const g = canvas.getContext("2d"), style = getComputedStyle(root);
    const colour = Object.fromEntries(parts.map((part) => [part.id, style.getPropertyValue(`--part-${part.id}`).trim() || "#888"]));
    const until = Math.min(cells.length, Math.round(front * cells.length)), side = step - 1.5;
    if (again) {
      g.clearRect(0, 0, canvas.width, canvas.height);
      drawn = 0;
      g.globalAlpha = .13;
      for (let i = until; i < cells.length; i++) { g.fillStyle = colour[cells[i][0]]; g.fillRect(i % cols * step, Math.floor(i / cols) * step, side, side); }
    }
    for (let i = drawn; i < until; i++) {
      const [id, density] = cells[i], x = i % cols * step, y = Math.floor(i / cols) * step;
      g.clearRect(x, y, side, side);
      g.globalAlpha = RAMP[density]; g.fillStyle = colour[id];
      g.fillRect(x, y, side, side);
    }
    drawn = until;
  }
  // How much of the file has been read: a part is there once the parser has gone past it. (early.mjs takes the first
  // ones out of the page again; it says so.)
  function read() {
    if (everything) return 1;
    let sum = 0;
    for (const { id, size } of parts) {
      if (!arrived.has(id) && (document.getElementById(id)?.nextSibling || (window.__early?.sent && id !== "disk"))) arrived.add(id);
      if (arrived.has(id)) sum += size;
    }
    return sum / total;
  }
  function tick(now) {
    const target = read(), dt = Math.min(50, now - (last || now)); last = now;
    front = calm ? target : Math.min(target, front + dt / FILL_MS);
    draw(false);
    frame = front < 1 && box.isConnected ? requestAnimationFrame(tick) : 0;
  }
  layout();
  frame = requestAnimationFrame(tick);
  new ResizeObserver(layout).observe(box);
  document.fonts?.ready.then(layout); // the labels have their width only now
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => draw(true));
  // done: the file has been read to its end (main.mjs runs); redraw: the theme has changed
  window.__map = { done() { everything = true; frame ||= requestAnimationFrame(tick); }, redraw() { if (cells.length) draw(true); } };
})();
