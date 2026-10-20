// Plain stylesheets imported for their side effect (app/layout.tsx imports './globals.css'). TypeScript 6
// checks side-effect imports (noUncheckedSideEffectImports); Next only declares `*.module.css`.
declare module '*.css';
