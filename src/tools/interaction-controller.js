import { TOOLS } from './tool-constants.js';
import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import {
  getObjectLocalBounds,
  getSelectionBounds,
  hitTestHandle,
  hitTestTopObject,
  doesObjectIntersectMarquee,
  translateObjectPatch,
  computeResizedBounds,
  resizeObjectPatch,
  getCursorForHandle,
  normalizeBounds,
  findNearestAnchor,
  getConnectedArrowUpdates,
  computeSmartAlignmentGuides,
  hitTestQuickCreateHandle,
  buildQuickCreatePlacement,
  QUICK_CREATE_GAP_PX,
} from '../objects/object-geometry.js';

const MIN_DRAW_DISTANCE = 3;
const MIN_PEN_SAMPLE_DISTANCE_PX = 1.5;
const ROTATE_SNAP_RAD = Math.PI / 12; // 15 degrees
const SMART_SNAP_THRESHOLD_PX = 6;
const MIN_RESIZE_EDGE_PX = 8;
const TOUCH_DOUBLE_TAP_MS = 320;
const TOUCH_DOUBLE_TAP_RADIUS_PX = 28;
const TOUCH_TAP_SLOP_PX = 10;
const TOUCH_DRAG_SLOP_PX = 5;
const TOUCH_LONG_PRESS_MS = 480;

/**
 * Builds a matching sibling node `gap` units away from `sourceObj` plus a bound arrow
 * connector between their opposing anchors.
 */
export function createQuickCreatePair(
  sourceObj,
  direction,
  { gap = QUICK_CREATE_GAP_PX, routing = 'straight' } = {},
) {
  const placement = buildQuickCreatePlacement(sourceObj, direction, gap);
  if (!placement) {
    return null;
  }
  const nodeType = sourceObj.type;
  const node = createBoardObject(nodeType, {
    x: placement.x,
    y: placement.y,
    width: placement.width,
    height: placement.height,
    strokeColor: sourceObj.strokeColor,
    fillColor: sourceObj.fillColor,
    strokeWidth: sourceObj.strokeWidth,
    ...(nodeType === OBJECT_TYPES.STICKY ? { text: '' } : {}),
  });
  const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
    x: placement.startPt.x,
    y: placement.startPt.y,
    x2: placement.endPt.x,
    y2: placement.endPt.y,
    strokeColor: sourceObj.strokeColor || '#1e293b',
    fillColor: 'transparent',
    strokeWidth: Math.max(2, Math.min(4, sourceObj.strokeWidth || 2)),
    startAnchor: { objectId: sourceObj.id, anchor: placement.sourceAnchor },
    endAnchor: { objectId: node.id, anchor: placement.targetAnchor },
    routing: routing === 'elbow' || routing === 'curved' ? routing : 'straight',
  });
  return { node, arrow, placement };
}

function constrainShapePoint(start, end, tool) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;

  if (
    tool === TOOLS.RECT ||
    tool === TOOLS.ELLIPSE ||
    tool === TOOLS.DIAMOND ||
    tool === TOOLS.STICKY ||
    tool === TOOLS.FRAME
  ) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    return {
      x: start.x + (dx < 0 ? -side : side),
      y: start.y + (dy < 0 ? -side : side),
    };
  }

  if (tool === TOOLS.LINE || tool === TOOLS.ARROW) {
    const angle = Math.atan2(dy, dx);
    const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
    const dist = Math.hypot(dx, dy);
    return {
      x: start.x + Math.cos(snapped) * dist,
      y: start.y + Math.sin(snapped) * dist,
    };
  }

  return end;
}

/**
 * Decoupled pointer interaction engine for NYM Board.
 * Handles mouse, touch, and stylus gestures while keeping DocStore as the
 * single source of truth for committed document state.
 */
