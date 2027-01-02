const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = Object.freeze({
  select: [
    ['path', { d: 'M5 3l14 7-6 2-2 6L5 3z' }],
  ],
  hand: [
    ['path', { d: 'M18 11V6a2 2 0 0 0-4 0v4' }],
    ['path', { d: 'M14 10V4a2 2 0 0 0-4 0v6' }],
    ['path', { d: 'M10 10.5V6a2 2 0 0 0-4 0v8' }],
    ['path', { d: 'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15' }],
  ],
  pen: [
    ['path', { d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }],
    ['path', { d: 'm15 5 4 4' }],
  ],
  eraser: [
    ['path', { d: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21' }],
    ['path', { d: 'M22 21H7' }],
    ['path', { d: 'm5 11 9 9' }],
  ],
  rect: [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }],
  ],
  ellipse: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
  ],
  diamond: [
    ['polygon', { points: '12 2.5 21.5 12 12 21.5 2.5 12' }],
  ],
  line: [
    ['line', { x1: '4', y1: '20', x2: '20', y2: '4' }],
  ],
  arrow: [
    ['line', { x1: '5', y1: '19', x2: '19', y2: '5' }],
    ['polyline', { points: '9 5 19 5 19 15' }],
  ],
  text: [
    ['polyline', { points: '4 7 4 4 20 4 20 7' }],
    ['line', { x1: '9', y1: '20', x2: '15', y2: '20' }],
    ['line', { x1: '12', y1: '4', x2: '12', y2: '20' }],
  ],
  sticky: [
    ['path', { d: 'M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z' }],
    ['path', { d: 'M15 3v6h6' }],
  ],
  undo: [
    ['path', { d: 'M3 7v6h6' }],
    ['path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }],
  ],
  redo: [
    ['path', { d: 'M21 7v6h-6' }],
    ['path', { d: 'M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13' }],
  ],
  minus: [
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  plus: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  sliders: [
    ['line', { x1: '4', y1: '21', x2: '4', y2: '14' }],
    ['line', { x1: '4', y1: '10', x2: '4', y2: '3' }],
    ['line', { x1: '12', y1: '21', x2: '12', y2: '12' }],
    ['line', { x1: '12', y1: '8', x2: '12', y2: '3' }],
    ['line', { x1: '20', y1: '21', x2: '20', y2: '16' }],
    ['line', { x1: '20', y1: '12', x2: '20', y2: '3' }],
    ['line', { x1: '1', y1: '14', x2: '7', y2: '14' }],
    ['line', { x1: '9', y1: '8', x2: '15', y2: '8' }],
    ['line', { x1: '17', y1: '16', x2: '23', y2: '16' }],
  ],
  share: [
    ['circle', { cx: '18', cy: '5', r: '3' }],
    ['circle', { cx: '6', cy: '12', r: '3' }],
    ['circle', { cx: '18', cy: '19', r: '3' }],
    ['line', { x1: '8.59', y1: '13.51', x2: '15.42', y2: '17.49' }],
    ['line', { x1: '15.41', y1: '6.51', x2: '8.59', y2: '10.49' }],
  ],
  close: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '17 8 12 3 7 8' }],
    ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }],
  ],
  trash: [
    ['polyline', { points: '3 6 5 6 21 6' }],
    ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
    ['path', { d: 'M10 11v6' }],
    ['path', { d: 'M14 11v6' }],
    ['path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }],
  ],
  image: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
    ['polyline', { points: '21 15 16 10 5 21' }],
  ],
  fileJson: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['line', { x1: '8', y1: '13', x2: '16', y2: '13' }],
    ['line', { x1: '8', y1: '17', x2: '13', y2: '17' }],
  ],
  folder: [
    ['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }],
  ],
  check: [
    ['polyline', { points: '20 6 9 17 4 12' }],
  ],
  alertTriangle: [
    ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
    ['line', { x1: '12', y1: '9', x2: '12', y2: '13' }],
    ['line', { x1: '12', y1: '17', x2: '12.01', y2: '17' }],
  ],
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z' }],
  ],
  keyboard: [
    ['rect', { x: '2', y: '5', width: '20', height: '14', rx: '2' }],
    ['line', { x1: '6', y1: '9', x2: '6.01', y2: '9' }],
    ['line', { x1: '10', y1: '9', x2: '10.01', y2: '9' }],
    ['line', { x1: '14', y1: '9', x2: '14.01', y2: '9' }],
    ['line', { x1: '18', y1: '9', x2: '18.01', y2: '9' }],
    ['line', { x1: '7', y1: '13', x2: '7.01', y2: '13' }],
    ['line', { x1: '11', y1: '13', x2: '11.01', y2: '13' }],
    ['line', { x1: '15', y1: '13', x2: '15.01', y2: '13' }],
    ['line', { x1: '8', y1: '16', x2: '16', y2: '16' }],
  ],
  layersUp: [
    ['polyline', { points: '18 15 12 9 6 15' }],
    ['line', { x1: '6', y1: '5', x2: '18', y2: '5' }],
  ],
  layersDown: [
    ['polyline', { points: '6 9 12 15 18 9' }],
    ['line', { x1: '6', y1: '19', x2: '18', y2: '19' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['line', { x1: '20', y1: '20', x2: '16.2', y2: '16.2' }],
  ],
  help: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M9.2 9a3 3 0 0 1 5.6 1c0 1.8-2.8 2.2-2.8 4' }],
    ['line', { x1: '12', y1: '17', x2: '12.01', y2: '17' }],
  ],
  frame: [
    ['line', { x1: '7', y1: '3', x2: '7', y2: '21' }],
    ['line', { x1: '17', y1: '3', x2: '17', y2: '21' }],
    ['line', { x1: '3', y1: '7', x2: '21', y2: '7' }],
    ['line', { x1: '3', y1: '17', x2: '21', y2: '17' }],
  ],
  lock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ],
  unlock: [
    ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.7-1.5' }],
  ],
  map: [
    ['polygon', { points: '3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21' }],
    ['line', { x1: '9', y1: '3', x2: '9', y2: '18' }],
    ['line', { x1: '15', y1: '6', x2: '15', y2: '21' }],
  ],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  wifiOff: [
    ['line', { x1: '2', y1: '2', x2: '22', y2: '22' }],
    ['path', { d: 'M8.5 16.5a5 5 0 0 1 7 0' }],
    ['path', { d: 'M5 13a10 10 0 0 1 5.17-2.69' }],
    ['path', { d: 'M19 13a10 10 0 0 0-2.16-1.7' }],
    ['line', { x1: '12', y1: '20', x2: '12.01', y2: '20' }],
  ],
  installApp: [
    ['rect', { x: '5', y: '2', width: '14', height: '20', rx: '2' }],
    ['path', { d: 'M12 7v7' }],
    ['polyline', { points: '9 11 12 14 15 11' }],
    ['line', { x1: '12', y1: '18', x2: '12.01', y2: '18' }],
  ],
  laser: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['circle', { cx: '12', cy: '12', r: '7.5' }],
    ['line', { x1: '12', y1: '2', x2: '12', y2: '4.5' }],
    ['line', { x1: '12', y1: '19.5', x2: '12', y2: '22' }],
    ['line', { x1: '2', y1: '12', x2: '4.5', y2: '12' }],
    ['line', { x1: '19.5', y1: '12', x2: '22', y2: '12' }],
  ],
  play: [
    ['polygon', { points: '6 4 20 12 6 20 6 4' }],
  ],
  chevronLeft: [
    ['polyline', { points: '15 18 9 12 15 6' }],
  ],
  chevronRight: [
    ['polyline', { points: '9 18 15 12 9 6' }],
  ],
  mermaid: [
    ['rect', { x: '3', y: '4', width: '7', height: '6', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '6', rx: '1.5' }],
    ['path', { d: 'M10 7h3a2 2 0 0 1 2 2v5' }],
    ['polyline', { points: '13 12 15 14 17 12' }],
  ],
  group: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1' }],
  ],
  ungroup: [
    ['rect', { x: '3', y: '3', width: '8', height: '8', rx: '1' }],
    ['rect', { x: '13', y: '13', width: '8', height: '8', rx: '1' }],
    ['line', { x1: '3', y1: '21', x2: '21', y2: '3', 'stroke-dasharray': '2 3' }],
  ],
  eye: [
    ['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z' }],
    ['circle', { cx: '12', cy: '12', r: '3' }],
  ],
  spotlight: [
    ['circle', { cx: '12', cy: '12', r: '2.5' }],
    ['path', { d: 'M16.24 7.76a6 6 0 0 1 0 8.49' }],
    ['path', { d: 'M7.76 16.24a6 6 0 0 1 0-8.49' }],
    ['path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }],
    ['path', { d: 'M4.93 19.07a10 10 0 0 1 0-14.14' }],
  ],
  templates: [
    ['rect', { x: '3', y: '3', width: '18', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '8', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['line', { x1: '12', y1: '2', x2: '12', y2: '4' }],
    ['line', { x1: '12', y1: '20', x2: '12', y2: '22' }],
    ['line', { x1: '4.93', y1: '4.93', x2: '6.34', y2: '6.34' }],
    ['line', { x1: '17.66', y1: '17.66', x2: '19.07', y2: '19.07' }],
    ['line', { x1: '2', y1: '12', x2: '4', y2: '12' }],
    ['line', { x1: '20', y1: '12', x2: '22', y2: '12' }],
    ['line', { x1: '6.34', y1: '17.66', x2: '4.93', y2: '19.07' }],
    ['line', { x1: '19.07', y1: '4.93', x2: '17.66', y2: '6.34' }],
  ],
  moon: [
    ['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }],
  ],
  command: [
    ['path', { d: 'M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3' }],
  ],
  layerStepUp: [
    ['polyline', { points: '17 14 12 9 7 14' }],
  ],
  layerStepDown: [
    ['polyline', { points: '7 10 12 15 17 10' }],
  ],
  alignLeft: [
    ['line', { x1: '4', y1: '4', x2: '4', y2: '20' }],
    ['rect', { x: '8', y: '6', width: '12', height: '4', rx: '1' }],
    ['rect', { x: '8', y: '14', width: '8', height: '4', rx: '1' }],
  ],
  alignCenter: [
    ['line', { x1: '12', y1: '3', x2: '12', y2: '21' }],
    ['rect', { x: '5', y: '6', width: '14', height: '4', rx: '1' }],
    ['rect', { x: '7', y: '14', width: '10', height: '4', rx: '1' }],
  ],
  alignRight: [
    ['line', { x1: '20', y1: '4', x2: '20', y2: '20' }],
    ['rect', { x: '4', y: '6', width: '12', height: '4', rx: '1' }],
    ['rect', { x: '8', y: '14', width: '8', height: '4', rx: '1' }],
  ],
  alignTop: [
    ['line', { x1: '4', y1: '4', x2: '20', y2: '4' }],
    ['rect', { x: '6', y: '8', width: '4', height: '12', rx: '1' }],
    ['rect', { x: '14', y: '8', width: '4', height: '8', rx: '1' }],
  ],
  alignMiddle: [
    ['line', { x1: '3', y1: '12', x2: '21', y2: '12' }],
    ['rect', { x: '6', y: '5', width: '4', height: '14', rx: '1' }],
    ['rect', { x: '14', y: '7', width: '4', height: '10', rx: '1' }],
  ],
  alignBottom: [
    ['line', { x1: '4', y1: '20', x2: '20', y2: '20' }],
    ['rect', { x: '6', y: '4', width: '4', height: '12', rx: '1' }],
    ['rect', { x: '14', y: '8', width: '4', height: '8', rx: '1' }],
  ],
  distributeHoriz: [
    ['line', { x1: '4', y1: '4', x2: '4', y2: '20' }],
    ['line', { x1: '20', y1: '4', x2: '20', y2: '20' }],
    ['rect', { x: '9', y: '7', width: '6', height: '10', rx: '1' }],
  ],
  distributeVert: [
    ['line', { x1: '4', y1: '4', x2: '20', y2: '4' }],
    ['line', { x1: '4', y1: '20', x2: '20', y2: '20' }],
    ['rect', { x: '7', y: '9', width: '10', height: '6', rx: '1' }],
  ],
  maximize: [
    ['polyline', { points: '15 3 21 3 21 9' }],
    ['polyline', { points: '9 21 3 21 3 15' }],
    ['line', { x1: '21', y1: '3', x2: '14', y2: '10' }],
    ['line', { x1: '3', y1: '21', x2: '10', y2: '14' }],
  ],
  selectAll: [
    ['rect', { x: '4', y: '4', width: '16', height: '16', rx: '2', 'stroke-dasharray': '3 2' }],
    ['rect', { x: '8', y: '8', width: '8', height: '8', rx: '1' }],
  ],
});

export function createIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const primitives = ICON_PATHS[name] || [];
  for (const [tag, attrs] of primitives) {
    const child = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      child.setAttribute(key, value);
    }
    svg.appendChild(child);
  }

  return svg;
}
