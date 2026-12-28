# UI Component System (Phase 7)

Implemented in `dashboard-ui/styles.css` and `dashboard-ui/components.js` using design tokens adapted from `web/src/app/globals.css` (warm stone/zinc neutrals + burnt orange `#dd7627`).

- **Themes:** AA-conscious light and dark modes (`data-theme="light|dark"`), persisted locally under `roleveda:theme`.
- **Reusable primitives:** `kpiCard()`, `statusBadge()`, `emptyState()`, `loadingState()`, `progressBar()`, `svgBarChart()` (accessible `<svg>` with `<title>` & `aria-label`), `openDialog()`, `confirmDialog()`, `toast()`, sortable/paginated tables, tabs, Kanban columns, activity lists, task drawer, command palette (`Ctrl+K`).
- **XSS prevention:** Every dynamic field flows through `esc()` (`&`, `<`, `>`, `"`, `'`) before HTML insertion. Document HTML previews render inside `<iframe sandbox="">` with a sandboxed CSP header.
- **Accessibility:** Skip link, semantic `<aside>`, `<nav>`, `<header>`, `<main>`, `aria-live="polite"` toasts, `:focus-visible` outlines, keyboard navigation (`Ctrl+K`, `/`, `g o|d|j|m|p|r|c|t|i|a|y|,`, `Esc`), and responsive layout down to `390×844`.
