// Dialogs and menus that are open, one on top of another. Only the top one listens to the keyboard.

const layers: object[] = [];
const listeners = new Set<() => void>();

export function pushLayer(): { isTop: () => boolean; pop: () => void } {
  const layer = {};
  layers.push(layer);
  listeners.forEach((l) => l());
  return {
    isTop: () => layers[layers.length - 1] === layer,
    pop: () => {
      const i = layers.indexOf(layer);
      if (i >= 0) layers.splice(i, 1);
      listeners.forEach((l) => l());
    },
  };
}

export const layersOpen = () => layers.length;

export const onLayers = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
