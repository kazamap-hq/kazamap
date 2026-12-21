import type { Layer } from "kazamap-shared/types/layers"
import { createContext } from "react"

// "Open layer" after "Save as layer" (layer_save.tsx). Passed by MainView.
// - shown: the layer currently open and shown in the layer list (when it is the one saved, it closes without "Saved")
// - open: opens that layer in the layer list (puts it on the open map and moves the view to it)
// When absent (outside MainView), saving just closes
export const LayerOpenContext = createContext<{ shown: string | null, open: (layer: Layer) => void } | null>(null)