export class InteractionController {
  constructor({ canvas, viewport, renderer, docStore, appState, callbacks }) {
    this.canvas = canvas;
    this.viewport = viewport;
    this.renderer = renderer;
    this.docStore = docStore;
    this.appState = appState;
    this.callbacks = callbacks;

    this._mode = null; // 'pan' | 'draw' | 'erase' | 'move' | 'resize' | 'rotate' | 'marquee'
    this._spacePressed = false;
    this._activePointers = new Map();
    this._pinchState = null;

    this._gesture = null;
    this._hoveredId = null;
    this._hoveredQuickDir = null;
    this._enteredGroupId = null;
    this._lastTouchTap = null;
    this._touchTapStart = null;
    this._lastTouchDoubleTapAt = 0;
    this._longPressTimer = null;
    this._lastLongPressAt = 0;

    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onDoubleClick = this._handleDoubleClick.bind(this);
    this._onContextMenu = this._handleContextMenu.bind(this);
    this._onWheel = this._handleWheel.bind(this);
    this._onTouchMove = (event) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };
    this._onGestureStart = (event) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };
    this._onPointerLeave = () => {
      this.callbacks.onPointerLeave?.();
    };

    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerUp);
    this.canvas.addEventListener('pointerleave', this._onPointerLeave);
    this.canvas.addEventListener('dblclick', this._onDoubleClick);
    this.canvas.addEventListener('contextmenu', this._onContextMenu);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this.canvas.addEventListener('touchmove', this._onTouchMove, { passive: false });
    this.canvas.addEventListener('gesturestart', this._onGestureStart, { passive: false });
  }

  setDocStore(nextDocStore) {
    this._cancelTouchLongPress();
    this._cancelActiveGesture();
    this._hoveredId = null;
    this._hoveredQuickDir = null;
    this._enteredGroupId = null;
    this._lastTouchTap = null;
    this._touchTapStart = null;
    this.docStore = nextDocStore;
    this.syncSelectionOverlay();
  }

  _setCursor(cursor) {
    if (!cursor) {
      delete this.canvas.dataset.cursor;
    } else {
      this.canvas.dataset.cursor = cursor;
    }
  }

  setSpacePressed(pressed) {
    this._spacePressed = Boolean(pressed);
    if (this._spacePressed) {
      this._setCursor('grab');
    } else if (!this._mode) {
      this._setCursor('');
    }
  }

  syncSelectionOverlay() {
    const activeTool = this.appState.get('activeTool');
    const isFollowing = Boolean(this.appState.get('followingPeerId'));
    if (activeTool !== TOOLS.SELECT) {
      this._enteredGroupId = null;
      this._hoveredQuickDir = null;
    }
    this.renderer.setOverlay({
      selectedIds: this.appState.get('selectedIds'),
      eraserMode: activeTool === TOOLS.ERASER,
      showSnapAnchors: activeTool === TOOLS.ARROW || activeTool === TOOLS.LINE,
      showQuickCreate: activeTool === TOOLS.SELECT && !this.docStore.isReadOnly() && !isFollowing,
      isFollowing,
      quickCreateHovered: null,
      activeAnchor: null,
    });
  }

  _getScreenPoint(event) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  _getSelectedObjects() {
    const ids = this.appState.get('selectedIds') || [];
    const list = [];
    for (const id of ids) {
      const obj = this.docStore.getObject(id);
      if (obj) list.push(obj);
    }
    return list;
  }

  _startPinchIfReady() {
    if (this._activePointers.size !== 2) {
      return false;
    }
    if (this._mode === 'pan') {
      this.callbacks.onSetPanning(false);
      this._setCursor('');
    }
    this._lastTouchTap = null;
    this._touchTapStart = null;
    this._cancelActiveGesture();

    const pts = Array.from(this._activePointers.values());
    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;
    const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
    this._pinchState = { midX, midY, dist, startZoom: this.viewport.zoom };
    this.renderer.setOverlay({ isDragging: true, alignmentGuides: [], quickCreateHovered: null });
    return true;
  }

  _handlePinchMove() {
    if (!this._pinchState || this._activePointers.size < 2) {
      return;
    }
    const pts = Array.from(this._activePointers.values());
    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;
    const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));

    this.viewport.panBy(midX - this._pinchState.midX, midY - this._pinchState.midY);
    const scaleRatio = dist / this._pinchState.dist;
    this.viewport.zoomAt(midX, midY, this._pinchState.startZoom * scaleRatio);

    this._pinchState.midX = midX;
    this._pinchState.midY = midY;
    this.appState.update({ zoom: this.viewport.zoom });
    this.renderer.requestRender();
    this.callbacks.onViewportChanged();
  }

  _handlePointerDown(event) {
    // Ignore secondary button except middle-click pan.
    if (event.button === 2) {
      return;
    }

    if (event.pointerType === 'touch' && event.cancelable) {
      event.preventDefault();
    }

    // Dismiss an open context menu cleanly before starting any canvas gesture.
    if (this.callbacks.isContextMenuOpen?.()) {
      this.callbacks.onDismissContextMenu?.();
      this._cancelTouchLongPress();
      return;
    }

    if (typeof document !== 'undefined' && document.activeElement !== this.canvas) {
      this.canvas.focus?.({ preventScroll: true });
    }

    // Commit any active inline text editor before starting a new canvas gesture.
    if (this.appState.get('editingObjectId')) {
      this.callbacks.onCommitTextEdit();
    }

    const screenPt = this._getScreenPoint(event);
    this._activePointers.set(event.pointerId, screenPt);

    if (event.pointerType === 'touch') {
      if (this._activePointers.size === 1) {
        this._touchTapStart = { pointerId: event.pointerId, screenPt, moved: false };
        this._startTouchLongPress(event, screenPt);
      } else {
        this._cancelTouchLongPress();
        this._lastTouchTap = null;
        this._touchTapStart = null;
      }
    }

    if (this._activePointers.size > 2) {
      return;
    }

    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }

    if (this._activePointers.size === 2 && event.pointerType === 'touch') {
      this._startPinchIfReady();
      return;
    }

    const worldPt = this.viewport.screenToWorld(screenPt.x, screenPt.y);
    const activeTool = this.appState.get('activeTool');

    if (event.button === 1 || this._spacePressed || activeTool === TOOLS.HAND) {
      this._mode = 'pan';
      this._gesture = { lastScreen: screenPt };
      this.callbacks.onSetPanning(true);
      this._setCursor('grabbing');
      this.renderer.setOverlay({ isDragging: true, alignmentGuides: [], quickCreateHovered: null });
      return;
    }

    if (activeTool === TOOLS.LASER) {
      this._mode = 'laser';
      this._gesture = {};
      this.callbacks.onLaserPoint?.(worldPt);
      return;
    }

    if (this.docStore.isReadOnly()) {
      this.callbacks.onReadOnlyBlocked?.();
      return;
    }

    if (activeTool === TOOLS.SELECT) {
      this._beginSelectGesture(event, worldPt);
      return;
    }

    if (activeTool === TOOLS.ERASER) {
      this._mode = 'erase';
      this._gesture = { erasedIds: new Set() };
      this._eraseAt(worldPt);
      return;
    }

    if (activeTool === TOOLS.PEN) {
      this._mode = 'draw';
      const draft = createBoardObject(OBJECT_TYPES.PEN, {
        x: worldPt.x,
        y: worldPt.y,
        points: [{ x: 0, y: 0 }],
        strokeColor: this.appState.get('strokeColor'),
        fillColor: 'transparent',
        strokeWidth: this.appState.get('strokeWidth'),
      });
      this._gesture = { tool: TOOLS.PEN, startWorld: worldPt, draft };
      this.appState.update({ selectedIds: [] });
      this.renderer.setOverlay({ draftObject: draft, hoveredObject: null });
      return;
    }

    if (activeTool === TOOLS.IMAGE) {
      this.callbacks.onRequestImageImport?.(worldPt);
      return;
    }

    if (
      activeTool === TOOLS.RECT ||
      activeTool === TOOLS.ELLIPSE ||
      activeTool === TOOLS.DIAMOND ||
      activeTool === TOOLS.LINE ||
      activeTool === TOOLS.ARROW
    ) {
      this._mode = 'draw';
      const isConnector = activeTool === TOOLS.LINE || activeTool === TOOLS.ARROW;
      const startSnap = isConnector
        ? findNearestAnchor(worldPt, this.docStore.getAllObjects(), this.viewport.zoom)
        : null;
      const snappedStart = startSnap ? { x: startSnap.x, y: startSnap.y } : worldPt;
      const startAnchor = startSnap ? { objectId: startSnap.objectId, anchor: startSnap.anchor } : null;
      this._gesture = {
        tool: activeTool,
        startWorld: snappedStart,
        startAnchor,
        endAnchor: null,
        draft: null,
      };
      this.appState.update({ selectedIds: [] });
      this.renderer.setOverlay({
        hoveredObject: null,
        showSnapAnchors: isConnector,
        activeAnchor: startSnap,
      });
      return;
    }

    if (activeTool === TOOLS.TEXT) {
      const textObj = createBoardObject(OBJECT_TYPES.TEXT, {
        x: worldPt.x,
        y: worldPt.y,
        text: '',
        strokeColor: this.appState.get('strokeColor'),
        fontSize: Math.max(16, Math.min(36, 14 + this.appState.get('strokeWidth') * 2)),
      });
      this.docStore.addObject(textObj);
      this.appState.update({ selectedIds: [textObj.id], activeTool: TOOLS.SELECT });
      this.callbacks.onBeginTextEdit(textObj.id, true);
      return;
    }

    if (activeTool === TOOLS.STICKY) {
      this._mode = 'draw';
      this._gesture = { tool: TOOLS.STICKY, startWorld: worldPt, draft: null };
      this.appState.update({ selectedIds: [] });
      this.renderer.setOverlay({ hoveredObject: null });
      return;
    }

    if (activeTool === TOOLS.FRAME) {
      this._mode = 'draw';
      this._gesture = { tool: TOOLS.FRAME, startWorld: worldPt, draft: null };
      this.appState.update({ selectedIds: [] });
      this.renderer.setOverlay({ hoveredObject: null });
    }
  }

  _beginSelectGesture(event, worldPt) {
    const selectedObjects = this._getSelectedObjects();
    const anySelectedLocked = selectedObjects.some((obj) => obj.locked);

    const isFollowing = Boolean(this.appState.get('followingPeerId'));

    // Quick-create '+' connector handle on a single selected unlocked shape/sticky
    if (selectedObjects.length === 1 && !anySelectedLocked && !isFollowing) {
      const quickDir = hitTestQuickCreateHandle(worldPt, selectedObjects, this.viewport.zoom, {
        touch: event.pointerType === 'touch',
      });
      if (quickDir) {
        const routing = this.appState.get('connectorRouting') || 'straight';
        const pair = createQuickCreatePair(selectedObjects[0], quickDir, { routing });
        if (pair) {
          this._touchTapStart = null;
          this._lastTouchTap = null;
          this.docStore.addObjects([pair.node, pair.arrow]);
          this.appState.update({ selectedIds: [pair.node.id], activeTool: TOOLS.SELECT });
          this.renderer.setOverlay({
            selectedIds: [pair.node.id],
            hoveredObject: null,
            quickCreateHovered: null,
            alignmentGuides: [],
            isDragging: false,
            showQuickCreate: true,
          });
          if (pair.node.type === OBJECT_TYPES.STICKY) {
            this.callbacks.onBeginTextEdit?.(pair.node.id, true);
          }
          return;
        }
      }
    }

    const hitHandle = anySelectedLocked
      ? null
      : hitTestHandle(worldPt, selectedObjects, this.viewport.zoom);

    if (hitHandle === 'rotate' && selectedObjects.length === 1) {
      const target = selectedObjects[0];
      const bounds = getObjectLocalBounds(target);
      this._mode = 'rotate';
      this._gesture = {
        targetId: target.id,
        original: structuredClone(target),
        cx: bounds.cx,
        cy: bounds.cy,
        startAngle: Math.atan2(worldPt.y - bounds.cy, worldPt.x - bounds.cx),
        baseRotation: target.rotation || 0,
        preview: null,
      };
      this._setCursor('grabbing');
      return;
    }

    if ((hitHandle === 'start' || hitHandle === 'end') && selectedObjects.length === 1) {
      const target = selectedObjects[0];
      this._mode = 'reconnect';
      this._gesture = {
        targetId: target.id,
        endpoint: hitHandle,
        original: structuredClone(target),
        preview: null,
      };
      this._setCursor('crosshair');
      this.renderer.setOverlay({ showSnapAnchors: true, activeAnchor: null });
      return;
    }

    if (hitHandle) {
      const startBounds = getSelectionBounds(selectedObjects);
      this._mode = 'resize';
      this._gesture = {
        handle: hitHandle,
        startWorld: worldPt,
        startBounds,
        originals: selectedObjects.map((obj) => structuredClone(obj)),
        previews: null,
      };
      this._setCursor(getCursorForHandle(hitHandle) || 'default');
      return;
    }

    const hitObj = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
    if (hitObj) {
      const currentIds = this.appState.get('selectedIds') || [];
      const groupActive = Boolean(hitObj.groupId) && this._enteredGroupId !== hitObj.groupId;
      if (!hitObj.groupId || this._enteredGroupId !== hitObj.groupId) {
        this._enteredGroupId = null;
      }

      const targetIds = groupActive
        ? this.docStore.expandIdsWithGroups([hitObj.id])
        : [hitObj.id];
      let nextIds = currentIds;

      if (event.shiftKey) {
        const allIncluded = targetIds.every((id) => currentIds.includes(id));
        if (allIncluded) {
          const removeSet = new Set(targetIds);
          nextIds = currentIds.filter((id) => !removeSet.has(id));
        } else {
          nextIds = Array.from(new Set([...currentIds, ...targetIds]));
        }
        this.appState.update({ selectedIds: nextIds });
        this.syncSelectionOverlay();
        return;
      }

      const targetAlreadySelected = targetIds.every((id) => currentIds.includes(id));
      if (!targetAlreadySelected || (groupActive && currentIds.length < targetIds.length)) {
        nextIds = targetIds;
        this.appState.update({ selectedIds: nextIds });
        this.syncSelectionOverlay();
      } else if (!groupActive && currentIds.includes(hitObj.id)) {
        nextIds = currentIds;
      }

      const moveOriginals = nextIds
        .map((id) => this.docStore.getObject(id))
        .filter((obj) => Boolean(obj) && !obj.locked)
        .map((obj) => structuredClone(obj));

      if (moveOriginals.length === 0) {
        this._setCursor('default');
        this.callbacks.onObjectLockedBlocked?.();
        return;
      }

      this._mode = 'move';
      this._gesture = {
        startWorld: worldPt,
        startScreen: this._getScreenPoint(event),
        touchDragConfirmed: event.pointerType !== 'touch',
        originals: moveOriginals,
        previews: null,
      };
      this._setCursor('move');
      return;
    }

    // Clicked empty canvas -> exit any active group focus and clear or start marquee multi-selection
    this._enteredGroupId = null;
    if (!event.shiftKey) {
      this.appState.update({ selectedIds: [] });
    }
    this._mode = 'marquee';
    this._gesture = {
      startWorld: worldPt,
      baseSelectedIds: event.shiftKey ? [...(this.appState.get('selectedIds') || [])] : [],
      marquee: null,
    };
    this.syncSelectionOverlay();
  }

  _handlePointerMove(event) {
    const screenPt = this._getScreenPoint(event);
    const worldPt = this.viewport.screenToWorld(screenPt.x, screenPt.y);

    if (this._activePointers.has(event.pointerId)) {
      this._activePointers.set(event.pointerId, screenPt);
    }

    if (this._touchTapStart && this._touchTapStart.pointerId === event.pointerId) {
      const tapDist = Math.hypot(
        screenPt.x - this._touchTapStart.screenPt.x,
        screenPt.y - this._touchTapStart.screenPt.y,
      );
      if (tapDist > TOUCH_DRAG_SLOP_PX) {
        this._cancelTouchLongPress();
      }
      if (!this._touchTapStart.moved && tapDist > TOUCH_TAP_SLOP_PX) {
        this._touchTapStart.moved = true;
        this._lastTouchTap = null;
      }
    }

    if (this._activePointers.size === 2 && this._pinchState) {
      this._cancelTouchLongPress();
      this._handlePinchMove();
      this.appState.update({ pointerWorld: worldPt });
      return;
    }

    this.appState.update({ pointerWorld: worldPt });
    this.callbacks.onPointerWorldMove?.(worldPt);

    if (!this._mode) {
      this._updateHover(worldPt);
      return;
    }

    if (this._mode === 'pan') {
      const dx = screenPt.x - this._gesture.lastScreen.x;
      const dy = screenPt.y - this._gesture.lastScreen.y;
      this.viewport.panBy(dx, dy);
      this._gesture.lastScreen = screenPt;
      this.renderer.requestRender();
      this.callbacks.onViewportChanged();
      return;
    }

    if (this._mode === 'laser') {
      this.callbacks.onLaserPoint?.(worldPt);
      return;
    }

    if (this._mode === 'erase') {
      this._eraseAt(worldPt);
      return;
    }

    if (this._mode === 'draw') {
      this._updateDrawGesture(event, worldPt);
      return;
    }

    if (this._mode === 'reconnect') {
      const { original, endpoint, targetId } = this._gesture;
      const snap = findNearestAnchor(worldPt, this.docStore.getAllObjects(), this.viewport.zoom, {
        excludeIds: [targetId],
      });
      const pt = snap ? { x: snap.x, y: snap.y } : worldPt;
      const anchor = snap ? { objectId: snap.objectId, anchor: snap.anchor } : null;
      const patch =
        endpoint === 'start'
          ? { x: pt.x, y: pt.y, startAnchor: anchor }
          : { x2: pt.x, y2: pt.y, endAnchor: anchor };
      const previews = new Map([[targetId, { ...original, ...patch }]]);
      this._gesture.preview = [{ id: targetId, patch }];
      this.renderer.setOverlay({
        previewOverrides: previews,
        showSnapAnchors: true,
        activeAnchor: snap,
      });
      return;
    }

    if (this._mode === 'move') {
      if (event.pointerType === 'touch' && !this._gesture.touchDragConfirmed) {
        const movePx = Math.hypot(
          screenPt.x - this._gesture.startScreen.x,
          screenPt.y - this._gesture.startScreen.y,
        );
        if (movePx < TOUCH_DRAG_SLOP_PX) {
          return;
        }
        this._gesture.touchDragConfirmed = true;
      }
      let dx = worldPt.x - this._gesture.startWorld.x;
      let dy = worldPt.y - this._gesture.startWorld.y;
      const allObjects = this.docStore.getAllObjects();
      const visibleCandidates = this.renderer.getVisibleObjects?.(allObjects) || allObjects;
      const movingIds = new Set(this._gesture.originals.map((o) => o.id));
      let alignmentGuides = [];

      // Compute smart edge/center snapping guides against nearby visible objects (6px screen threshold)
      if (!event.shiftKey) {
        const provisional = this._gesture.originals
          .map((orig) => {
            const p = translateObjectPatch(orig, dx, dy);
            return p ? { ...orig, ...p } : null;
          })
          .filter(Boolean);
        const movingBounds = getSelectionBounds(provisional);
        if (movingBounds) {
          const snapTolerance = SMART_SNAP_THRESHOLD_PX / Math.max(0.25, this.viewport.zoom);
          const snapResult = computeSmartAlignmentGuides(movingBounds, visibleCandidates, {
            tolerance: snapTolerance,
            excludeIds: movingIds,
          });
          dx += snapResult.dx;
          dy += snapResult.dy;
          alignmentGuides = snapResult.guides;
        }
      }

      const previews = new Map();
      const entries = [];
      for (const orig of this._gesture.originals) {
        const patch = translateObjectPatch(orig, dx, dy);
        if (!patch) continue;
        // Detach manually dragged connectors from old anchors.
        if ((orig.type === 'line' || orig.type === 'arrow') && (orig.startAnchor || orig.endAnchor)) {
          patch.startAnchor = null;
          patch.endAnchor = null;
        }
        previews.set(orig.id, { ...orig, ...patch });
        entries.push({ id: orig.id, patch });
      }
      const arrowUpdates = getConnectedArrowUpdates(previews, allObjects);
      for (const update of arrowUpdates) {
        const arrowObj = this.docStore.getObject(update.id);
        if (arrowObj && !arrowObj.locked) {
          previews.set(update.id, { ...arrowObj, ...update.patch });
          entries.push(update);
        }
      }
      this._gesture.previews = entries;
      this.renderer.setOverlay({
        previewOverrides: previews,
        alignmentGuides,
        isDragging: true,
        quickCreateHovered: null,
      });
      return;
    }

    if (this._mode === 'resize') {
      const dx = worldPt.x - this._gesture.startWorld.x;
      const dy = worldPt.y - this._gesture.startWorld.y;
      const handle = this._gesture.handle;
      const allObjects = this.docStore.getAllObjects();
      const visibleCandidates = this.renderer.getVisibleObjects?.(allObjects) || allObjects;
      const resizingIds = new Set(this._gesture.originals.map((o) => o.id));
      let nextBounds = computeResizedBounds(
        this._gesture.startBounds,
        handle,
        dx,
        dy,
        event.shiftKey,
      );
      let alignmentGuides = [];

      // Snap active resize edges against nearby visible objects (6px screen threshold)
      if (!event.shiftKey && nextBounds) {
        const activeEdgesX = handle.includes('w')
          ? ['minX']
          : handle.includes('e')
            ? ['maxX']
            : [];
        const activeEdgesY = handle.includes('n')
          ? ['minY']
          : handle.includes('s')
            ? ['maxY']
            : [];
        const snapTolerance = SMART_SNAP_THRESHOLD_PX / Math.max(0.25, this.viewport.zoom);
        const snapResult = computeSmartAlignmentGuides(nextBounds, visibleCandidates, {
          tolerance: snapTolerance,
          excludeIds: resizingIds,
          activeEdgesX,
          activeEdgesY,
        });
        let { minX, minY, maxX, maxY } = nextBounds;
        if (snapResult.dx) {
          if (handle.includes('w')) {
            minX = Math.min(maxX - MIN_RESIZE_EDGE_PX, minX + snapResult.dx);
          } else if (handle.includes('e')) {
            maxX = Math.max(minX + MIN_RESIZE_EDGE_PX, maxX + snapResult.dx);
          }
        }
        if (snapResult.dy) {
          if (handle.includes('n')) {
            minY = Math.min(maxY - MIN_RESIZE_EDGE_PX, minY + snapResult.dy);
          } else if (handle.includes('s')) {
            maxY = Math.max(minY + MIN_RESIZE_EDGE_PX, maxY + snapResult.dy);
          }
        }
        nextBounds = normalizeBounds({ minX, minY, maxX, maxY });
        alignmentGuides = snapResult.guides;
      }

      const previews = new Map();
      const entries = [];
      for (const orig of this._gesture.originals) {
        const patch = resizeObjectPatch(orig, this._gesture.startBounds, nextBounds);
        if (!patch) continue;
        previews.set(orig.id, { ...orig, ...patch });
        entries.push({ id: orig.id, patch });
      }
      const arrowUpdates = getConnectedArrowUpdates(previews, allObjects);
      for (const update of arrowUpdates) {
        const arrowObj = this.docStore.getObject(update.id);
        if (arrowObj && !arrowObj.locked) {
          previews.set(update.id, { ...arrowObj, ...update.patch });
          entries.push(update);
        }
      }
      this._gesture.previews = entries;
      this.renderer.setOverlay({
        previewOverrides: previews,
        alignmentGuides,
        isDragging: true,
        quickCreateHovered: null,
      });
      return;
    }

    if (this._mode === 'rotate') {
      const currentAngle = Math.atan2(worldPt.y - this._gesture.cy, worldPt.x - this._gesture.cx);
      let nextRotation = this._gesture.baseRotation + (currentAngle - this._gesture.startAngle);
      if (event.shiftKey) {
        nextRotation = Math.round(nextRotation / ROTATE_SNAP_RAD) * ROTATE_SNAP_RAD;
      }
      const allObjects = this.docStore.getAllObjects();
      const previews = new Map();
      const entries = [{ id: this._gesture.targetId, patch: { rotation: nextRotation } }];
      previews.set(this._gesture.targetId, { ...this._gesture.original, rotation: nextRotation });
      const arrowUpdates = getConnectedArrowUpdates(previews, allObjects);
      for (const update of arrowUpdates) {
        const arrowObj = this.docStore.getObject(update.id);
        if (arrowObj && !arrowObj.locked) {
          previews.set(update.id, { ...arrowObj, ...update.patch });
          entries.push(update);
        }
      }
      this._gesture.preview = entries;
      this.renderer.setOverlay({ previewOverrides: previews });
      return;
    }

    if (this._mode === 'marquee') {
      const { startWorld } = this._gesture;
      const marquee = normalizeBounds({
        minX: Math.min(startWorld.x, worldPt.x),
        minY: Math.min(startWorld.y, worldPt.y),
        maxX: Math.max(startWorld.x, worldPt.x),
        maxY: Math.max(startWorld.y, worldPt.y),
      });
      this._gesture.marquee = marquee;
      const hits = this.docStore
        .getAllObjects()
        .filter((obj) => doesObjectIntersectMarquee(obj, marquee))
        .map((obj) => obj.id);
      const expandedHits = this.docStore.expandIdsWithGroups(hits);
      const merged = Array.from(new Set([...this._gesture.baseSelectedIds, ...expandedHits]));
      this.appState.update({ selectedIds: merged });
      this.renderer.setOverlay({ marquee, selectedIds: merged });
    }
  }

  _updateDrawGesture(event, worldPt) {
    const { tool, startWorld } = this._gesture;
    const strokeColor = this.appState.get('strokeColor');
    const fillColor = this.appState.get('fillColor');
    const strokeWidth = this.appState.get('strokeWidth');

    if (tool === TOOLS.PEN) {
      const draft = this._gesture.draft;
      const relX = worldPt.x - draft.x;
      const relY = worldPt.y - draft.y;
      const last = draft.points[draft.points.length - 1];
      const minDist = MIN_PEN_SAMPLE_DISTANCE_PX / Math.max(0.25, this.viewport.zoom);
      if (Math.hypot(relX - last.x, relY - last.y) >= minDist) {
        draft.points.push({ x: relX, y: relY });
        this.renderer.setOverlay({ draftObject: draft });
      }
      return;
    }

    const endPt = event.shiftKey ? constrainShapePoint(startWorld, worldPt, tool) : worldPt;

    if (tool === TOOLS.RECT || tool === TOOLS.ELLIPSE || tool === TOOLS.DIAMOND) {
      const draft = createBoardObject(tool, {
        x: Math.min(startWorld.x, endPt.x),
        y: Math.min(startWorld.y, endPt.y),
        width: Math.abs(endPt.x - startWorld.x),
        height: Math.abs(endPt.y - startWorld.y),
        strokeColor,
        fillColor,
        strokeWidth,
      });
      this._gesture.draft = draft;
      this.renderer.setOverlay({ draftObject: draft });
      return;
    }

    if (tool === TOOLS.LINE || tool === TOOLS.ARROW) {
      const endSnap = findNearestAnchor(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
      const targetPt = endSnap ? { x: endSnap.x, y: endSnap.y } : endPt;
      const endAnchor = endSnap ? { objectId: endSnap.objectId, anchor: endSnap.anchor } : null;
      const routing = this.appState.get('connectorRouting') || 'straight';
      const draft = createBoardObject(tool, {
        x: startWorld.x,
        y: startWorld.y,
        x2: targetPt.x,
        y2: targetPt.y,
        startAnchor: this._gesture.startAnchor || null,
        endAnchor,
        strokeColor,
        fillColor: 'transparent',
        strokeWidth,
        routing,
      });
      this._gesture.draft = draft;
      this.renderer.setOverlay({
        draftObject: draft,
        showSnapAnchors: true,
        activeAnchor: endSnap,
      });
      return;
    }

    if (tool === TOOLS.STICKY) {
      const width = Math.max(120, Math.abs(endPt.x - startWorld.x));
      const height = Math.max(96, Math.abs(endPt.y - startWorld.y));
      const draft = createBoardObject(OBJECT_TYPES.STICKY, {
        x: endPt.x < startWorld.x ? startWorld.x - width : startWorld.x,
        y: endPt.y < startWorld.y ? startWorld.y - height : startWorld.y,
        width,
        height,
        fillColor: fillColor && fillColor !== 'transparent' ? fillColor : '#fef3c7',
        strokeColor,
        text: '',
      });
      this._gesture.draft = draft;
      this.renderer.setOverlay({ draftObject: draft });
      return;
    }

    if (tool === TOOLS.FRAME) {
      const width = Math.max(60, Math.abs(endPt.x - startWorld.x));
      const height = Math.max(48, Math.abs(endPt.y - startWorld.y));
      const draft = createBoardObject(OBJECT_TYPES.FRAME, {
        x: endPt.x < startWorld.x ? startWorld.x - width : startWorld.x,
        y: endPt.y < startWorld.y ? startWorld.y - height : startWorld.y,
        width,
        height,
        strokeColor: strokeColor && strokeColor !== 'transparent' ? strokeColor : '#64748b',
        fillColor: 'transparent',
        strokeWidth: 1.5,
        label: 'Section',
      });
      this._gesture.draft = draft;
      this.renderer.setOverlay({ draftObject: draft });
    }
  }

  _eraseAt(worldPt) {
    if (this.docStore.isReadOnly()) {
      return;
    }
    const hit = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
    if (hit && hit.locked) {
      this.callbacks.onObjectLockedBlocked?.();
      return;
    }
    if (hit && !this._gesture.erasedIds.has(hit.id)) {
      this._gesture.erasedIds.add(hit.id);
      if (this._gesture.erasedIds.size === 1) {
        this.docStore.stopCapturing();
      }
      this.docStore.doc.transact(() => {
        this.docStore.objects.delete(hit.id);
        const ids = this.docStore.order.toArray();
        const index = ids.indexOf(hit.id);
        if (index !== -1) {
          this.docStore.order.delete(index, 1);
        }
      }, 'local');

      const nextSelected = (this.appState.get('selectedIds') || []).filter((id) => id !== hit.id);
      this.appState.update({ selectedIds: nextSelected });
      this.renderer.setOverlay({ hoveredObject: null, selectedIds: nextSelected });
    }
  }

  _updateHover(worldPt) {
    const activeTool = this.appState.get('activeTool');
    if (activeTool === TOOLS.HAND || this._spacePressed) {
      this._setCursor('grab');
      return;
    }
    if (this.docStore.isReadOnly()) {
      this._setCursor('default');
      return;
    }

    if (activeTool === TOOLS.SELECT) {
      const selectedObjects = this._getSelectedObjects();
      const quickDir =
        selectedObjects.length === 1 && !this.appState.get('followingPeerId')
          ? hitTestQuickCreateHandle(worldPt, selectedObjects, this.viewport.zoom)
          : null;
      if (quickDir) {
        this._setCursor('pointer');
        if (this._hoveredQuickDir !== quickDir || this._hoveredId !== null) {
          this._hoveredQuickDir = quickDir;
          this._hoveredId = null;
          this.renderer.setOverlay({ hoveredObject: null, quickCreateHovered: quickDir });
        }
        return;
      }

      const handle = hitTestHandle(worldPt, selectedObjects, this.viewport.zoom);
      if (handle) {
        this._setCursor(getCursorForHandle(handle) || 'default');
        if (this._hoveredQuickDir !== null || this._hoveredId !== null) {
          this._hoveredQuickDir = null;
          this._hoveredId = null;
          this.renderer.setOverlay({ hoveredObject: null, quickCreateHovered: null });
        }
        return;
      }

      const hit = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
      const nextHoverId = hit ? hit.id : null;
      this._setCursor(hit ? 'move' : 'default');
      if (nextHoverId !== this._hoveredId || this._hoveredQuickDir !== null) {
        this._hoveredId = nextHoverId;
        this._hoveredQuickDir = null;
        const isSelected = hit && (this.appState.get('selectedIds') || []).includes(hit.id);
        this.renderer.setOverlay({
          hoveredObject: isSelected ? null : hit,
          eraserMode: false,
          quickCreateHovered: null,
        });
      }
      return;
    }

    if (activeTool === TOOLS.ERASER) {
      const hit = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
      const nextHoverId = hit ? hit.id : null;
      this._setCursor(hit ? 'crosshair' : 'default');
      if (nextHoverId !== this._hoveredId) {
        this._hoveredId = nextHoverId;
        this.renderer.setOverlay({ hoveredObject: hit, eraserMode: true });
      }
      return;
    }

    if (activeTool === TOOLS.ARROW || activeTool === TOOLS.LINE) {
      const snap = findNearestAnchor(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
      this.renderer.setOverlay({ hoveredObject: null, showSnapAnchors: true, activeAnchor: snap });
      this._setCursor('crosshair');
      return;
    }

    if (this._hoveredId !== null) {
      this._hoveredId = null;
      this.renderer.setOverlay({ hoveredObject: null, eraserMode: false, activeAnchor: null });
    }
    this._setCursor(activeTool === TOOLS.TEXT ? 'text' : 'crosshair');
  }

  _handlePointerUp(event) {
    this._cancelTouchLongPress();
    this._activePointers.delete(event.pointerId);
    const tapCandidate =
      this._touchTapStart && this._touchTapStart.pointerId === event.pointerId
        ? this._touchTapStart
        : null;
    if (tapCandidate) {
      this._touchTapStart = null;
    }
    try {
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic events.
    }

    if (this._pinchState && this._activePointers.size < 2) {
      this._pinchState = null;
      this._lastTouchTap = null;
      this.renderer.setOverlay({ isDragging: false, alignmentGuides: [] });
      return;
    }

    if (!this._mode) {
      if (tapCandidate && !tapCandidate.moved && event.pointerType === 'touch') {
        this._processTouchTap(event, this._getScreenPoint(event));
      }
      return;
    }

    const mode = this._mode;
    const gesture = this._gesture;
    this._mode = null;
    this._gesture = null;

    if (mode === 'pan') {
      this.callbacks.onSetPanning(false);
      this.renderer.setOverlay({ isDragging: false, alignmentGuides: [] });
      this._setCursor(this._spacePressed ? 'grab' : '');
      return;
    }

    if (mode === 'draw' && gesture) {
      const draft = gesture.draft;
      this.renderer.setOverlay({ draftObject: null, activeAnchor: null });

      if (gesture.tool === TOOLS.STICKY) {
        const fillColor = this.appState.get('fillColor');
        const sticky =
          draft ||
          createBoardObject(OBJECT_TYPES.STICKY, {
            x: gesture.startWorld.x - 90,
            y: gesture.startWorld.y - 70,
            width: 180,
            height: 140,
            fillColor: fillColor && fillColor !== 'transparent' ? fillColor : '#fef3c7',
            strokeColor: this.appState.get('strokeColor'),
            text: '',
          });
        this.docStore.addObject(sticky);
        this.appState.update({ selectedIds: [sticky.id], activeTool: TOOLS.SELECT });
        this.callbacks.onBeginTextEdit(sticky.id, true);
        return;
      }

      if (gesture.tool === TOOLS.FRAME) {
        const frame =
          draft ||
          createBoardObject(OBJECT_TYPES.FRAME, {
            x: gesture.startWorld.x - 210,
            y: gesture.startWorld.y - 140,
            width: 420,
            height: 280,
            strokeColor: '#64748b',
            fillColor: 'transparent',
            strokeWidth: 1.5,
            label: 'Section',
          });
        this.docStore.addObject(frame);
        this.appState.update({ selectedIds: [frame.id], activeTool: TOOLS.SELECT });
        this.callbacks.onBeginTextEdit(frame.id, true);
        return;
      }

      if (draft) {
        const isLargeEnough =
          gesture.tool === TOOLS.PEN ||
          (gesture.tool === TOOLS.RECT ||
          gesture.tool === TOOLS.ELLIPSE ||
          gesture.tool === TOOLS.DIAMOND
            ? draft.width >= MIN_DRAW_DISTANCE || draft.height >= MIN_DRAW_DISTANCE
            : Math.hypot(draft.x2 - draft.x, draft.y2 - draft.y) >= MIN_DRAW_DISTANCE);

        if (isLargeEnough) {
          this.docStore.addObject(draft);
        }
      }
      return;
    }

    if (mode === 'reconnect' && gesture?.preview?.length) {
      this.docStore.updateObjects(gesture.preview);
      this.renderer.setOverlay({
        previewOverrides: null,
        showSnapAnchors: false,
        activeAnchor: null,
        alignmentGuides: [],
        isDragging: false,
      });
      this._setCursor('');
      return;
    }

    if ((mode === 'move' || mode === 'resize') && gesture?.previews?.length) {
      this.docStore.updateObjects(gesture.previews);
      this.renderer.setOverlay({
        previewOverrides: null,
        alignmentGuides: [],
        isDragging: false,
      });
      this._setCursor('');
      return;
    }

    if (mode === 'rotate' && gesture && Array.isArray(gesture.preview) && gesture.preview.length > 0) {
      this.docStore.updateObjects(gesture.preview);
      this.renderer.setOverlay({
        previewOverrides: null,
        alignmentGuides: [],
        isDragging: false,
      });
      this._setCursor('');
      return;
    }

    if (mode === 'marquee') {
      this.renderer.setOverlay({ marquee: null, alignmentGuides: [], isDragging: false });
      return;
    }

    this.renderer.setOverlay({
      previewOverrides: null,
      draftObject: null,
      marquee: null,
      alignmentGuides: [],
      isDragging: false,
      showSnapAnchors: this.appState.get('activeTool') === TOOLS.ARROW || this.appState.get('activeTool') === TOOLS.LINE,
      activeAnchor: null,
    });
    this._setCursor('');

    if (
      mode === 'move' &&
      !gesture?.previews?.length &&
      event.pointerType === 'touch' &&
      tapCandidate &&
      !tapCandidate.moved &&
      this._activePointers.size === 0
    ) {
      this._processTouchTap(event, this._getScreenPoint(event));
    }
  }

  _processTouchTap(event, screenPt) {
    if (this.appState.get('activeTool') !== TOOLS.SELECT) {
      this._lastTouchTap = null;
      return;
    }
    const worldPt = this.viewport.screenToWorld(screenPt.x, screenPt.y);
    const hit = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
    const now = Date.now();
    const prev = this._lastTouchTap;

    if (
      hit &&
      prev &&
      prev.objectId === hit.id &&
      now - prev.time <= TOUCH_DOUBLE_TAP_MS &&
      Math.hypot(screenPt.x - prev.screenPt.x, screenPt.y - prev.screenPt.y) <=
        TOUCH_DOUBLE_TAP_RADIUS_PX
    ) {
      this._lastTouchTap = null;
      this._lastTouchDoubleTapAt = now;
      this._activateDoubleClickAt(worldPt);
      return;
    }

    this._lastTouchTap = hit ? { time: now, screenPt, objectId: hit.id } : null;
  }

  _handleDoubleClick(event) {
    // Suppress duplicate native dblclick immediately after a handled touch double-tap.
    if (Date.now() - this._lastTouchDoubleTapAt < 450) {
      return;
    }
    const screenPt = this._getScreenPoint(event);
    const worldPt = this.viewport.screenToWorld(screenPt.x, screenPt.y);
    this._activateDoubleClickAt(worldPt);
  }

  _activateDoubleClickAt(worldPt) {
    if (this.docStore.isReadOnly()) {
      this.callbacks.onReadOnlyBlocked?.();
      return;
    }
    if (this.appState.get('activeTool') !== TOOLS.SELECT) {
      return;
    }
    const hit = hitTestTopObject(worldPt, this.docStore.getAllObjects(), this.viewport.zoom);
    if (!hit) {
      this._enteredGroupId = null;
      return;
    }
    if (hit.groupId) {
      const currentIds = this.appState.get('selectedIds') || [];
      const alreadyFocusedChild =
        this._enteredGroupId === hit.groupId &&
        currentIds.length === 1 &&
        currentIds[0] === hit.id;
      if (!alreadyFocusedChild) {
        this._enteredGroupId = hit.groupId;
        this.appState.update({ selectedIds: [hit.id] });
        this.syncSelectionOverlay();
        return;
      }
    }
    if (
      hit.type === 'text' ||
      hit.type === 'sticky' ||
      hit.type === 'frame' ||
      hit.type === 'rect' ||
      hit.type === 'ellipse' ||
      hit.type === 'diamond'
    ) {
      if (hit.locked) {
        this.callbacks.onObjectLockedBlocked?.();
        return;
      }
      this.appState.update({ selectedIds: [hit.id] });
      this.callbacks.onBeginTextEdit(hit.id, false);
    }
  }

  _handleWheel(event) {
    event.preventDefault();
    const screenPt = this._getScreenPoint(event);
    if (event.ctrlKey || event.metaKey) {
      const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
      if (this.viewport.zoomAt(screenPt.x, screenPt.y, this.viewport.zoom * factor)) {
        this.appState.update({ zoom: this.viewport.zoom });
        this.renderer.requestRender();
      }
    } else {
      this.viewport.panBy(-event.deltaX, -event.deltaY);
      this.renderer.requestRender();
    }
    this.appState.update({ pointerWorld: this.viewport.screenToWorld(screenPt.x, screenPt.y) });
    this.callbacks.onViewportChanged();
  }

  _startTouchLongPress(event, startScreenPt) {
    this._cancelTouchLongPress();
    const activeTool = this.appState.get('activeTool');
    if (activeTool !== TOOLS.SELECT && activeTool !== TOOLS.HAND) {
      return;
    }
    if (this._activePointers.size !== 1 || this._pinchState) {
      return;
    }
    const clientX = event.clientX;
    const clientY = event.clientY;
    const pointerId = event.pointerId;
    this._longPressTimer = globalThis.setTimeout(() => {
      this._longPressTimer = null;
      if (this._pinchState || this._activePointers.size !== 1 || !this._activePointers.has(pointerId)) {
        return;
      }
      if (this._mode === 'move' && this._gesture?.touchDragConfirmed) {
        return;
      }
      if (this._mode === 'marquee' && this._gesture?.marquee) {
        return;
      }
      if (
        this._mode === 'resize' ||
        this._mode === 'rotate' ||
        this._mode === 'reconnect' ||
        this._mode === 'draw' ||
        this._mode === 'erase' ||
        this._mode === 'laser'
      ) {
        return;
      }
      this._touchTapStart = null;
      this._lastTouchTap = null;
      this._lastLongPressAt = Date.now();
      this.callbacks.onSetPanning(false);
      this._cancelActiveGesture();
      this._setCursor('');
      const worldPt = this.viewport.screenToWorld(startScreenPt.x, startScreenPt.y);
      this._openContextMenuAt(clientX, clientY, worldPt);
    }, TOUCH_LONG_PRESS_MS);
  }

  _cancelTouchLongPress() {
    if (this._longPressTimer !== null) {
      globalThis.clearTimeout(this._longPressTimer);
      this._longPressTimer = null;
    }
  }

  _handleContextMenu(event) {
    event.preventDefault();
    if (Date.now() - this._lastLongPressAt < 650) {
      return;
    }
    if (this.appState.get('editingObjectId')) {
      this.callbacks.onCommitTextEdit?.();
    }
    const screenPt = this._getScreenPoint(event);
    const worldPt = this.viewport.screenToWorld(screenPt.x, screenPt.y);
    this._cancelTouchLongPress();
    this._cancelActiveGesture();
    this._openContextMenuAt(event.clientX, event.clientY, worldPt);
  }

  _openContextMenuAt(clientX, clientY, worldPt) {
    const allObjects = this.docStore.getAllObjects();
    const currentIds = this.appState.get('selectedIds') || [];
    const hitObj = hitTestTopObject(worldPt, allObjects, this.viewport.zoom);

    if (hitObj) {
      if (!currentIds.includes(hitObj.id)) {
        const groupActive = Boolean(hitObj.groupId) && this._enteredGroupId !== hitObj.groupId;
        if (!hitObj.groupId || this._enteredGroupId !== hitObj.groupId) {
          this._enteredGroupId = null;
        }
        const targetIds = groupActive
          ? this.docStore.expandIdsWithGroups([hitObj.id])
          : [hitObj.id];
        this.appState.update({ selectedIds: targetIds, activeTool: TOOLS.SELECT });
        this.syncSelectionOverlay();
      }
    } else {
      const selectedObjs = this._getSelectedObjects();
      const selectionBounds = selectedObjs.length > 1 ? getSelectionBounds(selectedObjs) : null;
      const insideSelectionBox =
        selectionBounds &&
        worldPt.x >= selectionBounds.minX &&
        worldPt.x <= selectionBounds.maxX &&
        worldPt.y >= selectionBounds.minY &&
        worldPt.y <= selectionBounds.maxY;
      if (!insideSelectionBox && currentIds.length > 0) {
        this._enteredGroupId = null;
        this.appState.update({ selectedIds: [] });
        this.syncSelectionOverlay();
      }
    }

    this.callbacks.onContextMenu?.({
      clientX,
      clientY,
      worldPt,
    });
  }

  _cancelActiveGesture() {
    this._mode = null;
    this._gesture = null;
    this.renderer.setOverlay({
      draftObject: null,
      previewOverrides: null,
      marquee: null,
      alignmentGuides: [],
      isDragging: false,
      quickCreateHovered: null,
    });
  }

  destroy() {
    this._cancelTouchLongPress();
    this._cancelActiveGesture();
    this._activePointers.clear();
    this._pinchState = null;
    this._lastTouchTap = null;
    this._touchTapStart = null;
    this._hoveredId = null;
    this.callbacks.onSetPanning(false);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('pointercancel', this._onPointerUp);
    this.canvas.removeEventListener('pointerleave', this._onPointerLeave);
    this.canvas.removeEventListener('dblclick', this._onDoubleClick);
    this.canvas.removeEventListener('contextmenu', this._onContextMenu);
    this.canvas.removeEventListener('wheel', this._onWheel);
    this.canvas.removeEventListener('touchmove', this._onTouchMove);
    this.canvas.removeEventListener('gesturestart', this._onGestureStart);
  }
}
