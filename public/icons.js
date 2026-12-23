// Свой набор значков Astra: линии на сетке 24×24.
const PATHS = {
  hash: 'M9.500 4 7.500 20M16.500 4l-2 16M4.500 9h16M3.500 15h16',
  speaker: 'M4 9.500v5h3.500L12.500 19V5L7.500 9.500zM16 9.200a4 4 0 0 1 0 5.600M18.600 6.600a7.600 7.600 0 0 1 0 10.800',
  chevron: 'm7 10 5 5 5-5',
  plus: 'M12 5v14M5 12h14',
  gear: 'M4 7h9M19 7h1M4 17h1M11 17h9M13.400 7a2.600 2.600 0 1 0 5.200 0 2.600 2.600 0 1 0-5.200 0M5.400 17a2.600 2.600 0 1 0 5.200 0 2.600 2.600 0 1 0-5.200 0',
  edit: 'm5 16-.8 3.800L8 19 19 8l-3-3zM13.500 7.500l3 3',
  invite: 'M14 19c0-3-2.200-5-5.500-5S3 16 3 19M12 7.500a3.500 3.500 0 1 1-7 0 3.500 3.500 0 1 1 7 0M18.500 8v6M15.500 11h6',
  members: 'M15 19c0-3-2.200-5-5.500-5S4 16 4 19M13 7.500a3.500 3.500 0 1 1-7 0 3.500 3.500 0 1 1 7 0M16 4.500a3.300 3.300 0 0 1 0 6.200M17.500 14.300c2 .7 3 2.500 3 4.700',
  mic: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3M5.500 11a6.500 6.500 0 0 0 13 0M12 17.500V21M9 21h6',
  sound: 'M4 15v-2a8 8 0 0 1 16 0v2M4 15.500a2 2 0 0 1 4 0V18a2 2 0 0 1-4 0zM16 15.500a2 2 0 0 1 4 0V18a2 2 0 0 1-4 0z',
  reply: 'M10 6 4.500 11.500 10 17M5 11.500h8.500a6 6 0 0 1 6 6V19',
  user: 'M18.500 20c0-3.600-2.600-6-6.500-6s-6.500 2.400-6.500 6M16 7.500a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  bell: 'M6 16.500V11a6 6 0 0 1 12 0v5.500l1.500 1.500h-15zM10 20.500h4',
  palette: 'M12 3.500a8.500 8.500 0 0 0 0 17c1.700 0 2.200-1 1.800-2.200-.5-1.600.4-2.800 2-2.800H18c1.600 0 2.500-1.300 2.500-3.500 0-4.700-3.800-8.500-8.500-8.500M8 12.500v.01M9.500 8.500v.01M14 8v.01M16.800 11v.01',
  globe: 'M3.500 12a8.500 8.500 0 1 0 17 0 8.500 8.500 0 1 0-17 0M3.500 12h17M12 3.500c5 5 5 12 0 17M12 3.500c-5 5-5 12 0 17',
  exit: 'M13.500 5H5.500v14h8M10 12h10M16.500 8.500 20 12l-3.500 3.500',
  slash: 'M4 4l16 16',
  screen: 'M4 5h16v11H4zM9 20h6M12 16v4M9.500 11 12 8.500 14.500 11M12 8.700V13',
  leave: 'M3 14.500c4.500-5 13.500-5 18 0l-2.200 2.300-3.600-1.600-.4-2.700a11 11 0 0 0-5.600 0l-.4 2.700-3.600 1.600z',
  signal: 'M5 19v-3M10 19v-7M15 19V9M20 19V5',
  smile: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M8.500 14.500c1.800 2.300 5.200 2.300 7 0M9 9.500v.01M15 9.500v.01',
  trash: 'M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.300 10.500v5.500M13.700 10.500v5.500',
  send: 'M5 12 4 4.500 20.500 12 4 19.500zM5 12h7',
  menu: 'M4 7h16M4 12h16M4 17h16',
  crown: 'M4 17.500h16L21 8l-5 3.500L12 5.500 8 11.500 3 8z',
  close: 'm6 6 12 12M18 6 6 18',
  full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
};

const NS = 'http://www.w3.org/2000/svg';
export function icon(...names) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('i');
  for (const name of names) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', PATHS[name]);
    svg.append(path);
  }
  return svg;
}
export function fillIcons(root = document) {
  for (const node of root.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
}
export function button(name, label, props = {}, ...more) {
  const b = Object.assign(document.createElement('button'), { className: 'icon', title: label, ariaLabel: label, ...props });
  b.append(icon(...[name].flat()), ...more);
  return b;
}
