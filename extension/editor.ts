/** Workspace shortcuts scoped to the focused composer. */
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

// Legacy terminals encode Ctrl+/ as US, the same byte as Ctrl+_.
export const isFocusToggle = (data: string) => data === "\x1f" || matchesKey(data, "ctrl+/");

export interface GestureHandlers {
  focusRight?: () => boolean;
  consumeHideRepeat?: (data: string) => boolean;
  /** Called when the gesture fires. */
  onGesture: (editor: CustomEditor) => void;
  /** True while something else owns the screen; the gesture is suppressed. */
  isBlocked?: () => boolean;
  panelFocused?: () => boolean;
}

export function createGestureEditor(handlers: GestureHandlers) {
  return class GestureEditor extends CustomEditor {
    private pasting = false;
    private readonly gestureBindings: ConstructorParameters<typeof CustomEditor>[2];

    constructor(...args: ConstructorParameters<typeof CustomEditor>) {
      super(...args);
      this.gestureBindings = args[2];
    }

    render(width: number): string[] {
      const color = this.borderColor;
      if (!handlers.panelFocused?.()) return super.render(width);
      this.borderColor = text => "\x1b[2m" + color(text) + "\x1b[22m";
      try { return super.render(width); } finally { this.borderColor = color; }
    }

    handleInput(data: string): void {
      if (handlers.consumeHideRepeat?.(data)) return;
      const paste = this.pasting || data.includes("\x1b[200~");
      this.pasting = paste && !data.includes("\x1b[201~");
      if (!paste && !isKeyRelease(data) && this.focused && !handlers.isBlocked?.() && !this.isShowingAutocomplete()) {
        if (isFocusToggle(data) && !isKeyRepeat(data) && handlers.focusRight?.()) return;
        if (!isKeyRepeat(data) && this.getText() === "" && matchesKey(data, "left")
          && this.gestureBindings.matches(data, "tui.editor.cursorLeft")) {
          handlers.onGesture(this);
          return;
        }
      }
      super.handleInput(data);
    }
  };
}
