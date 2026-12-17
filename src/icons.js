const paths = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  image: 'M3 3h18v18H3z M3 17l5-5 4 4 3-3 6 6 M15.5 8.5h.01',
  manga: 'M3 3h18v18H3z M3 12h18 M11 3v9 M15 12v9',
  book: 'M12 6v15 M3 4h4a5 5 0 0 1 5 2 5 5 0 0 1 5-2h4v15h-4a5 5 0 0 0-5 2 5 5 0 0 0-5-2H3z',
  broken: 'M12 8v5m0 4h.01 M10.3 4.7 2.7 18a1.5 1.5 0 0 0 1.3 2.2h16a1.5 1.5 0 0 0 1.3-2.2L13.7 4.7a2 2 0 0 0-3.4 0z',
  tag: 'M20.5 13.5 13.5 20.5a2 2 0 0 1-2.8 0L3 12.8V3h9.8l7.7 7.7a2 2 0 0 1 0 2.8z M7.5 7.5h.01',
  folder: 'M3 8V5h6l2 2h10v13H3z',
  plus: 'M12 5v14 M5 12h14',
  settings: 'M4 7h16 M4 17h16 M8 4v6 M16 14v6',
  sync: 'M20 7a9 9 0 0 0-15-2L3 8 M3 3v5h5 M4 17a9 9 0 0 0 15 2l2-3 M21 21v-5h-5',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  search: 'M15.5 15.5 21 21 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  sun: 'M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5 M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  moon: 'M20 16A8.5 8.5 0 0 1 8 4a8.5 8.5 0 1 0 12 12z',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  user: 'M4 21v-2a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  close: 'M6 6l12 12 M18 6 6 18',
  left: 'm15 18-6-6 6-6', right: 'm9 18 6-6-6-6', up: 'm6 15 6-6 6 6', down: 'm6 9 6 6 6-6',
  first: 'M5 5v14 M16 18l-6-6 6-6', last: 'M19 5v14 M8 18l6-6-6-6',
  external: 'M13 5h6v6 M19 5l-8 8 M19 14v5H5V5h5',
  check: 'm5 12 4 4L19 6'
};

export function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  for (const [key, value] of Object.entries({viewBox: '0 0 24 24', width: 18, height: 18,
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true'})) {
    svg.setAttribute(key, value);
  }
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
