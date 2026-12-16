const overlayBackStack: Array<{ id: symbol; handler: () => void }> = [];

export function pushOverlayBackHandler(handler: () => void): () => void {
  const id = Symbol('overlay-back');
  overlayBackStack.push({ id, handler });
  return () => {
    const idx = overlayBackStack.findIndex((entry) => entry.id === id);
    if (idx !== -1) {
      overlayBackStack.splice(idx, 1);
    }
  };
}

export function consumeTopOverlayBackHandler(): boolean {
  const top = overlayBackStack.pop();
  if (!top) return false;
  top.handler();
  return true;
}

export function hasOverlayBackHandler(): boolean {
  return overlayBackStack.length > 0;
}
