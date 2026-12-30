// Small stroke icons standing in for the SF Symbols the Mac app uses (16×16 grid)
const P = {
  folder: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>',
  terminal: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6.5 7 8.25 5 10M8.5 10.5h2.5"/>',
  terminalFill: '<rect x="2" y="3" width="12" height="10" rx="1.5" fill="currentColor"/><path d="M5 6.5 7 8.25 5 10M8.5 10.5h2.5" stroke="var(--card)"/>',
  arrowLeft: '<path d="M13 8H3.5M7 4 3 8l4 4"/>',
  arrowUpRight: '<path d="M5 11 11 5M6 5h5v5"/>',
  arrowDownLeft: '<path d="M11 5 5 11M10 11H5V6"/>',
  arrowDown: '<path d="M8 3v10M4 9l4 4 4-4"/>',
  chevronRight: '<path d="M6 3.5 10.5 8 6 12.5"/>',
  chevronDown: '<path d="M3.5 6 8 10.5 12.5 6"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  minus: '<path d="M3 8h10"/>',
  fit: '<path d="M3 7V3h4M13 9v4H9M3 3l4 4M13 13 9 9"/>',
  stack: '<path d="M8 2.5 14 5.5 8 8.5 2 5.5zM2 8.5l6 3 6-3M2 11.5l6 3 6-3"/>',
  stackFill: '<path d="M8 2.5 14 5.5 8 8.5 2 5.5z" fill="currentColor"/><path d="M2 8.5l6 3 6-3M2 11.5l6 3 6-3"/>',
  graph: '<circle cx="4" cy="11.5" r="1.6"/><circle cx="12" cy="11.5" r="1.6"/><circle cx="8" cy="4" r="1.6"/><path d="M7.2 5.4 4.8 10M8.8 5.4l2.4 4.6M5.6 11.5h4.8" stroke-dasharray="1.2 1.4"/>',
  check: '<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>',
  checkCircle: '<circle cx="8" cy="8" r="6.2" fill="currentColor" stroke="none"/><path d="M5.2 8.2 7.2 10.2 10.8 6" stroke="var(--panel)"/>',
  clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.6"/>',
  circleDotted: '<circle cx="8" cy="8" r="5.6" stroke-dasharray="1.4 2"/>',
  circleDashed: '<circle cx="8" cy="8" r="5.6" stroke-dasharray="3 2.2"/>',
  circle: '<circle cx="8" cy="8" r="5.6"/>',
  warnCircle: '<circle cx="8" cy="8" r="6.2" fill="currentColor" stroke="none"/><path d="M8 4.8v3.8M8 10.8v.4" stroke="var(--panel)" stroke-width="1.8"/>',
  warn: '<path d="M8 2.5 14.2 13H1.8z" fill="currentColor" stroke="none"/><path d="M8 6.5v3M8 11.2v.3" stroke="var(--panel)" stroke-width="1.6"/>',
  doc: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M6 8h4M6 10.5h4"/>',
  plusMinus: '<path d="M3 5h5M5.5 2.5v5M8 13.5 13 2.5M9 11h5"/>',
  textLines: '<path d="M3 4h10M3 7h10M3 10h7M3 13h9"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  sidebarRight: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M9.5 3v10"/>',
  moon: '<path d="M12.5 9.6A5 5 0 0 1 6.4 3.5a5 5 0 1 0 6.1 6.1z"/>',
  reload: '<path d="M13 8a5 5 0 1 1-1.5-3.6M13 3v3h-3"/>',
  textPlus: '<path d="M2.5 4h7M2.5 7h7M2.5 10h4.5M12 8.5v5M9.5 11h5"/>',
};

export function icon(name, cls = "") {
  return `<svg class="icon ${cls}" viewBox="0 0 16 16" aria-hidden="true">${P[name] ?? ""}</svg>`;
}
