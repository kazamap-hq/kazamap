import type { CSSProperties } from "@mui/material";

/**
 * Type of style definitions. Receiving it with an annotation, `const styles: StyleSet = {...}`,
 * collapses it to the index signature, so `styles.a.b` becomes `CSSProperties | StyleSet`
 * (+ undefined) and needs `!` every time.
 * Use `satisfies` instead: `const styles = {...} satisfies StyleSet`.
 * That validates each leaf while keeping the concrete type, so it can be passed straight to `style` / `sx`
 * and key completion still works.
 */
export interface StyleSet {
    [key:string]: CSSProperties | StyleSet
}
