// One tooltip for the whole page, for anything that carries data-tip="...". It is placed by hand (below the
// element, or above when there is no room) because the panels clip what sticks out of them.
export function tooltips(root = document) {
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.append(tip);
  let target = null, timer = 0;
  const hide = () => {
    clearTimeout(timer);
    target = null;
    tip.classList.remove("on");
    tip.hidden = true;
  };
  const show = (el) => {
    const text = el.dataset.tip;
    if (!text || !el.isConnected) return hide();
    tip.textContent = text;
    tip.hidden = false;
    const box = el.getBoundingClientRect(), own = tip.getBoundingClientRect(), gap = 8, edge = 8;
    const left = Math.min(Math.max(edge, box.left + box.width / 2 - own.width / 2), innerWidth - own.width - edge);
    const below = box.bottom + gap;
    const top = below + own.height + edge <= innerHeight ? below : box.top - gap - own.height;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(Math.max(edge, top))}px`;
    requestAnimationFrame(() => { if (target === el) tip.classList.add("on"); });
  };
  const aim = (el, delay) => {
    if (el === target) return;
    hide();
    if (!el) return;
    target = el;
    timer = setTimeout(() => show(el), delay);
  };
  root.addEventListener("pointerover", (e) => { if (e.pointerType !== "touch") aim(e.target.closest?.("[data-tip]") ?? null, 450); });
  root.addEventListener("pointerdown", hide, true);
  root.addEventListener("focusin", (e) => { const el = e.target.closest?.("[data-tip]"); if (el?.matches(":focus-visible")) aim(el, 120); });
  root.addEventListener("focusout", hide);
  root.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  root.addEventListener("scroll", hide, true);
  addEventListener("blur", hide);
  return { hide };
}
