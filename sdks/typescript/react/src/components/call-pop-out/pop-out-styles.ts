/** Call tokens the floating window borrows. Values are read from the live call, so dark and light follow it. */
export const POP_OUT_TOKENS = [
  "--chalk-font-family",
  "--chalk-stage",
  "--chalk-tile",
  "--chalk-raised",
  "--chalk-hover",
  "--chalk-pressed",
  "--chalk-text",
  "--chalk-line-strong",
  "--chalk-danger",
  "--chalk-danger-hover",
  "--chalk-danger-text",
  "--chalk-focus",
  "--chalk-shadow",
  "--chalk-overlay-strong",
  "--chalk-on-overlay",
  "--chalk-overlay-hairline",
  "--chalk-overlay-hover-fill",
  "--chalk-overlay-active-fill",
  "--chalk-overlay-danger",
  "--chalk-overlay-scrim-soft",
  "--chalk-motion-press",
  "--chalk-motion-enter",
  "--chalk-motion-exit",
  "--chalk-motion-move",
  "--space-1",
  "--space-1-5",
  "--space-2",
  "--space-3",
  "--type-caption",
  "--type-body-sm",
  "--type-title",
  "--corner-lg",
  "--corner-xl",
  "--corner-pill",
] as const;

/*
 * The window is a person first: the stage fills it, labels float over it, and the controls rise from the bottom while the
 * pointer or keyboard is in the window. Muted and recording stay visible when the controls are away.
 */
export const POP_OUT_CSS = `
html,body{margin:0;height:100%;background:var(--chalk-stage);overflow:hidden;}
body{font-family:var(--chalk-font-family);-webkit-font-smoothing:antialiased;}
.chalk-po{position:relative;width:100vw;height:100vh;overflow:hidden;background:var(--chalk-stage);color:var(--chalk-on-overlay);font-size:var(--type-body-sm);line-height:1.3;user-select:none;}
.chalk-po-stage{position:absolute;inset:0;display:grid;place-items:center;background:var(--chalk-tile);}
.chalk-po-stage video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity var(--chalk-motion-enter);}
.chalk-po-stage[data-kind=screen] video{object-fit:contain;background:var(--chalk-stage);}
.chalk-po-stage video[data-playing]{opacity:1;}
.chalk-po-stage video[data-mirrored]{transform:scaleX(-1);}
.chalk-po-face{position:relative;width:clamp(56px,36vmin,132px);aspect-ratio:1;border-radius:50%;overflow:hidden;outline:2px solid transparent;outline-offset:3px;transition:outline-color var(--chalk-motion-press);}
.chalk-po-face[data-speaking]{outline-color:var(--chalk-text);}
.chalk-po-face img{width:100%;height:100%;object-fit:cover;}
.chalk-po-face-initials{display:grid;place-items:center;width:100%;height:100%;background:var(--chalk-raised);color:var(--chalk-text);font-size:var(--type-title);font-weight:600;}
.chalk-po-chip{position:absolute;inset-block-start:var(--space-2);display:inline-flex;align-items:center;gap:var(--space-1-5);max-width:calc(100% - 96px);min-height:24px;padding:0 var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-overlay-strong);outline:1px solid var(--chalk-overlay-hairline);font-size:var(--type-caption);font-weight:600;white-space:nowrap;}
.chalk-po-name{inset-inline-start:var(--space-2);}
.chalk-po-name span{overflow:hidden;text-overflow:ellipsis;}
.chalk-po-name svg{flex:none;color:var(--chalk-overlay-danger);}
.chalk-po-rec{inset-inline-end:var(--space-2);}
.chalk-po-rec i{width:8px;height:8px;border-radius:50%;background:var(--chalk-danger);}
.chalk-po-self{position:absolute;inset-inline-end:var(--space-2);inset-block-end:var(--space-2);width:clamp(64px,24vw,112px);aspect-ratio:16/9;border-radius:var(--corner-lg);overflow:hidden;background:var(--chalk-tile);outline:1px solid var(--chalk-overlay-hairline);box-shadow:var(--chalk-shadow);transition:transform var(--chalk-motion-move);}
.chalk-po-self video{width:100%;height:100%;object-fit:cover;}
.chalk-po-self video[data-mirrored]{transform:scaleX(-1);}
.chalk-po-muted{position:absolute;inset-inline-start:var(--space-2);inset-block-end:var(--space-2);display:inline-flex;align-items:center;gap:var(--space-1-5);min-height:28px;padding:0 var(--space-2) 0 var(--space-1-5);border-radius:var(--corner-pill);background:var(--chalk-overlay-strong);outline:1px solid var(--chalk-overlay-hairline);color:var(--chalk-on-overlay);font-size:var(--type-caption);font-weight:600;transition:opacity var(--chalk-motion-exit);}
.chalk-po-muted svg{color:var(--chalk-overlay-danger);}
.chalk-po-scrim{position:absolute;inset-inline:0;inset-block-end:0;height:96px;background:linear-gradient(to top,var(--chalk-overlay-scrim-soft),transparent);opacity:0;pointer-events:none;transition:opacity var(--chalk-motion-exit);}
.chalk-po-controls{position:absolute;inset-inline:0;inset-block-end:var(--space-3);display:flex;justify-content:center;gap:var(--space-2);opacity:0;transform:translateY(6px);transition:opacity var(--chalk-motion-exit),transform var(--chalk-motion-exit);}
.chalk-po[data-controls] .chalk-po-controls{opacity:1;transform:none;transition:opacity var(--chalk-motion-enter),transform var(--chalk-motion-enter);}
.chalk-po[data-controls] .chalk-po-scrim{opacity:1;transition:opacity var(--chalk-motion-enter);}
.chalk-po[data-controls] .chalk-po-muted{opacity:0;}
.chalk-po[data-controls] .chalk-po-self{transform:translateY(-52px);}
.chalk-po-button{display:grid;place-items:center;width:40px;height:40px;padding:0;border:0;border-radius:var(--corner-pill);background:var(--chalk-raised);color:var(--chalk-text);outline:1px solid var(--chalk-line-strong);cursor:pointer;transition:transform var(--chalk-motion-press),background-color var(--chalk-motion-press);}
.chalk-po-button[data-off]{color:var(--chalk-danger-text);}
.chalk-po-button[data-leave]{width:52px;background:var(--chalk-danger);color:var(--chalk-on-overlay);outline:0;margin-inline-start:var(--space-2);}
.chalk-po-button:disabled{opacity:.5;cursor:default;}
.chalk-po-button:active:not(:disabled){transform:scale(.96);}
.chalk-po-button:focus-visible{outline:2px solid var(--chalk-focus);outline-offset:2px;}
@media (hover:hover){
  .chalk-po-button:hover:not(:disabled){background:var(--chalk-hover);}
  .chalk-po-button[data-leave]:hover{background:var(--chalk-danger-hover);}
}
@media (max-width:340px),(max-height:200px){
  .chalk-po-self{display:none;}
  .chalk-po-controls{gap:var(--space-1-5);}
  .chalk-po-button{width:36px;height:36px;}
  .chalk-po-button[data-leave]{width:44px;margin-inline-start:var(--space-1);}
}
.chalk-shell-media-cut,.chalk-shell-media-slash{opacity:0;}
.chalk-shell-media[data-slashed="true"] .chalk-shell-media-cut,.chalk-shell-media[data-slashed="true"] .chalk-shell-media-slash{opacity:1;}
.chalk-shell-media-trace{opacity:0;}
@media (prefers-reduced-motion:reduce){
  .chalk-po *,.chalk-po{transition-duration:0ms !important;}
}
`;
