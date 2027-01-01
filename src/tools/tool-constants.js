export const TOOLS = Object.freeze({
  SELECT: 'select',
  HAND: 'hand',
  LASER: 'laser',
  PEN: 'pen',
  ERASER: 'eraser',
  RECT: 'rect',
  ELLIPSE: 'ellipse',
  DIAMOND: 'diamond',
  LINE: 'line',
  ARROW: 'arrow',
  TEXT: 'text',
  STICKY: 'sticky',
  IMAGE: 'image',
  FRAME: 'frame',
});

export const TOOL_DEFINITIONS = Object.freeze([
  { id: TOOLS.SELECT, label: 'Select', shortcut: 'V', icon: 'select', group: 'primary' },
  { id: TOOLS.HAND, label: 'Pan Canvas', shortcut: 'H', icon: 'hand', group: 'primary' },
  { id: TOOLS.LASER, label: 'Laser Pointer', shortcut: 'K', icon: 'laser', group: 'primary' },
  { id: TOOLS.PEN, label: 'Pen', shortcut: 'P', icon: 'pen', group: 'draw' },
  { id: TOOLS.ERASER, label: 'Eraser', shortcut: 'E', icon: 'eraser', group: 'draw' },
  { id: TOOLS.RECT, label: 'Rectangle', shortcut: 'R', icon: 'rect', group: 'shapes' },
  { id: TOOLS.ELLIPSE, label: 'Ellipse', shortcut: 'O', icon: 'ellipse', group: 'shapes' },
  { id: TOOLS.DIAMOND, label: 'Diamond', shortcut: 'D', icon: 'diamond', group: 'shapes' },
  { id: TOOLS.LINE, label: 'Line', shortcut: 'L', icon: 'line', group: 'shapes' },
  { id: TOOLS.ARROW, label: 'Connector Arrow', shortcut: 'A', icon: 'arrow', group: 'shapes' },
  { id: TOOLS.FRAME, label: 'Frame / Section', shortcut: 'F', icon: 'frame', group: 'shapes' },
  { id: TOOLS.TEXT, label: 'Text', shortcut: 'T', icon: 'text', group: 'content' },
  { id: TOOLS.STICKY, label: 'Sticky Note', shortcut: 'S', icon: 'sticky', group: 'content' },
  { id: TOOLS.IMAGE, label: 'Import Image', shortcut: 'I', icon: 'image', group: 'content' },
]);

export const SHORTCUT_TO_TOOL = Object.freeze(
  TOOL_DEFINITIONS.reduce((map, tool) => {
    map[tool.shortcut.toLowerCase()] = tool.id;
    return map;
  }, {}),
);
