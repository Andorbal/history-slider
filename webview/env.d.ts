declare module '*.css';
declare module 'monaco-editor/languages/definitions/register.all';

// Monaco internals used to add Stage / Unstage to the diff editor's gutter
// toolbar, next to its own Revert (see diffView.ts). Only what is used is typed.
declare module 'monaco-editor/platform/actions/common/actions' {
  export const MenuId: { DiffEditorHunkToolbar: unknown; DiffEditorSelectionToolbar: unknown };
  export const MenuRegistry: { appendMenuItem(menu: unknown, item: unknown): { dispose(): void } };
}
declare module 'monaco-editor/platform/contextkey/common/contextkey' {
  export const ContextKeyExpr: { deserialize(expr: string): unknown };
  export const IContextKeyService: unknown;
}
declare module 'monaco-editor/editor/standalone/browser/standaloneServices' {
  export const StandaloneServices: { get<T>(id: unknown): T };
}
