// The page's icons: line drawings on a 24 x 24 grid. scripts/build.mjs turns them into style rules, one mask per
// icon, so that an icon is an empty element that takes the colour of the text around it:
//   <i class="i i-upload"></i>
// (A mask is painted, not laid out as a document of its own: thousands of file rows cost nothing extra.)
export const ICONS = {
  "chevron-right": '<path d="M9 6l6 6-6 6"/>',
  "chevron-left": '<path d="M15 6l-6 6 6 6"/>',
  "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  folder: '<path d="M3 7.2A2.2 2.2 0 0 1 5.2 5h3.6c.6 0 1.2.3 1.6.7l1.2 1.3c.4.4 1 .7 1.6.7h5.6A2.2 2.2 0 0 1 21 9.9v7.9a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8z"/>',
  "folder-open": '<path d="M3 14.5V7.2A2.2 2.2 0 0 1 5.2 5h3.6c.6 0 1.2.3 1.6.7l1.2 1.3c.4.4 1 .7 1.6.7h4.6A2.2 2.2 0 0 1 20 9.9v.6"/><path d="M2.9 17.9l2.2-6.4a1.5 1.5 0 0 1 1.4-1h14a1.2 1.2 0 0 1 1.1 1.6l-2.2 6.4a2.2 2.2 0 0 1-2.1 1.5H4.6a1.8 1.8 0 0 1-1.7-2.1z"/>',
  file: '<path d="M13.5 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8.5z"/><path d="M13.5 3v3.3a2.2 2.2 0 0 0 2.2 2.2H19"/>',
  "file-text": '<path d="M13.5 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8.5z"/><path d="M13.5 3v3.3a2.2 2.2 0 0 0 2.2 2.2H19M9 13h6M9 16.5h4"/>',
  "file-code": '<path d="M13.5 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8.5z"/><path d="M13.5 3v3.3a2.2 2.2 0 0 0 2.2 2.2H19M10.3 12.4l-2 2 2 2M13.7 12.4l2 2-2 2"/>',
  "file-data": '<path d="M13.5 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8.5z"/><path d="M13.5 3v3.3a2.2 2.2 0 0 0 2.2 2.2H19M9 12.8h2M13.4 12.8H15M9 16.4h2M13.4 16.4H15"/>',
  image: '<rect x="3.5" y="5" width="17" height="14" rx="2.2"/><circle cx="8.7" cy="9.8" r="1.4"/><path d="M20.5 15.2l-4-4a1.5 1.5 0 0 0-2.1 0L7 18.6"/>',
  upload: '<path d="M12 15.5V4M7.5 8.5L12 4l4.5 4.5M4.5 15.5v2.3a2.2 2.2 0 0 0 2.2 2.2h10.6a2.2 2.2 0 0 0 2.2-2.2v-2.3"/>',
  download: '<path d="M12 4v11.5M7.5 11l4.5 4.5 4.5-4.5M4.5 15.5v2.3a2.2 2.2 0 0 0 2.2 2.2h10.6a2.2 2.2 0 0 0 2.2-2.2v-2.3"/>',
  trash: '<path d="M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 11a2.2 2.2 0 0 0 2.2 2h5a2.2 2.2 0 0 0 2.2-2l.8-11M10 11v5M14 11v5"/>',
  copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.2"/><path d="M5.5 15.5h-.3A2.2 2.2 0 0 1 3 13.3V5.2A2.2 2.2 0 0 1 5.2 3h8.1a2.2 2.2 0 0 1 2.2 2.2v.3"/>',
  panel: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>',
  contrast: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17M12 7h4.6M12 10.4h7.8M12 13.8h7.8M12 17.2h4.4"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.2M12 7.8h.01"/>',
  link: '<path d="M10.5 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-.8.8M13.5 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l.8-.8"/>',
};

// The style rules: a custom property with the drawing for each icon, and a class that selects it.
export function iconsCss(icons = ICONS) {
  const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const names = Object.keys(icons);
  return `:root{${names.map((n) => `--i-${n}:url("data:image/svg+xml,${encodeURIComponent(svg(icons[n]))}")`).join(";")}}\n`
    + names.map((n) => `.i-${n}{--icon:var(--i-${n})}`).join("") + "\n";
}

// The icon for a file in the work folder, from its name: [icon, kind]. The kind picks the colour (style.css).
const KINDS = {
  code: "py js mjs cjs ts tsx jsx c h cc cpp hpp go rs java kt swift rb php pl lua sh bash zsh fish sql html htm css scss vue svelte",
  data: "json jsonl yaml yml toml ini cfg conf env xml csv tsv lock",
  text: "md markdown txt rst log",
  image: "png jpg jpeg gif webp svg ico bmp",
};
const KIND_OF = new Map(Object.entries(KINDS).flatMap(([kind, list]) => list.split(" ").map((ext) => [ext, kind])));
const ICON_OF = { code: "file-code", data: "file-data", text: "file-text", image: "image", other: "file" };
export function fileIcon(name) {
  const dot = name.lastIndexOf(".");
  const kind = (dot > 0 ? KIND_OF.get(name.slice(dot + 1).toLowerCase()) : undefined) ?? (/^(Makefile|Dockerfile|README|LICENSE)$/i.test(name) ? "text" : "other");
  return [ICON_OF[kind], kind];
}
