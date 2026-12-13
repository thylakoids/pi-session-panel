/** Empty-input sidebar gestures; all other editor behavior passes through. */
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

export interface GestureHandlers {
  /** Called when the gesture fires. */
  onGesture: (editor: CustomEditor, edge: "left" | "right") => void;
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
      const paste = this.pasting || data.includes("\x1b[200~");
      this.pasting = paste && !data.includes("\x1b[201~");
      if (!paste && !isKeyRelease(data) && !isKeyRepeat(data) && this.focused && !handlers.isBlocked?.()
        && this.getText() === "" && !this.isShowingAutocomplete()) {
        const edge = matchesKey(data, "left") ? "left" : matchesKey(data, "right") ? "right" : undefined;
        if (edge && this.gestureBindings.matches(data, edge === "left" ? "tui.editor.cursorLeft" : "tui.editor.cursorRight")) {
          handlers.onGesture(this, edge);
          return;
        }
      }
      super.handleInput(data);
    }
  };
}
